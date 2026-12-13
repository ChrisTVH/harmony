//! Bounded, read-only access to files beneath the backend working directory.

use harmony_core::{Capability, Error};
use serde_json::Value;

#[cfg(target_os = "linux")]
mod docx;
#[cfg(target_os = "linux")]
mod filesystem;
#[cfg(target_os = "linux")]
mod media;
#[cfg(target_os = "linux")]
mod pdf;
#[cfg(target_os = "linux")]
mod render;
#[cfg(target_os = "linux")]
mod svg;
#[cfg(target_os = "linux")]
mod text;

pub const CAPABILITY: Capability = Capability {
    operation: "read.file",
    summary: "Read a bounded text or image page from a workspace file.",
    permissions: &["filesystem_read"],
};

#[derive(Default)]
pub struct Reader {
    #[cfg(target_os = "linux")]
    cache: render::Cache,
}

impl Reader {
    pub fn read(&mut self, params: Option<Value>) -> Result<Value, Error> {
        #[cfg(target_os = "linux")]
        {
            let mut params: Params = serde_json::from_value(params.unwrap_or(Value::Null))
                .map_err(|_| invalid("Expected a path and optional offset and limit."))?;
            if params.view == Some(View::Image)
                && (params.offset.is_some()
                    || params.limit.is_some()
                    || params.line_byte_offset.is_some())
            {
                return Err(invalid(
                    "Line offsets and limits are only available for text.",
                ));
            }
            if params.view.is_some() && params.pdf_mode.is_some() {
                return Err(invalid("Specify either view or pdf_mode, not both."));
            }
            let limit = params.limit.unwrap_or(2_000);
            let offset = params.offset.unwrap_or(1);
            if !(1..=2_000).contains(&limit) || offset == 0 || offset.unsigned_abs() > 16_777_216 {
                return Err(invalid(
                    "limit must be 1–2000; offset must be a nonzero line number within ±16777216.",
                ));
            }
            if params.line_byte_offset.is_some() && !params.offset.is_some_and(|line| line > 0) {
                return Err(invalid(
                    "Line byte continuation requires a positive line offset.",
                ));
            }
            use std::io::{BufRead, BufReader};
            if !matches!(
                (&params.revision, params.byte_offset),
                (None, None) | (Some(_), Some(1..))
            ) {
                return Err(invalid(
                    "Image continuation requires both revision and a positive byte_offset.",
                ));
            }
            let file = filesystem::open_file(&params.path)?;
            let metadata = file.metadata().map_err(|_| filesystem::open_file_error())?;
            let mut reader = BufReader::new(file);
            let head = reader
                .fill_buf()
                .map_err(|_| filesystem::open_file_error())?;
            if pdf::header(head) {
                if params.view == Some(View::Image) {
                    params.pdf_mode = Some(pdf::Mode::Image);
                }
                return pdf::read(reader, &metadata, params, offset, limit, &mut self.cache);
            }
            if params.page.is_some() || params.pdf_mode.is_some() {
                return Err(invalid("page and pdf_mode apply only to PDF files."));
            }
            if docx::requested(&params) {
                if params.view == Some(View::Image) {
                    return Err(Error::new(
                        "no_visual_view",
                        "DOCX currently supports text extraction only.",
                    ));
                }
                return docx::read(reader, &metadata, params, offset, limit);
            }
            if let Some(mime) = media::sniff(head) {
                if params.view == Some(View::Text) {
                    return Err(Error::new(
                        "image_requires_view",
                        "Image files require the visual reader and a vision-capable model.",
                    ));
                }
                return media::read(reader.into_inner(), metadata, mime, params);
            }
            if params.view != Some(View::Text) && svg::requested(&params) {
                return self.cache.page(
                    &params,
                    media::revision(&metadata),
                    render::Source::Svg,
                    || svg::render(reader, &metadata),
                );
            }
            if params.revision.is_some() {
                return Err(media::changed());
            }
            if params.view == Some(View::Image) {
                return Err(Error::new(
                    "no_visual_view",
                    "File has no supported visual view.",
                ));
            }
            text::read(reader, &metadata, offset, limit, params.line_byte_offset)
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = params;
            Err(Error::new(
                "read_unavailable",
                "Workspace read is available on Linux only.",
            ))
        }
    }
}

/// Perform one independent request. Use a `Reader` to reuse a rendered
/// image across continuation calls.
pub fn read(params: Option<Value>) -> Result<Value, Error> {
    Reader::default().read(params)
}

#[cfg(target_os = "linux")]
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Params {
    path: String,
    offset: Option<i32>,
    limit: Option<usize>,
    line_byte_offset: Option<usize>,
    page: Option<u32>,
    pdf_mode: Option<pdf::Mode>,
    view: Option<View>,
    byte_offset: Option<u64>,
    revision: Option<String>,
}

#[cfg(target_os = "linux")]
#[derive(Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
enum View {
    Text,
    Image,
}

#[cfg(target_os = "linux")]
fn invalid(message: &'static str) -> Error {
    Error::new("invalid_request", message)
}
