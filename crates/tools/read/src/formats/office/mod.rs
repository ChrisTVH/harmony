//! Bounded document dispatch and explicit, single-image Office reads.
mod legacy;
mod package;
mod ppt;
mod text;

use std::{
    fs::{File, Metadata},
    io::BufReader,
    path::Path,
};

use harmony_core::Error;
use serde_json::{Value, json};

use super::{docx, raster};
use crate::{Params, View, filesystem::open_file_error, media, render};

const MAX_SOURCE: usize = 16 * 1024 * 1024;
const MAX_ASSETS: usize = 128;
const OLE: &[u8] = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1";

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Format {
    Doc,
    Docx,
    Rtf,
    Odt,
    Ppt,
    Pptx,
    Csv,
    Xls,
    Xlsx,
}

impl Format {
    pub(crate) fn detect(path: &str) -> Option<Self> {
        Some(
            match Path::new(path)
                .extension()?
                .to_str()?
                .to_ascii_lowercase()
                .as_str()
            {
                "doc" => Self::Doc,
                "docx" => Self::Docx,
                "rtf" => Self::Rtf,
                "odt" => Self::Odt,
                "ppt" => Self::Ppt,
                "pptx" => Self::Pptx,
                "csv" => Self::Csv,
                "xls" => Self::Xls,
                "xlsx" => Self::Xlsx,
                _ => return None,
            },
        )
    }

    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Doc => "doc",
            Self::Docx => "docx",
            Self::Rtf => "rtf",
            Self::Odt => "odt",
            Self::Ppt => "ppt",
            Self::Pptx => "pptx",
            Self::Csv => "csv",
            Self::Xls => "xls",
            Self::Xlsx => "xlsx",
        }
    }

    fn media_prefix(self) -> Option<&'static str> {
        match self {
            Self::Docx => Some("word/media/"),
            Self::Pptx => Some("ppt/media/"),
            Self::Xlsx => Some("xl/media/"),
            Self::Odt => Some("Pictures/"),
            _ => None,
        }
    }
}

pub(crate) fn read(
    reader: BufReader<File>,
    metadata: &Metadata,
    params: Params,
    offset: i32,
    count: usize,
    format: Format,
    cache: &mut render::Cache,
) -> Result<Value, Error> {
    let visual = params.view == Some(View::Image);
    if params.pdf_mode.is_some() {
        return Err(crate::invalid("pdf_mode applies only to PDF files."));
    }
    if params.page.is_some()
        && (visual || !matches!(format, Format::Ppt | Format::Pptx | Format::Xlsx))
    {
        return Err(crate::invalid(
            "Use page only for PDF, PPT/PPTX slides, or XLSX sheets in text mode.",
        ));
    }
    if params.detail.is_some() && (!visual || params.image_index.is_none()) {
        return Err(crate::invalid(
            "Image detail requires selecting one embedded image.",
        ));
    }
    if !visual && params.image_index.is_some() {
        return Err(crate::invalid(
            "Image index requires an explicit visual read.",
        ));
    }
    if visual && format.media_prefix().is_none() {
        return Err(Error::new(
            "no_visual_view",
            "This format supports text only. For a visual page, provide a PDF.",
        ));
    }
    if visual && params.revision.is_some() && params.image_index.is_none() {
        return Err(crate::invalid(
            "Image continuation requires the selected image index.",
        ));
    }
    if !visual && format == Format::Docx {
        return docx::read(reader, metadata, params, offset, count);
    }
    if !visual && format == Format::Csv {
        if params.revision.is_some() {
            return Err(crate::invalid("CSV is text only."));
        }
        let mut output =
            super::text::read(reader, metadata, offset, count, params.line_byte_offset)?;
        output["kind"] = json!("document_text");
        output["format"] = json!("csv");
        return Ok(output);
    }
    let source_revision = media::revision(metadata);
    if metadata.len() > MAX_SOURCE as u64 {
        return Err(limit());
    }
    if visual {
        let prefix = format.media_prefix().ok_or_else(invalid)?;
        if let Some(index) = params.image_index {
            let detail = params.detail.unwrap_or_default();
            return cache.page(
                &params,
                source_revision.clone(),
                render::Source::Embedded(format, index, detail),
                || {
                    let mut archive =
                        package::archive(snapshot(reader, metadata, &source_revision)?)?;
                    guard_package(&mut archive, format)?;
                    let entries = assets(&mut archive, prefix)?;
                    let name = entries.get(index as usize - 1).ok_or_else(|| {
                        Error::new(
                            "image_index_out_of_range",
                            "Use an index from this document's image list.",
                        )
                    })?;
                    let bytes = package::member(&mut archive, name, 8 * 1024 * 1024)?
                        .ok_or_else(invalid)?;
                    let mime = media::sniff(&bytes).ok_or_else(|| {
                        Error::new("invalid_image", "Embedded asset is not a supported raster.")
                    })?;
                    let mut image = raster::prepare_bytes(&bytes, mime, detail)?;
                    image.embedded = Some((mime, name.clone(), entries.len() as u32));
                    Ok(image)
                },
            );
        }
        let mut zip = package::archive(snapshot(reader, metadata, &source_revision)?)?;
        guard_package(&mut zip, format)?;
        return Ok(json!({"kind":"document_images", "format":format.name(),
            "images":assets(&mut zip, prefix)?.into_iter().enumerate().map(|(i, name)| json!({"index":i+1,"name":name})).collect::<Vec<_>>() }));
    }
    if params.revision.is_some() {
        return Err(crate::invalid(
            "Text documents do not have image fragments.",
        ));
    }
    let bytes = snapshot(reader, metadata, &source_revision)?;
    let body = if format.media_prefix().is_some() {
        let mut archive = package::archive(bytes)?;
        guard_package(&mut archive, format)?;
        text::package_text(&mut archive, format, params.page.unwrap_or(1))?
    } else {
        let header = &bytes;
        if !(header.starts_with(OLE)
            || (matches!(format, Format::Rtf | Format::Doc) && header.starts_with(b"{\\rtf")))
        {
            return Err(invalid());
        }
        if format == Format::Ppt {
            ppt::read(header, params.page.unwrap_or(1))?
        } else {
            text::Text {
                body: legacy::read(format, header)?,
                section: None,
            }
        }
    };
    let mut output = super::text::paginate(&body.body, offset, count, params.line_byte_offset)?;
    output["kind"] = json!("document_text");
    output["format"] = json!(format.name());
    if let Some((page, total)) = body.section {
        render::add_pdf_metadata(&mut output, page, total);
    }
    Ok(output)
}

fn snapshot(
    mut reader: BufReader<File>,
    metadata: &Metadata,
    source_revision: &str,
) -> Result<Vec<u8>, Error> {
    let bytes = harmony_generic::io::read_bounded(&mut reader, MAX_SOURCE)
        .map_err(|_| open_file_error())?;
    if bytes.exceeded {
        return Err(limit());
    }
    if bytes.bytes.len() as u64 != metadata.len()
        || media::revision(&reader.get_ref().metadata().map_err(|_| open_file_error())?)
            != source_revision
    {
        return Err(media::changed());
    }
    Ok(bytes.bytes)
}

pub(crate) fn review_asset(file: &File, path: &str, index: u32) -> Result<String, Error> {
    let format = Format::detect(path).ok_or_else(invalid)?;
    let prefix = format.media_prefix().ok_or_else(invalid)?;
    let mut file = BufReader::new(file.try_clone().map_err(|_| open_file_error())?);
    let bytes =
        harmony_generic::io::read_bounded(&mut file, MAX_SOURCE).map_err(|_| open_file_error())?;
    if bytes.exceeded {
        return Err(limit());
    }
    let mut zip = package::archive(bytes.bytes)?;
    guard_package(&mut zip, format)?;
    assets(&mut zip, prefix)?
        .into_iter()
        .nth(index as usize - 1)
        .ok_or_else(|| {
            Error::new(
                "image_index_out_of_range",
                "Use an index from this document's image list.",
            )
        })
}

fn guard_package(archive: &mut package::Archive, format: Format) -> Result<(), Error> {
    if format == Format::Odt {
        let mime = package::member(archive, "mimetype", 256)?.ok_or_else(invalid)?;
        if mime != b"application/vnd.oasis.opendocument.text" {
            return Err(invalid());
        }
        return Ok(());
    }
    let (part, expected) = match format {
        Format::Docx => (
            "/word/document.xml",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml",
        ),
        Format::Pptx => (
            "/ppt/presentation.xml",
            "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml",
        ),
        Format::Xlsx => (
            "/xl/workbook.xml",
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
        ),
        _ => return Err(invalid()),
    };
    let data = package::required(archive, "[Content_Types].xml")?;
    let doc = package::xml(&data)?;
    let ns = "http://schemas.openxmlformats.org/package/2006/content-types";
    let root = doc.root_element();
    if !root.has_tag_name((ns, "Types"))
        || !root.children().any(|node| {
            node.has_tag_name((ns, "Override"))
                && node.attribute("PartName") == Some(part)
                && node.attribute("ContentType") == Some(expected)
        })
    {
        return Err(invalid());
    }
    Ok(())
}

fn assets(archive: &mut package::Archive, prefix: &str) -> Result<Vec<String>, Error> {
    let mut entries = std::collections::BTreeSet::new();
    let files = archive.files().map_err(|_| invalid())?;
    for entry in &mut *files {
        let entry = entry.map_err(|_| invalid())?;
        let Ok(name) = std::str::from_utf8(entry.name_raw()) else {
            continue;
        };
        if !name.starts_with(prefix) || !entry.is_file() || !package::safe_member(name) {
            continue;
        }
        if !Path::new(name)
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| {
                matches!(
                    ext.to_ascii_lowercase().as_str(),
                    "png" | "jpg" | "jpeg" | "gif" | "webp"
                )
            })
        {
            continue;
        }
        if entry.encrypted() || !entries.insert(name.to_owned()) {
            return Err(invalid());
        }
        if entries.len() > MAX_ASSETS || entries.iter().map(String::len).sum::<usize>() > 24 * 1024
        {
            return Err(limit());
        }
    }
    Ok(entries.into_iter().collect())
}

fn invalid() -> Error {
    Error::new(
        "invalid_document",
        "Document could not be read as its declared format, or is encrypted or unsupported.",
    )
}
fn limit() -> Error {
    Error::new(
        "document_limit",
        "Document exceeds a package, data or image-list resource limit.",
    )
}
