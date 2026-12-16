use std::io::Cursor;

use harmony_core::Error;
use roxmltree::{Document, ParsingOptions};
use zip::{ZipReadOptions, read::Config, unstable::read::ZipIterable};

use super::{invalid_docx, too_large};

const MAX_ENTRIES: usize = 2048;
const MAX_METADATA: usize = 128 * 1024;
const MAX_DOCUMENT: usize = 4 * 1024 * 1024;
const DOCX_TYPE: &str =
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";
const RELS_NS: &str = "http://schemas.openxmlformats.org/package/2006/relationships";
const TYPES_NS: &str = "http://schemas.openxmlformats.org/package/2006/content-types";
const DOCUMENT_RELS: [&str; 2] = [
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument",
    "http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument",
];

type Archive = ZipIterable<Cursor<Vec<u8>>>;

pub(super) fn main_document(bytes: Vec<u8>) -> Result<String, Error> {
    if !bytes.starts_with(b"PK\x03\x04") {
        return Err(invalid_docx());
    }
    let mut zip = archive(bytes)?;

    let rels = part(&mut zip, "_rels/.rels", MAX_METADATA)?;
    let relations = xml(&rels, 4096)?;
    let root = relations.root_element();
    if !root.has_tag_name((RELS_NS, "Relationships")) {
        return Err(invalid_docx());
    }
    let mut document = root.children().filter(|node| {
        node.has_tag_name((RELS_NS, "Relationship"))
            && node
                .attribute("Type")
                .is_some_and(|kind| DOCUMENT_RELS.contains(&kind))
    });
    let relation = document.next().ok_or_else(invalid_docx)?;
    if document.next().is_some()
        || !matches!(relation.attribute("TargetMode"), None | Some("Internal"))
    {
        return Err(invalid_docx());
    }
    let target = relation.attribute("Target").ok_or_else(invalid_docx)?;
    let name = target.strip_prefix('/').unwrap_or(target);
    // Use only internal ZIP member names. No extraction, URI resolution, or
    // access to filesystem or network resources from the package.
    if name.len() > 1024
        || name
            .split('/')
            .any(|component| matches!(component, "" | "." | ".."))
        || name.contains(['\\', ':', '%', '?', '#'])
        || name.chars().any(char::is_control)
    {
        return Err(invalid_docx());
    }

    let manifest = part(&mut zip, "[Content_Types].xml", MAX_METADATA)?;
    let types = xml(&manifest, 4096)?;
    let root = types.root_element();
    let part_name = format!("/{name}");
    if !root.has_tag_name((TYPES_NS, "Types"))
        || !root.children().any(|node| {
            node.has_tag_name((TYPES_NS, "Override"))
                && node.attribute("PartName") == Some(part_name.as_str())
                && node.attribute("ContentType") == Some(DOCX_TYPE)
        })
    {
        return Err(invalid_docx());
    }
    part(&mut zip, name, MAX_DOCUMENT)
}

fn archive(bytes: Vec<u8>) -> Result<Archive, Error> {
    // The iterable reads only the terminal directory records here; `len`
    // is the original directory count before parsing any member headers.
    let zip =
        ZipIterable::try_new(Cursor::new(bytes), Config::default()).map_err(|_| invalid_docx())?;
    if zip.len() > MAX_ENTRIES {
        return Err(too_large());
    }
    Ok(zip.enforce_header_consistency(true))
}

fn part(zip: &mut Archive, name: &str, cap: usize) -> Result<String, Error> {
    let files = zip.files().map_err(|_| invalid_docx())?;
    let mut matched = None;
    // Scan bounded metadata to also reject an ambiguous selected member.
    // Never open a decompression stream for an unrelated member.
    for entry in &mut *files {
        let entry = entry.map_err(|_| invalid_docx())?;
        if entry.name_raw() != name.as_bytes() {
            continue;
        }
        if matched.replace(entry).is_some() {
            return Err(invalid_docx());
        }
    }
    let entry = matched.ok_or_else(invalid_docx)?;
    if !entry.is_file() || entry.encrypted() {
        return Err(invalid_docx());
    }
    if entry.size() > cap as u64 {
        return Err(too_large());
    }
    let file = entry
        .with_reader(files.reader_mut(), ZipReadOptions::new())
        .map_err(|_| invalid_docx())?;
    let expected = file.size();
    // Check the measured output, not just the size advertised by the archive.
    let result = harmony_generic::io::read_bounded(file, cap).map_err(|_| invalid_docx())?;
    if result.exceeded {
        return Err(too_large());
    }
    if result.bytes.len() as u64 != expected {
        return Err(invalid_docx());
    }
    decode(result.bytes)
}

fn decode(bytes: Vec<u8>) -> Result<String, Error> {
    let (little, body) = if let Some(body) = bytes.strip_prefix(b"\xff\xfe") {
        (true, body)
    } else if let Some(body) = bytes.strip_prefix(b"\xfe\xff") {
        (false, body)
    } else if bytes.starts_with(b"<\0") {
        (true, bytes.as_slice())
    } else if bytes.starts_with(b"\0<") {
        (false, bytes.as_slice())
    } else {
        let mut standard = String::from_utf8(bytes).map_err(|_| invalid_docx())?;
        if standard.starts_with('\u{feff}') {
            standard.drain(..3);
        }
        return Ok(standard);
    };
    let (words, leftover) = body.as_chunks::<2>();
    if !leftover.is_empty() {
        return Err(invalid_docx());
    }
    let words = words.iter().copied().map(|word| {
        if little {
            u16::from_le_bytes(word)
        } else {
            u16::from_be_bytes(word)
        }
    });
    char::decode_utf16(words)
        .collect::<Result<String, _>>()
        .map_err(|_| invalid_docx())
}

pub(super) fn xml(data: &str, nodes_limit: u32) -> Result<Document<'_>, Error> {
    Document::parse_with_options(
        data,
        ParsingOptions {
            allow_dtd: false,
            nodes_limit,
            ..Default::default()
        },
    )
    .map_err(|_| invalid_docx())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

    #[test]
    fn reads_the_declared_docx_main_part_without_opening_other_members() {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for (name, text) in [
            (
                "_rels/.rels",
                format!(
                    r#"<Relationships xmlns="{RELS_NS}"><Relationship Id="r1" Type="{}" Target="other/main.xml"/></Relationships>"#,
                    DOCUMENT_RELS[0]
                ),
            ),
            (
                "[Content_Types].xml",
                format!(
                    r#"<Types xmlns="{TYPES_NS}"><Override PartName="/other/main.xml" ContentType="{DOCX_TYPE}"/></Types>"#
                ),
            ),
            ("other/main.xml", "main".to_owned()),
            ("word/header1.xml", "not part of the body".to_owned()),
        ] {
            zip.start_file(name, options).unwrap();
            zip.write_all(text.as_bytes()).unwrap();
        }
        assert_eq!(
            main_document(zip.finish().unwrap().into_inner()).unwrap_or_else(|_| panic!("DOCX")),
            "main"
        );
    }

    #[test]
    fn enforces_the_directory_count_before_opening_members() {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        for index in 0..=MAX_ENTRIES {
            zip.start_file(format!("file-{index}.txt"), SimpleFileOptions::default())
                .unwrap();
        }
        let error =
            archive(zip.finish().unwrap().into_inner()).expect_err("archive with too many members");
        assert_eq!(error.code, "docx_too_large");
    }

    #[test]
    fn rejects_document_type_declarations_and_accepts_utf16() {
        assert!(xml("<!DOCTYPE e [<!ENTITY item 'text'>]><e>&item;</e>", 10).is_err());
        let mut bytes = vec![0xff, 0xfe];
        bytes.extend("<tag>á🦀</tag>".encode_utf16().flat_map(u16::to_le_bytes));
        assert_eq!(
            decode(bytes).unwrap_or_else(|_| panic!("UTF-16")),
            "<tag>á🦀</tag>"
        );
    }
}
