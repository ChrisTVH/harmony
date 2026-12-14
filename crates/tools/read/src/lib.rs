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

pub const PREPARE: Capability = Capability {
    operation: "read.prepare",
    summary: "Prepare an exact text or visual read awaiting human approval on this connection.",
    permissions: &["filesystem_read"],
};

pub const APPROVE: Capability = Capability {
    operation: "read.approve",
    summary: "Start a prepared read after the trusted host obtained approval.",
    permissions: &["filesystem_read"],
};

pub const CONTINUE: Capability = Capability {
    operation: "read.continue",
    summary: "Read the next fragment of the approved image on the same connection.",
    permissions: &["filesystem_read"],
};

#[cfg(target_os = "linux")]
struct Prepared {
    id: String,
    input: Params,
    file: std::fs::File,
    identity: [u64; 7],
}

#[cfg(target_os = "linux")]
struct ApprovedImage {
    review: Prepared,
    revision: String,
    next: u64,
}

#[cfg(target_os = "linux")]
fn stale() -> Error {
    Error::new(
        "stale_read_review",
        "The read review is no longer current. Review the file again.",
    )
}

#[cfg(target_os = "linux")]
fn identity(file: &std::fs::File) -> Result<[u64; 7], Error> {
    use std::os::unix::fs::MetadataExt;
    let m = file.metadata().map_err(|_| filesystem::open_file_error())?;
    Ok([
        m.dev(),
        m.ino(),
        m.size(),
        m.mtime() as u64,
        m.mtime_nsec() as u64,
        m.ctime() as u64,
        m.ctime_nsec() as u64,
    ])
}

#[derive(Default)]
pub struct Reader {
    #[cfg(target_os = "linux")]
    cache: render::Cache,
    #[cfg(target_os = "linux")]
    prepared: Option<Prepared>,
    #[cfg(target_os = "linux")]
    approved_image: Option<ApprovedImage>,
    #[cfg(target_os = "linux")]
    review_id: u64,
}

impl Reader {
    pub fn prepare(&mut self, input: Option<Value>) -> Result<Value, Error> {
        #[cfg(target_os = "linux")]
        {
            self.prepared = None;
            self.approved_image = None;
            let input = parse_params(input)?;
            let view = match input.view {
                Some(View::Text) => "text",
                Some(View::Image) => "image",
                None => return Err(invalid("Specify a text or image view for approval.")),
            };
            validate_params(&input)?;
            if input.revision.is_some() {
                return Err(invalid("A read review must start at the first fragment."));
            }
            let (file, path) =
                filesystem::review_file(&input.path, input.view == Some(View::Image))?;
            let snapshot = identity(&file)?;
            self.review_id = self
                .review_id
                .checked_add(1)
                .ok_or_else(|| invalid("Read review counter exhausted."))?;
            let workspace = std::env::current_dir().map_err(|_| filesystem::open_file_error())?;
            let created = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_err(|_| invalid("Cannot establish an exact read review ID."))?
                .as_nanos();
            let id = format!("{:x}-{created:x}-{}", std::process::id(), self.review_id);
            let result = serde_json::json!({
                "review_id": id, "path": path, "workspace": workspace, "view": view,
                "offset": input.offset.unwrap_or(1), "limit": input.limit.unwrap_or(2_000),
                "line_byte_offset": input.line_byte_offset, "page": input.page,
            });
            self.prepared = Some(Prepared {
                id,
                input,
                file,
                identity: snapshot,
            });
            Ok(result)
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = input;
            Err(unavailable())
        }
    }

    pub fn approve(&mut self, input: Option<Value>) -> Result<Value, Error> {
        #[cfg(target_os = "linux")]
        {
            self.approved_image = None;
            #[derive(serde::Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Approval {
                review_id: String,
            }
            let pending = self.prepared.take().ok_or_else(stale)?;
            let approval: Approval = serde_json::from_value(input.unwrap_or(Value::Null))
                .map_err(|_| invalid("Expected an exact read review ID."))?;
            if pending.id != approval.review_id {
                return Err(stale());
            }
            self.read_reviewed(pending, None)
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = input;
            Err(unavailable())
        }
    }

    pub fn continue_image(&mut self, input: Option<Value>) -> Result<Value, Error> {
        #[cfg(target_os = "linux")]
        {
            #[derive(serde::Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Continuation {
                review_id: String,
                offset: u64,
            }
            let approved = self.approved_image.take().ok_or_else(stale)?;
            let input: Continuation = serde_json::from_value(input.unwrap_or(Value::Null))
                .map_err(|_| invalid("Expected a reviewed image ID and its next byte offset."))?;
            if approved.review.id != input.review_id || approved.next != input.offset {
                return Err(stale());
            }
            self.read_reviewed(approved.review, Some((approved.next, approved.revision)))
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = input;
            Err(unavailable())
        }
    }

    #[cfg(target_os = "linux")]
    fn read_reviewed(
        &mut self,
        pending: Prepared,
        resume: Option<(u64, String)>,
    ) -> Result<Value, Error> {
        let (current, _) =
            filesystem::review_file(&pending.input.path, pending.input.view == Some(View::Image))?;
        if identity(&current)? != pending.identity || identity(&pending.file)? != pending.identity {
            return Err(stale());
        }
        let mut params = pending.input.clone();
        let previous_offset = resume.as_ref().map_or(0, |(offset, _)| *offset);
        if let Some((offset, revision)) = resume {
            params.byte_offset = Some(offset);
            params.revision = Some(revision);
        }
        let result = self.read_file(params, current)?;
        if identity(&pending.file)? != pending.identity {
            return Err(stale());
        }
        if pending.input.view == Some(View::Image) {
            if result["kind"] != "image" || result["byte_offset"].as_u64() != Some(previous_offset)
            {
                return Err(stale());
            }
            if let Some(next) = result["next_byte_offset"].as_u64() {
                let revision = result["revision"]
                    .as_str()
                    .filter(|_| next > previous_offset)
                    .ok_or_else(stale)?
                    .to_owned();
                self.approved_image = Some(ApprovedImage {
                    review: pending,
                    revision,
                    next,
                });
            }
        }
        Ok(result)
    }

    pub fn read(&mut self, input: Option<Value>) -> Result<Value, Error> {
        #[cfg(target_os = "linux")]
        {
            self.prepared = None;
            self.approved_image = None;
            let params = parse_params(input)?;
            validate_params(&params)?;
            let file = filesystem::open_file(&params.path, params.explicit_visual())?;
            self.read_file(params, file)
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = input;
            Err(unavailable())
        }
    }

    #[cfg(target_os = "linux")]
    fn read_file(&mut self, mut params: Params, file: std::fs::File) -> Result<Value, Error> {
        let (offset, limit) = validate_params(&params)?;
        use std::io::{BufRead, BufReader};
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
            if !params.explicit_visual() {
                filesystem::check_implicit_view(&params.path)?;
            }
            return media::read(reader.into_inner(), metadata, mime, params);
        }
        if params.view != Some(View::Text) && svg::requested(&params) {
            if !params.explicit_visual() {
                filesystem::check_implicit_view(&params.path)?;
            }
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
}

#[cfg(target_os = "linux")]
fn parse_params(input: Option<Value>) -> Result<Params, Error> {
    serde_json::from_value(input.unwrap_or(Value::Null))
        .map_err(|_| invalid("Expected a path and optional offset and limit."))
}

#[cfg(target_os = "linux")]
fn validate_params(params: &Params) -> Result<(i32, usize), Error> {
    if params
        .page
        .is_some_and(|page| !(1..=1_000_000).contains(&page))
    {
        return Err(invalid("PDF page must be between 1 and 1000000."));
    }
    if params.view == Some(View::Image)
        && (params.offset.is_some() || params.limit.is_some() || params.line_byte_offset.is_some())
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
    if !matches!(
        (&params.revision, params.byte_offset),
        (None, None) | (Some(_), Some(1..))
    ) {
        return Err(invalid(
            "Image continuation requires both revision and a positive byte_offset.",
        ));
    }
    Ok((offset, limit))
}

#[cfg(not(target_os = "linux"))]
fn unavailable() -> Error {
    Error::new(
        "read_unavailable",
        "Workspace read is available on Linux only.",
    )
}

/// Perform one independent request. Use a `Reader` to reuse a rendered
/// image across continuation calls.
pub fn read(params: Option<Value>) -> Result<Value, Error> {
    Reader::default().read(params)
}

#[cfg(target_os = "linux")]
#[derive(Clone, serde::Deserialize)]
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
impl Params {
    fn explicit_visual(&self) -> bool {
        self.view == Some(View::Image) || self.pdf_mode == Some(pdf::Mode::Image)
    }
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
