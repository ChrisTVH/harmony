//! Read selected package parts, without evaluating formulas or loading resources.
use harmony_core::Error;
use roxmltree::Node;

use super::{
    Format, invalid, limit,
    package::{self, Archive},
};

const RELS: &str = "http://schemas.openxmlformats.org/package/2006/relationships";
const R: [&str; 2] = [
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "http://purl.oclc.org/ooxml/officeDocument/relationships",
];
const SHEET: [&str; 2] = [
    "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
    "http://purl.oclc.org/ooxml/spreadsheetml/main",
];
const SLIDE: [&str; 2] = [
    "http://schemas.openxmlformats.org/presentationml/2006/main",
    "http://purl.oclc.org/ooxml/presentationml/main",
];
const DRAWING: [&str; 2] = [
    "http://schemas.openxmlformats.org/drawingml/2006/main",
    "http://purl.oclc.org/ooxml/drawingml/main",
];
const OFFICE: &str = "urn:oasis:names:tc:opendocument:xmlns:office:1.0";
const ODT: &str = "urn:oasis:names:tc:opendocument:xmlns:text:1.0";
const MAX_OUTPUT: usize = 4 * 1024 * 1024;

pub(super) struct Text {
    pub body: String,
    pub section: Option<(u32, u32)>,
}

fn tag(node: Node<'_, '_>, names: &[&str], local: &str) -> bool {
    node.has_tag_name(local)
        && node
            .tag_name()
            .namespace()
            .is_some_and(|ns| names.contains(&ns))
}

fn push(output: &mut String, value: &str) -> Result<(), Error> {
    if output.len().saturating_add(value.len()) > MAX_OUTPUT {
        return Err(limit());
    }
    output.push_str(value);
    Ok(())
}

fn relation_type(node: Node<'_, '_>, kind: &str) -> bool {
    node.attribute("Type").is_some_and(|value| {
        R.iter().any(|ns| {
            value
                .strip_prefix(ns)
                .and_then(|suffix| suffix.strip_prefix('/'))
                == Some(kind)
        })
    })
}

fn internal_target(node: Node<'_, '_>, base: &str) -> Result<String, Error> {
    if !matches!(node.attribute("TargetMode"), None | Some("Internal")) {
        return Err(invalid());
    }
    let name = node.attribute("Target").ok_or_else(invalid)?;
    let path = name
        .strip_prefix('/')
        .map_or_else(|| format!("{base}/{name}"), str::to_owned);
    if !package::safe_member(&path) {
        return Err(invalid());
    }
    Ok(path)
}

fn target(zip: &mut Archive, format: Format, page: u32) -> Result<(String, u32), Error> {
    let (base, index, relations, namespace, root, child, relation_kind) = match format {
        Format::Pptx => (
            "ppt",
            "ppt/presentation.xml",
            "ppt/_rels/presentation.xml.rels",
            SLIDE,
            "presentation",
            "sldId",
            "slide",
        ),
        Format::Xlsx => (
            "xl",
            "xl/workbook.xml",
            "xl/_rels/workbook.xml.rels",
            SHEET,
            "workbook",
            "sheet",
            "worksheet",
        ),
        _ => return Err(invalid()),
    };
    let data = package::required(zip, index)?;
    let doc = package::xml(&data)?;
    if !tag(doc.root_element(), &namespace, root) {
        return Err(invalid());
    }
    let list = if format == Format::Xlsx {
        "sheets"
    } else {
        "sldIdLst"
    };
    let index = doc
        .root_element()
        .children()
        .find(|node| tag(*node, &namespace, list))
        .ok_or_else(invalid)?;
    let mut entries = index
        .children()
        .filter(|node| tag(*node, &namespace, child));
    let count = entries.clone().count() as u32;
    let selected = entries.nth((page - 1) as usize).ok_or_else(|| {
        Error::new(
            "document_section_out_of_range",
            "The requested slide or sheet does not exist.",
        )
    })?;
    let id = R
        .iter()
        .find_map(|ns| selected.attribute((*ns, "id")))
        .ok_or_else(invalid)?;
    let data = package::required(zip, relations)?;
    let doc = package::xml(&data)?;
    let root = doc.root_element();
    if !root.has_tag_name((RELS, "Relationships")) {
        return Err(invalid());
    }
    let mut entries = root.children().filter(|node| {
        node.has_tag_name((RELS, "Relationship")) && node.attribute("Id") == Some(id)
    });
    let item = entries.next().ok_or_else(invalid)?;
    if entries.next().is_some() || !relation_type(item, relation_kind) {
        return Err(invalid());
    }
    let path = internal_target(item, base)?;
    if !path.starts_with(if format == Format::Xlsx {
        "xl/worksheets/"
    } else {
        "ppt/slides/"
    }) {
        return Err(invalid());
    }
    Ok((path, count))
}

fn quoted_cell(output: &mut String, cell: &str) -> Result<(), Error> {
    for char in cell.chars() {
        match char {
            '\n' => push(output, "\\n")?,
            '\r' => push(output, "\\r")?,
            '\t' => push(output, "\\t")?,
            '\\' => push(output, "\\\\")?,
            c => push(output, c.encode_utf8(&mut [0; 4]))?,
        }
    }
    Ok(())
}

fn column(reference: &str) -> Result<usize, Error> {
    let stop = reference.bytes().take_while(u8::is_ascii_uppercase).count();
    let (letters, row) = reference.split_at(stop);
    if !(1..=3).contains(&letters.len())
        || row.is_empty()
        || !row.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(invalid());
    }
    Ok(letters.bytes().fold(0, |previous, letter| {
        previous * 26 + usize::from(letter - b'A' + 1)
    }))
}

fn cell_text(node: Node<'_, '_>) -> String {
    node.children()
        .flat_map(|child| {
            let direct = tag(child, &SHEET, "t").then_some(child);
            direct.into_iter().chain(
                child
                    .children()
                    .filter(move |n| tag(child, &SHEET, "r") && tag(*n, &SHEET, "t")),
            )
        })
        .filter_map(|n| n.text())
        .collect()
}

fn shared_strings(zip: &mut Archive) -> Result<Vec<String>, Error> {
    let data = package::required(zip, "xl/_rels/workbook.xml.rels")?;
    let doc = package::xml(&data)?;
    let root = doc.root_element();
    if !root.has_tag_name((RELS, "Relationships")) {
        return Err(invalid());
    }
    let mut entries = root.children().filter(|node| {
        node.has_tag_name((RELS, "Relationship")) && relation_type(*node, "sharedStrings")
    });
    let entry = entries.next().ok_or_else(invalid)?;
    let id = entry
        .attribute("Id")
        .filter(|id| !id.is_empty())
        .ok_or_else(invalid)?;
    if entries.next().is_some()
        || root
            .children()
            .filter(|n| n.has_tag_name((RELS, "Relationship")) && n.attribute("Id") == Some(id))
            .count()
            != 1
    {
        return Err(invalid());
    }
    let data = package::required(zip, &internal_target(entry, "xl")?)?;
    let doc = package::xml(&data)?;
    if !tag(doc.root_element(), &SHEET, "sst") {
        return Err(invalid());
    }
    Ok(doc
        .root_element()
        .children()
        .filter(|n| tag(*n, &SHEET, "si"))
        .map(cell_text)
        .collect())
}

fn workbook(zip: &mut Archive, sheet: &str) -> Result<String, Error> {
    let sheet = package::xml(sheet)?;
    if !tag(sheet.root_element(), &SHEET, "worksheet") {
        return Err(invalid());
    }
    let mut dictionary = None;
    let mut output = String::new();
    for row in sheet
        .root_element()
        .children()
        .filter(|node| tag(*node, &SHEET, "sheetData"))
        .flat_map(|data| data.children())
        .filter(|node| tag(*node, &SHEET, "row"))
    {
        let id = row
            .attribute("r")
            .filter(|id| id.len() <= 7 && id.bytes().all(|b| b.is_ascii_digit()))
            .unwrap_or("?");
        push(&mut output, id)?;
        let mut previous = 0;
        for cell in row.children().filter(|node| tag(*node, &SHEET, "c")) {
            let index = cell
                .attribute("r")
                .map(column)
                .transpose()?
                .unwrap_or(previous + 1);
            if index <= previous || index > 16_384 {
                return Err(invalid());
            }
            for _ in previous..index {
                push(&mut output, "\t")?;
            }
            let value = cell
                .children()
                .find(|node| tag(*node, &SHEET, "v"))
                .and_then(|node| node.text())
                .unwrap_or("");
            match cell.attribute("t") {
                Some("s") => {
                    let values = match &dictionary {
                        Some(values) => values,
                        None => dictionary.insert(shared_strings(zip)?),
                    };
                    quoted_cell(
                        &mut output,
                        values
                            .get(value.parse::<usize>().map_err(|_| invalid())?)
                            .ok_or_else(invalid)?,
                    )?;
                }
                Some("inlineStr") => {
                    if let Some(inline) = cell.children().find(|n| tag(*n, &SHEET, "is")) {
                        quoted_cell(&mut output, &cell_text(inline))?;
                    }
                }
                Some("b") => quoted_cell(
                    &mut output,
                    match value {
                        "0" => "FALSE",
                        "1" => "TRUE",
                        _ => return Err(invalid()),
                    },
                )?,
                _ => quoted_cell(&mut output, value)?,
            }
            previous = index;
        }
        push(&mut output, "\n")?;
    }
    Ok(output)
}

fn paragraphs(root: Node<'_, '_>, odt: bool) -> Result<String, Error> {
    let mut output = String::new();
    let mut stack = vec![(root.children(), false)];
    let mut paragraphs = 0_usize;
    while let Some((children, ends_paragraph)) = stack.last_mut() {
        let Some(node) = children.next() else {
            if *ends_paragraph {
                paragraphs -= 1;
                push(&mut output, "\n")?;
            }
            stack.pop();
            continue;
        };
        if odt
            && (node.has_tag_name((OFFICE, "annotation"))
                || node.has_tag_name((ODT, "tracked-changes")))
        {
            continue;
        }
        let paragraph = if odt {
            node.has_tag_name((ODT, "p")) || node.has_tag_name((ODT, "h"))
        } else {
            tag(node, &DRAWING, "p")
        };
        paragraphs += usize::from(paragraph);
        if paragraphs != 0 {
            if odt {
                if node.is_text() {
                    push(&mut output, node.text().unwrap_or(""))?;
                } else if node.has_tag_name((ODT, "tab")) {
                    push(&mut output, "\t")?;
                } else if node.has_tag_name((ODT, "line-break")) {
                    push(&mut output, "\n")?;
                } else if node.has_tag_name((ODT, "s")) {
                    let count = node
                        .attribute((ODT, "c"))
                        .unwrap_or("1")
                        .parse::<usize>()
                        .map_err(|_| invalid())?;
                    if count > 4096 {
                        return Err(limit());
                    }
                    push(&mut output, &" ".repeat(count))?;
                }
            } else if tag(node, &DRAWING, "t") {
                push(&mut output, node.text().unwrap_or(""))?;
            } else if tag(node, &DRAWING, "br") {
                push(&mut output, "\n")?;
            }
        }
        if stack.len() >= 128 {
            return Err(limit());
        }
        stack.push((node.children(), paragraph));
    }
    Ok(output)
}

pub(super) fn package_text(zip: &mut Archive, format: Format, page: u32) -> Result<Text, Error> {
    if format == Format::Odt {
        let data = package::required(zip, "content.xml")?;
        let doc = package::xml(&data)?;
        if !doc
            .root_element()
            .has_tag_name((OFFICE, "document-content"))
        {
            return Err(invalid());
        }
        let body = doc
            .root_element()
            .children()
            .find(|n| n.has_tag_name((OFFICE, "body")))
            .and_then(|body| body.children().find(|n| n.has_tag_name((OFFICE, "text"))))
            .ok_or_else(invalid)?;
        return Ok(Text {
            body: paragraphs(body, true)?,
            section: None,
        });
    }
    let (path, count) = target(zip, format, page)?;
    let data = package::required(zip, &path)?;
    let body = if format == Format::Xlsx {
        workbook(zip, &data)?
    } else {
        let doc = package::xml(&data)?;
        if !tag(doc.root_element(), &SLIDE, "sld") {
            return Err(invalid());
        }
        paragraphs(doc.root_element(), false)?
    };
    Ok(Text {
        body,
        section: Some((page, count)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inline_cells_preserve_simple_and_rich_text_without_phonetic_hints() {
        use std::io::{Cursor, Write};
        use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        writer
            .start_file(
                "sheet.xml",
                SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
            )
            .unwrap();
        let xml = format!(
            r#"<worksheet xmlns="{}"><sheetData><row r="1">
            <c t="inlineStr"><is><t>Heading</t></is></c>
            <c><v>42</v></c>
            <c t="inlineStr"><is><r><t>two </t></r><r><t>runs&#9;</t></r><rPh><t>ignore</t></rPh></is></c>
            <c t="inlineStr"><is/></c>
        </row></sheetData></worksheet>"#,
            SHEET[0]
        );
        writer.write_all(xml.as_bytes()).unwrap();
        let mut zip = package::archive(writer.finish().unwrap().into_inner())
            .ok()
            .unwrap();
        let sheet = package::required(&mut zip, "sheet.xml").ok().unwrap();
        assert_eq!(
            workbook(&mut zip, &sheet).ok().unwrap(),
            "1\tHeading\t42\ttwo runs\\t\t\n"
        );
    }

    #[test]
    fn grouped_slide_paragraphs_keep_runs_and_breaks_in_order() {
        let xml = format!(
            r#"<slide xmlns:a="{}"><group><a:p><a:r><a:t>one</a:t></a:r><a:br/><a:r><a:t>two</a:t></a:r></a:p></group><a:p><a:r><a:t>three</a:t></a:r></a:p></slide>"#,
            DRAWING[0]
        );
        let doc = package::xml(&xml).ok().unwrap();
        assert_eq!(
            paragraphs(doc.root_element(), false).ok().unwrap(),
            "one\ntwo\nthree\n"
        );
    }
}
