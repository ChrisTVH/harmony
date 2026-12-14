//! Decode one raster frame in a sealed, resource-limited worker.
use std::{
    fs::{File, Metadata},
    io::{BufReader, Read, Write},
};

use harmony_core::Error;
use rustix::fs::{MemfdFlags, SealFlags, fcntl_add_seals, memfd_create};
use serde::{Deserialize, Serialize};

use super::{media, render::Image};

mod worker;

const SOURCE_CAP: u64 = 8 * 1024 * 1024;
const MAX_PIXELS: u64 = 12_000_000;
const MAX_AXIS: u32 = 8_192;

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Detail {
    #[default]
    Standard,
    High,
}

impl Detail {
    fn edge(self) -> u32 {
        match self {
            Self::Standard => 960,
            Self::High => 1600,
        }
    }
}

#[derive(Debug, Serialize)]
pub(super) struct Info {
    pub source_width: u32,
    pub source_height: u32,
    pub width: u32,
    pub height: u32,
    pub detail: Detail,
}

fn input_too_large() -> Error {
    Error::new("image_too_large", "Raster source exceeds 8 MiB.")
}

fn invalid_image() -> Error {
    Error::new(
        "invalid_image",
        "The raster image is incomplete, malformed or unsupported.",
    )
}

fn snapshot(mut source: BufReader<File>, metadata: &Metadata) -> Result<File, Error> {
    if metadata.len() > SOURCE_CAP {
        return Err(input_too_large());
    }
    let failure = || {
        Error::new(
            "image_read_failed",
            "Could not capture a private image snapshot.",
        )
    };
    let mut sealed = File::from(
        memfd_create(
            "harmony-raster",
            MemfdFlags::CLOEXEC | MemfdFlags::ALLOW_SEALING,
        )
        .map_err(|_| failure())?,
    );
    let count = std::io::copy(&mut (&mut source).take(SOURCE_CAP + 1), &mut sealed)
        .map_err(|_| failure())?;
    if count > SOURCE_CAP {
        return Err(input_too_large());
    }
    if count != metadata.len()
        || media::revision(&source.get_ref().metadata().map_err(|_| failure())?)
            != media::revision(metadata)
    {
        return Err(media::changed());
    }
    fcntl_add_seals(
        &sealed,
        SealFlags::SEAL | SealFlags::SHRINK | SealFlags::GROW | SealFlags::WRITE,
    )
    .map_err(|_| failure())?;
    Ok(sealed)
}

fn dimensions(line: &[u8]) -> Result<(u32, u32), Error> {
    let line = std::str::from_utf8(line).map_err(|_| invalid_image())?;
    let (a, b) = line
        .trim_end_matches('\n')
        .split_once(' ')
        .ok_or_else(invalid_image)?;
    let parse = |part: &str| {
        part.parse::<u32>()
            .ok()
            .filter(|n| *n > 0)
            .ok_or_else(invalid_image)
    };
    Ok((parse(a)?, parse(b)?))
}

pub(super) fn prepare(
    file: BufReader<File>,
    metadata: &Metadata,
    source_mime: &'static str,
    detail: Detail,
) -> Result<Image, Error> {
    process(snapshot(file, metadata)?, source_mime, detail)
}

pub(super) fn prepare_bytes(
    bytes: &[u8],
    mime: &'static str,
    detail: Detail,
) -> Result<Image, Error> {
    if bytes.len() as u64 > SOURCE_CAP {
        return Err(input_too_large());
    }
    let mut input = File::from(
        memfd_create(
            "harmony-embedded",
            MemfdFlags::CLOEXEC | MemfdFlags::ALLOW_SEALING,
        )
        .map_err(|_| invalid_image())?,
    );
    input.write_all(bytes).map_err(|_| invalid_image())?;
    fcntl_add_seals(
        &input,
        SealFlags::SEAL | SealFlags::SHRINK | SealFlags::GROW | SealFlags::WRITE,
    )
    .map_err(|_| invalid_image())?;
    process(input, mime, detail)
}

fn process(input: File, source_mime: &'static str, detail: Detail) -> Result<Image, Error> {
    let input_format = match source_mime {
        "image/png" => "png:/input[0]",
        "image/jpeg" => "jpeg:/input[0]",
        "image/gif" => "gif:/input[0]",
        "image/webp" => "webp:/input[0]",
        _ => return Err(invalid_image()),
    };
    let worker = worker::Worker::new()?;
    let inspected = worker.probe(&input, input_format)?;
    let (source_width, source_height) = dimensions(&inspected)?;
    if source_width > MAX_AXIS
        || source_height > MAX_AXIS
        || u64::from(source_width) * u64::from(source_height) > MAX_PIXELS
    {
        return Err(Error::new(
            "image_dimensions_limit",
            "Raster image exceeds the axis or decoded pixel limit.",
        ));
    }

    let edge = detail.edge();
    let jpeg = source_mime == "image/jpeg";
    let output = worker.convert(input, input_format, edge, jpeg)?;
    let separator = output
        .iter()
        .take(32)
        .position(|b| *b == b'\n')
        .ok_or_else(invalid_image)?;
    let (width, height) = dimensions(&output[..separator])?;
    let bytes = output[separator + 1..].to_vec();
    let mime = if jpeg { "image/jpeg" } else { "image/png" };
    if width > edge || height > edge || media::sniff(&bytes) != Some(mime) {
        return Err(invalid_image());
    }
    if bytes.len() > media::MAX_IMAGE as usize {
        return Err(worker::output_limit());
    }
    Ok(Image {
        bytes,
        page_count: None,
        embedded: None,
        raster: Some((
            mime,
            Info {
                source_width,
                source_height,
                width,
                height,
                detail,
            },
        )),
    })
}
