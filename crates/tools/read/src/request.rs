//! Decode and validate read request parameters before opening a file.

use super::{Error, Value, pdf};

pub(super) fn parse_params(input: Option<Value>) -> Result<Params, Error> {
    serde_json::from_value(input.unwrap_or(Value::Null))
        .map_err(|_| invalid("Expected a path and optional offset and limit."))
}

pub(super) fn validate_params(params: &Params) -> Result<(i32, usize), Error> {
    if params
        .page
        .is_some_and(|page| !(1..=1_000_000).contains(&page))
    {
        return Err(invalid(
            "Page, slide or sheet must be between 1 and 1000000.",
        ));
    }
    if params
        .image_index
        .is_some_and(|index| !(1..=128).contains(&index))
        || (params.image_index.is_some() && params.view != Some(View::Image))
    {
        return Err(invalid(
            "Embedded image index requires an explicit image view and an index from 1 to 128.",
        ));
    }
    if params.detail.is_some() && params.view != Some(View::Image) {
        return Err(invalid("Detail requires an explicit image view."));
    }
    if params.page.is_some() && (params.image_index.is_some() || params.detail.is_some()) {
        return Err(invalid(
            "Page cannot be combined with an embedded image index or raster detail.",
        ));
    }
    if params.explicit_visual()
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

#[derive(Clone, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Params {
    pub(super) path: String,
    pub(super) offset: Option<i32>,
    pub(super) limit: Option<usize>,
    pub(super) line_byte_offset: Option<usize>,
    pub(super) page: Option<u32>,
    pub(super) pdf_mode: Option<pdf::Mode>,
    pub(super) view: Option<View>,
    pub(super) detail: Option<super::raster::Detail>,
    pub(super) image_index: Option<u32>,
    pub(super) byte_offset: Option<u64>,
    pub(super) revision: Option<String>,
}

impl Params {
    pub(super) fn explicit_visual(&self) -> bool {
        self.view == Some(View::Image) || self.pdf_mode == Some(pdf::Mode::Image)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum View {
    Text,
    Image,
}

pub(super) fn invalid(message: &'static str) -> Error {
    Error::new("invalid_request", message)
}
