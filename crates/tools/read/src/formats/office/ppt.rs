//! Read the active slide list in an unencrypted binary PowerPoint presentation.
use harmony_core::Error;
use std::collections::{BTreeMap, BTreeSet};

use super::{invalid, legacy, limit, text::Text};

// Record types and stream layout: MS-PPT sections 2.1, 2.3 and 2.4.14.
const SLIDE_LIST: u16 = 4080;
const SLIDE_PERSIST: u16 = 1011;
const TEXT_CHARS: u16 = 4000;
const TEXT_BYTES: u16 = 4008;

struct Record<'a> {
    options: u16,
    kind: u16,
    data: &'a [u8],
}

fn u32_at(bytes: &[u8], offset: usize) -> Result<u32, Error> {
    let slice = bytes
        .get(offset..)
        .and_then(|data| data.first_chunk::<4>())
        .ok_or_else(invalid)?;
    Ok(u32::from_le_bytes(*slice))
}

fn record(mut stream: &[u8]) -> Result<(Record<'_>, &[u8]), Error> {
    let (header, next) = stream.split_first_chunk::<8>().ok_or_else(invalid)?;
    stream = next;
    let size = u32_at(header, 4)? as usize;
    let (body, rest) = stream.split_at_checked(size).ok_or_else(invalid)?;
    Ok((
        Record {
            options: u16::from_le_bytes([header[0], header[1]]),
            kind: u16::from_le_bytes([header[2], header[3]]),
            data: body,
        },
        rest,
    ))
}

fn at(stream: &[u8], offset: u32, kind: u16) -> Result<Record<'_>, Error> {
    let (value, _) = record(stream.get(offset as usize..).ok_or_else(invalid)?)?;
    if value.kind != kind {
        return Err(invalid());
    }
    Ok(value)
}

fn active_objects(stream: &[u8], mut edit: u32) -> Result<(u32, BTreeMap<u32, u32>), Error> {
    let mut document = None;
    let mut objects = BTreeMap::new();
    for _ in 0..128 {
        let current = at(stream, edit, 4085)?;
        // Encrypted presentations have an additional encryption session reference.
        if current.data.len() != 28 {
            return Err(invalid());
        }
        if document.is_none() {
            document = Some(u32_at(current.data, 16)?);
        }
        let directory = u32_at(current.data, 12)?;
        if directory >= edit {
            return Err(invalid());
        }
        let mut entries = at(stream, directory, 6002)?.data;
        let mut ids = BTreeSet::new();
        while !entries.is_empty() {
            let header = u32_at(entries, 0)?;
            let first = header & 0x000f_ffff;
            let count = header >> 20;
            if count == 0 || first == 0 || first + count - 1 > 0x000f_ffff {
                return Err(invalid());
            }
            entries = entries.get(4..).ok_or_else(invalid)?;
            for id in first..first + count {
                let offset = u32_at(entries, 0)?;
                if offset >= directory || !ids.insert(id) {
                    return Err(invalid());
                }
                entries = entries.get(4..).ok_or_else(invalid)?;
                objects.entry(id).or_insert(offset);
                if objects.len() > 16_384 {
                    return Err(limit());
                }
            }
        }
        let previous = u32_at(current.data, 8)?;
        if previous == 0 {
            return Ok((document.ok_or_else(invalid)?, objects));
        }
        if previous >= directory {
            return Err(invalid());
        }
        edit = previous;
    }
    Err(limit())
}

fn append(atom: &Record<'_>, out: &mut Vec<String>, total: &mut usize) -> Result<(), Error> {
    let value = match atom.kind {
        TEXT_CHARS => {
            let (units, leftover) = atom.data.as_chunks::<2>();
            if !leftover.is_empty() {
                return Err(invalid());
            }
            char::decode_utf16(units.iter().copied().map(u16::from_le_bytes))
                .map(|ch| ch.unwrap_or(char::REPLACEMENT_CHARACTER))
                .collect::<String>()
        }
        TEXT_BYTES => atom.data.iter().copied().map(char::from).collect(),
        _ => return Ok(()),
    };
    let value = value.trim_matches('\0').replace(['\r', '\x0b'], "\n");
    if value.is_empty() {
        return Ok(());
    }
    // Account for the separator inserted by join, including the first shape
    // after the outline. The shared budget also bounds duplicate text.
    *total = total
        .checked_add(usize::from(*total != 0))
        .and_then(|size| size.checked_add(value.len()))
        .filter(|size| *size <= 4 * 1024 * 1024)
        .ok_or_else(limit)?;
    out.push(value);
    Ok(())
}

fn drawing_text(
    mut stream: &[u8],
    depth: usize,
    out: &mut Vec<String>,
    total: &mut usize,
) -> Result<(), Error> {
    if depth > 32 {
        return Err(limit());
    }
    while !stream.is_empty() {
        let (child, rest) = record(stream)?;
        match child.kind {
            TEXT_CHARS | TEXT_BYTES => append(&child, out, total)?,
            // Client textbox stores PowerPoint text records inside the OfficeArt drawing.
            0xf00d => drawing_text(child.data, depth + 1, out, total)?,
            _ if child.options & 0xf == 0xf => drawing_text(child.data, depth + 1, out, total)?,
            _ => (),
        }
        stream = rest;
    }
    Ok(())
}

pub(super) fn read(file: &[u8], page: u32) -> Result<Text, Error> {
    let current = legacy::ppt_stream(file, "Current User", 4096)?;
    let stream = legacy::ppt_stream(file, "PowerPoint Document", 16 * 1024 * 1024)?;
    parse(&current, &stream, page)
}

fn parse(current: &[u8], stream: &[u8], page: u32) -> Result<Text, Error> {
    let user = at(current, 0, 4086)?;
    if u32_at(user.data, 4)? != 0xe391_c05f {
        return Err(invalid());
    }
    let (doc, objects) = active_objects(stream, u32_at(user.data, 8)?)?;
    let mut children = at(stream, *objects.get(&doc).ok_or_else(invalid)?, 1000)?.data;
    let mut list = None;
    while !children.is_empty() {
        let (child, rest) = record(children)?;
        if child.kind == SLIDE_LIST && child.options >> 4 == 0 && list.replace(child.data).is_some()
        {
            return Err(invalid());
        }
        children = rest;
    }

    let mut list = list.unwrap_or_default();
    let mut index = 0;
    let mut selected = None;
    let mut title_text = Vec::new();
    let mut total = 0;
    while !list.is_empty() {
        let (child, rest) = record(list)?;
        if child.kind == SLIDE_PERSIST {
            index += 1;
            if index == page {
                selected = Some(u32_at(child.data, 0)?);
            }
        } else if index == page {
            append(&child, &mut title_text, &mut total)?;
        }
        list = rest;
    }
    let selected = selected.ok_or_else(|| {
        Error::new(
            "document_section_out_of_range",
            "The requested slide does not exist.",
        )
    })?;
    let slide = at(stream, *objects.get(&selected).ok_or_else(invalid)?, 1006)?;
    let mut shape_text = Vec::new();
    drawing_text(slide.data, 0, &mut shape_text, &mut total)?;
    let outline: BTreeSet<_> = title_text.iter().map(String::as_str).collect();
    shape_text.retain(|value| !outline.contains(value.as_str()));
    title_text.extend(shape_text);
    Ok(Text {
        body: title_text.join("\n"),
        section: Some((page, index)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(kind: u16, flags: u16, bytes: &[u8]) -> Vec<u8> {
        [
            flags.to_le_bytes().as_slice(),
            &kind.to_le_bytes(),
            &(bytes.len() as u32).to_le_bytes(),
            bytes,
        ]
        .concat()
    }

    #[test]
    fn uses_the_current_document_and_only_the_requested_slide() {
        let slide_ref = |id: u32, text: &[u8]| {
            [
                frame(SLIDE_PERSIST, 0, &id.to_le_bytes()),
                frame(TEXT_BYTES, 0, text),
            ]
            .concat()
        };
        let list = frame(
            SLIDE_LIST,
            15,
            &[slide_ref(2, b"first"), slide_ref(3, b"second")].concat(),
        );
        let notes = frame(SLIDE_LIST, 0x2f, &slide_ref(2, b"ignored note"));
        let mut stream = frame(1000, 15, &[list, notes].concat());
        let first = stream.len() as u32;
        stream.extend(frame(1006, 15, &[]));
        let second = stream.len() as u32;
        stream.extend(frame(
            1006,
            15,
            &frame(0xf00d, 0, &frame(TEXT_BYTES, 0, b"shape")),
        ));
        let directory = stream.len() as u32;
        let entry = [0x0030_0001u32, 0, first, second]
            .into_iter()
            .flat_map(u32::to_le_bytes)
            .collect::<Vec<_>>();
        stream.extend(frame(6002, 0, &entry));
        let edit = stream.len() as u32;
        let edit_body = [0, 0, 0, directory, 1, 4, 0]
            .into_iter()
            .flat_map(u32::to_le_bytes)
            .collect::<Vec<_>>();
        stream.extend(frame(4085, 0, &edit_body));
        let user = [20u32, 0xe391_c05f, edit]
            .into_iter()
            .flat_map(u32::to_le_bytes)
            .collect::<Vec<_>>();
        let current = frame(4086, 0, &user);
        let result =
            parse(&current, &stream, 2).unwrap_or_else(|error| panic!("{}", error.message));
        assert_eq!(result.section, Some((2, 2)));
        assert_eq!(result.body, "second\nshape");
        assert_eq!(
            parse(&current, &stream, 3).err().unwrap().code,
            "document_section_out_of_range"
        );
    }
}
