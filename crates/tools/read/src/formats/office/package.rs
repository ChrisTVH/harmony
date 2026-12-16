//! Bounded, exact ZIP members. Never extract paths or follow external relationships.
use harmony_core::Error;
use roxmltree::{Document, ParsingOptions};
use std::io::Cursor;
use zip::{ZipReadOptions, read::Config, unstable::read::ZipIterable};

use super::{invalid, limit};

pub(super) type Archive = ZipIterable<Cursor<Vec<u8>>>;

pub(super) fn archive(bytes: Vec<u8>) -> Result<Archive, Error> {
    if !bytes.starts_with(b"PK\x03\x04") {
        return Err(invalid());
    }
    let zip = ZipIterable::try_new(Cursor::new(bytes), Config::default()).map_err(|_| invalid())?;
    if zip.len() > 2048 {
        return Err(limit());
    }
    Ok(zip.enforce_header_consistency(true))
}

pub(super) fn safe_member(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 512
        && !name.contains(['\\', ':', '%', '?', '#'])
        && !name.chars().any(char::is_control)
        && name.split('/').all(|part| !matches!(part, "" | "." | ".."))
}

pub(super) fn member(zip: &mut Archive, name: &str, cap: usize) -> Result<Option<Vec<u8>>, Error> {
    if !safe_member(name) {
        return Err(invalid());
    }
    let files = zip.files().map_err(|_| invalid())?;
    let mut found = None;
    for entry in &mut *files {
        let entry = entry.map_err(|_| invalid())?;
        if entry.name_raw() == name.as_bytes() && found.replace(entry).is_some() {
            return Err(invalid());
        }
    }
    let Some(entry) = found else {
        return Ok(None);
    };
    if !entry.is_file() || entry.encrypted() {
        return Err(invalid());
    }
    if entry.size() > cap as u64 {
        return Err(limit());
    }
    let file = entry
        .with_reader(files.reader_mut(), ZipReadOptions::new())
        .map_err(|_| invalid())?;
    let size = file.size();
    let output = harmony_generic::io::read_bounded(file, cap).map_err(|_| invalid())?;
    if output.exceeded || output.bytes.len() as u64 != size {
        return Err(invalid());
    }
    Ok(Some(output.bytes))
}

pub(super) fn text_part(zip: &mut Archive, name: &str) -> Result<Option<String>, Error> {
    member(zip, name, 4 * 1024 * 1024)?
        .map(|bytes| String::from_utf8(bytes).map_err(|_| invalid()))
        .transpose()
}

pub(super) fn required(zip: &mut Archive, name: &str) -> Result<String, Error> {
    text_part(zip, name)?.ok_or_else(invalid)
}

pub(super) fn xml(doc: &str) -> Result<Document<'_>, Error> {
    Document::parse_with_options(
        doc,
        ParsingOptions {
            allow_dtd: false,
            nodes_limit: 160_000,
            ..Default::default()
        },
    )
    .map_err(|_| invalid())
}
