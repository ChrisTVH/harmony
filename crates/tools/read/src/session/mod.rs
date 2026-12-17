//! Read connection state, pending approvals, and format dispatch.
mod approval;

#[cfg(not(target_os = "linux"))]
use crate::unavailable;
#[cfg(target_os = "linux")]
use crate::{
    Params, View, filesystem,
    formats::{office, pdf, raster, svg, text},
    invalid, media, parse_params, render, validate_params,
};
#[cfg(target_os = "linux")]
use approval::{ApprovedImage, Prepared};
use harmony_core::Error;
use serde_json::Value;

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
        if params.pdf_mode.is_some() {
            return Err(invalid("pdf_mode applies only to PDF files."));
        }
        if params.page.is_some() {
            return Err(invalid(
                "Use page for PDF pages, PPT/PPTX slides or XLSX sheets.",
            ));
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
