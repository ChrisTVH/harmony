//! Format-specific decoding after the caller has checked access.
mod docx;
pub(super) mod office;
pub(super) mod pdf;
pub(super) mod raster;
pub(super) mod svg;
pub(super) mod text;
