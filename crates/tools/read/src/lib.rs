//! Bounded, read-only access to files beneath the backend working directory.

use harmony_core::{Capability, Error};
use serde_json::Value;

mod approval;
#[cfg(target_os = "linux")]
use approval::{ApprovedImage, Prepared};
#[cfg(target_os = "linux")]
use request::{Params, View, invalid, parse_params, validate_params};

#[cfg(target_os = "linux")]
mod delegated;
#[cfg(target_os = "linux")]
mod docx;
#[cfg(target_os = "linux")]
pub mod external;
#[cfg(target_os = "linux")]
mod filesystem;
#[cfg(target_os = "linux")]
mod media;
#[cfg(target_os = "linux")]
mod office;
#[cfg(target_os = "linux")]
mod pdf;
#[cfg(target_os = "linux")]
mod raster;
#[cfg(target_os = "linux")]
mod render;
#[cfg(target_os = "linux")]
mod request;
#[cfg(target_os = "linux")]
mod svg;
#[cfg(target_os = "linux")]
mod text;

pub const CAPABILITY: Capability = Capability {
    operation: "read.file",
    summary: "Read a bounded text or image page from a workspace file.",
    permissions: &["filesystem_read"],
};

pub const CHECK_DELIVERY: Capability = Capability {
    operation: "read.check_delivery",
    summary: "Recheck current policy before disclosing a transient read without opening the file.",
    permissions: &[],
};

pub fn check_delivery(input: Option<Value>) -> Result<Value, Error> {
    #[cfg(target_os = "linux")]
    {
        #[derive(serde::Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Delivery {
            path: String,
            view: View,
            reviewed: bool,
        }
        let input: Delivery = serde_json::from_value(input.unwrap_or(Value::Null))
            .map_err(|_| invalid("Expected an exact file delivery scope."))?;
        filesystem::authorize_delivery(&input.path, input.view == View::Image, input.reviewed)?;
        Ok(serde_json::json!({"checked": true}))
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = input;
        Err(unavailable())
    }
}

pub const DELEGATED: Capability = Capability {
    operation: "read.delegated",
    summary: "Read a bounded text snapshot without using saved approvals.",
    permissions: &["filesystem_read"],
};

pub fn delegated(input: Option<Value>) -> Result<Value, Error> {
    #[cfg(target_os = "linux")]
    {
        delegated::read(input)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = input;
        Err(unavailable())
    }
}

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
            if params.image_index.is_some() {
                return Err(invalid(
                    "PDF uses a page number, not an embedded image index.",
                ));
            }
            if params.detail.is_some() {
                return Err(invalid("Raster detail does not apply to PDF pages."));
            }
            if params.view == Some(View::Image) {
                params.pdf_mode = Some(pdf::Mode::Image);
            }
            return pdf::read(reader, &metadata, params, offset, limit, &mut self.cache);
        }
        if let Some(format) = office::Format::detect(&params.path) {
            return office::read(
                reader,
                &metadata,
                params,
                offset,
                limit,
                format,
                &mut self.cache,
            );
        }
        if params.image_index.is_some() {
            return Err(invalid(
                "This file does not support embedded image selection.",
            ));
        }
        if params.page.is_some() || params.pdf_mode.is_some() {
            return Err(invalid("page and pdf_mode apply only to PDF files."));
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
            let detail = params.detail.unwrap_or_default();
            return self.cache.page(
                &params,
                media::revision(&metadata),
                render::Source::Raster(mime, detail),
                || raster::prepare(reader, &metadata, mime, detail),
            );
        }
        if params.detail.is_some() {
            return Err(invalid(
                "Detail is available only for PNG, JPEG, GIF and WebP.",
            ));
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
