//! Produce a local review preview, not authority to send it to a model.

use std::path::{Component, Path};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use harmony_core::{Error, permissions::SecondaryLimits};
use ring::digest::{SHA256, digest};
use serde::Deserialize;
use serde_json::{Value, json};

use super::{filesystem, media, raster};

const SOURCE_LIMIT: usize = 2 * 1024 * 1024;
const PREVIEW_LIMIT: usize = 32 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    path: String,
    agent: String,
    secondary: SecondaryLimits,
}

fn static_png(bytes: &[u8]) -> bool {
    if media::sniff(bytes) != Some("image/png") {
        return false;
    }
    let mut tail = &bytes[8..];
    while let Some(header) = tail.get(..8) {
        let length = u32::from_be_bytes(header[..4].try_into().unwrap()) as usize;
        let kind = &header[4..];
        let Some(next) = length.checked_add(12).and_then(|end| tail.get(end..)) else {
            return false;
        };
        match kind {
            b"acTL" | b"fcTL" | b"fdAT" => return false,
            b"IEND" => return length == 0 && next.is_empty(),
            _ => tail = next,
        }
    }
    false
}

pub(super) fn prepare(input: Option<Value>) -> Result<Value, Error> {
    if std::env::var("HARMONY_SECONDARY_IMAGE_PREVIEW").as_deref() != Ok("1") {
        return Err(Error::new(
            "permission_denied",
            "Secondary image preparation is not enabled.",
        ));
    }
    let invalid = || {
        Error::new(
            "invalid_request",
            "Expected a secondary policy, agent ID and exact relative PNG path.",
        )
    };
    let params: Input =
        serde_json::from_value(input.ok_or_else(invalid)?).map_err(|_| invalid())?;
    let path = Path::new(&params.path);
    let exact = path
        .components()
        .map(|component| match component {
            Component::Normal(part) => part.to_str(),
            _ => None,
        })
        .collect::<Option<Vec<_>>>()
        .is_some_and(|parts| parts.join("/") == params.path);
    if !exact
        || params.path.len() > 512
        || !path.extension().is_some_and(|ext| ext == "png")
        || params.agent.is_empty()
        || params.agent.len() > 48
        || !params
            .agent
            .bytes()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == b'-')
    {
        return Err(invalid());
    }

    let open = || filesystem::open_delegated_image(&params.path, &params.agent, &params.secondary);
    let source = open()?;
    let revision = |file: &std::fs::File| {
        file.metadata()
            .map(|info| media::revision(&info))
            .map_err(|_| filesystem::open_file_error())
    };
    let before = revision(&source)?;
    let capture = harmony_generic::io::read_bounded(&source, SOURCE_LIMIT)
        .map_err(|_| filesystem::open_file_error())?;
    if capture.exceeded {
        return Err(Error::new("image_too_large", "PNG source exceeds 2 MiB."));
    }
    if revision(&source)? != before {
        return Err(media::changed());
    }
    if !static_png(&capture.bytes) {
        return Err(Error::new(
            "unsupported_type",
            "Only a standalone static PNG is supported.",
        ));
    }

    let preview = raster::prepare_bytes(&capture.bytes, "image/png", raster::Detail::Standard)?;
    if preview.bytes.len() > PREVIEW_LIMIT {
        return Err(Error::new("image_too_large", "PNG preview exceeds 32 KiB."));
    }
    // Re-open the exact path and recheck delegated Read and View after rendering.
    // The caller must still review these exact bytes and verify authority before sending.
    if revision(&open()?)? != before {
        return Err(media::changed());
    }
    let hash = |bytes: &[u8]| {
        digest(&SHA256, bytes)
            .as_ref()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    };
    Ok(json!({
        "kind": "delegated_image_preview",
        "path": params.path,
        "mime": "image/png",
        "revision": before,
        "source_sha256": hash(&capture.bytes),
        "preview_sha256": hash(&preview.bytes),
        "data": STANDARD.encode(&preview.bytes),
    }))
}

#[cfg(test)]
mod tests {
    use super::static_png;

    fn chunk(kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let mut bytes = (data.len() as u32).to_be_bytes().to_vec();
        bytes.extend(kind);
        bytes.extend(data);
        bytes.extend([0; 4]);
        bytes
    }

    #[test]
    fn single_png_container_rejects_animation_truncation_and_trailing_bytes() {
        let mut head = b"\x89PNG\r\n\x1a\n".to_vec();
        head.extend(chunk(b"IHDR", &[0; 13]));
        let end = chunk(b"IEND", &[]);
        assert!(static_png(&[head.as_slice(), &end].concat()));
        for kind in [b"acTL", b"fcTL", b"fdAT"] {
            assert!(!static_png(
                &[head.as_slice(), &chunk(kind, &[0; 8]), &end].concat()
            ));
        }
        assert!(!static_png(&[head.as_slice(), &end[..8]].concat()));
        assert!(!static_png(&[head.as_slice(), &end, b"extra"].concat()));
    }
}
