use std::{
    fs::{File, Metadata},
    io::{Read, Seek, SeekFrom},
    os::unix::fs::MetadataExt,
};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use harmony_core::Error;
use serde_json::{Value, json};

use super::{Params, filesystem::open_file_error, invalid};

const CHUNK: u64 = 45 * 1024;
pub(super) const MAX_IMAGE: u64 = 2 * 1024 * 1024;

pub(super) fn sniff(head: &[u8]) -> Option<&'static str> {
    if head.starts_with(b"\x89PNG\r\n\x1a\n") && head.get(8..16) == Some(b"\0\0\0\rIHDR") {
        Some("image/png")
    } else if head.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if head.starts_with(b"GIF87a") || head.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if head.starts_with(b"RIFF") && head.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}

pub(super) fn revision(metadata: &Metadata) -> String {
    format!(
        "{:x}:{:x}:{:x}:{:x}:{:x}:{:x}:{:x}",
        metadata.dev(),
        metadata.ino(),
        metadata.len(),
        metadata.mtime(),
        metadata.mtime_nsec(),
        metadata.ctime(),
        metadata.ctime_nsec()
    )
}

pub(super) fn changed() -> Error {
    Error::new("file_changed", "File changed during reading; start again.")
}

pub(super) fn read(
    mut file: File,
    metadata: Metadata,
    mime: &'static str,
    params: Params,
) -> Result<Value, Error> {
    let revision = revision(&metadata);
    let total = metadata.len();
    let (offset, length) = page_range(total, &revision, &params)?;
    let mut data = vec![0; length as usize];
    file.seek(SeekFrom::Start(offset))
        .map_err(|_| open_file_error())?;
    file.read_exact(&mut data).map_err(|error| {
        if error.kind() == std::io::ErrorKind::UnexpectedEof {
            changed()
        } else {
            open_file_error()
        }
    })?;
    if self::revision(&file.metadata().map_err(|_| open_file_error())?) != revision {
        return Err(changed());
    }
    Ok(frame(mime, &revision, total, offset, &data))
}

pub(super) fn page_range(total: u64, revision: &str, params: &Params) -> Result<(u64, u64), Error> {
    let offset = params.byte_offset.unwrap_or(0);
    if params.offset.is_some() || params.limit.is_some() || params.line_byte_offset.is_some() {
        return Err(invalid(
            "Line offset and limit are only available for text.",
        ));
    }
    if total > MAX_IMAGE {
        return Err(Error::new(
            "image_too_large",
            "Image exceeds the 2 MiB input limit.",
        ));
    }
    if offset >= total || !offset.is_multiple_of(CHUNK) {
        return Err(invalid(
            "Use the next byte offset returned by the previous image page.",
        ));
    }
    if let Some(previous) = &params.revision
        && previous != revision
    {
        return Err(changed());
    }
    Ok((offset, CHUNK.min(total - offset)))
}

pub(super) fn frame(mime: &str, revision: &str, total: u64, offset: u64, data: &[u8]) -> Value {
    let next = offset + data.len() as u64;
    json!({
        "kind": "image",
        "mime": mime,
        "revision": revision,
        "total_bytes": total,
        "byte_offset": offset,
        "next_byte_offset": (next < total).then_some(next),
        "data": STANDARD.encode(data),
    })
}
