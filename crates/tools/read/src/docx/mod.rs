//! Read the main body of a DOCX package without opening referenced resources.

mod package;
mod text;

use std::{
    fs::{File, Metadata},
    io::BufReader,
    path::Path,
};

use harmony_core::Error;
use serde_json::{Value, json};

use super::{Params, filesystem::open_file_error, invalid, media};

const MAX_PACKAGE: usize = 16 * 1024 * 1024;

pub(super) fn requested(params: &Params) -> bool {
    Path::new(&params.path)
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("docx"))
}

pub(super) fn read(
    mut reader: BufReader<File>,
    metadata: &Metadata,
    params: Params,
    offset: i32,
    limit: usize,
) -> Result<Value, Error> {
    if params.revision.is_some() || params.byte_offset.is_some() {
        return Err(invalid(
            "Image continuation is not available for DOCX files.",
        ));
    }
    if metadata.len() > MAX_PACKAGE as u64 {
        return Err(too_large());
    }
    let package = harmony_generic::io::read_bounded(&mut reader, MAX_PACKAGE)
        .map_err(|_| open_file_error())?;
    if media::revision(&reader.get_ref().metadata().map_err(|_| open_file_error())?)
        != media::revision(metadata)
    {
        return Err(media::changed());
    }
    if package.exceeded {
        return Err(too_large());
    }
    let xml = package::main_document(package.bytes)?;
    let content = text::body(&xml)?;
    let mut result = super::text::paginate(&content, offset, limit, params.line_byte_offset)?;
    result["kind"] = json!("docx_text");
    Ok(result)
}

fn invalid_docx() -> Error {
    Error::new(
        "invalid_docx",
        "Could not read the main document from this DOCX. It may be invalid or encrypted.",
    )
}

fn too_large() -> Error {
    Error::new(
        "docx_too_large",
        "DOCX exceeds the package or uncompressed XML limit.",
    )
}
