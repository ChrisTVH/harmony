mod poppler;

use std::{
    fs::{File, Metadata},
    io::{BufReader, Read, Write},
};

use harmony_core::Error;
use rustix::fs::{MemfdFlags, SealFlags, fcntl_add_seals, memfd_create};
use serde_json::{Value, json};

use super::{Params, invalid, media, render, text};
use poppler::{Program, Reader};

const MAX_PDF: u64 = 16 * 1024 * 1024;

pub(super) fn header(head: &[u8]) -> bool {
    let sample = &head[..head.len().min(1024)];
    if sample.starts_with(b"%PDF-") {
        return true;
    }
    // Also accept a PDF version header after a text preamble when the next
    // line has the conventional binary marker. Do not classify a text example as a PDF.
    sample.windows(8).enumerate().any(|(at, header)| {
        if !header.starts_with(b"%PDF-")
            || !header[5].is_ascii_digit()
            || header[6] != b'.'
            || !header[7].is_ascii_digit()
            || std::str::from_utf8(&sample[..at]).map_or(true, |prefix| prefix.contains('\0'))
        {
            return false;
        }
        let body = &sample[at + 8..];
        let body = body.trim_ascii_start();
        body.first() == Some(&b'%')
            && body
                .get(1..5)
                .is_some_and(|bytes| bytes.iter().all(|byte| *byte >= 128))
    })
}

fn snapshot(mut file: BufReader<File>, metadata: &Metadata) -> Result<File, Error> {
    if metadata.len() > MAX_PDF {
        return Err(Error::new("pdf_too_large", "PDF source exceeds 16 MiB."));
    }
    let before = media::revision(metadata);
    let failure = || {
        Error::new(
            "pdf_read_failed",
            "Could not create a private PDF snapshot.",
        )
    };
    let mut input = File::from(
        memfd_create(
            "harmony-pdf",
            MemfdFlags::CLOEXEC | MemfdFlags::ALLOW_SEALING,
        )
        .map_err(|_| failure())?,
    );
    let count =
        std::io::copy(&mut (&mut file).take(MAX_PDF + 1), &mut input).map_err(|_| failure())?;
    if count > MAX_PDF {
        return Err(Error::new("pdf_too_large", "PDF source exceeds 16 MiB."));
    }
    if media::revision(&file.get_ref().metadata().map_err(|_| failure())?) != before {
        return Err(media::changed());
    }
    input.flush().map_err(|_| failure())?;
    fcntl_add_seals(
        &input,
        SealFlags::SEAL | SealFlags::SHRINK | SealFlags::GROW | SealFlags::WRITE,
    )
    .map_err(|_| failure())?;
    Ok(input)
}

pub(super) fn read(
    file: BufReader<File>,
    metadata: &Metadata,
    params: Params,
    offset: i32,
    limit: usize,
    cache: &mut render::Cache,
) -> Result<Value, Error> {
    let page = params.page.unwrap_or(1);
    let mode = params.pdf_mode.unwrap_or_default();
    if page == 0 || page > 1_000_000 {
        return Err(invalid("PDF page must be between 1 and 1000000."));
    }
    if mode == Mode::Image
        && (params.offset.is_some() || params.limit.is_some() || params.line_byte_offset.is_some())
    {
        return Err(invalid(
            "Line offset and limit are only available in PDF text mode.",
        ));
    }
    if mode == Mode::Text && params.revision.is_some() {
        return Err(invalid(
            "Byte continuation is only available in PDF image mode.",
        ));
    }
    if mode == Mode::Image {
        return cache.page(
            &params,
            media::revision(metadata),
            render::Source::Pdf(page),
            || render_image(file, metadata, page),
        );
    }

    let (reader, mut input, page_count) = open_page(file, metadata, page)?;
    let number = page.to_string();
    let bytes = reader.run(
        Program::Text,
        &[
            "-f", &number, "-l", &number, "-enc", "UTF-8", "-layout", "-nopgbrk", "-", "-",
        ],
        &mut input,
        1024 * 1024,
    )?;
    let source = std::str::from_utf8(&bytes)
        .map_err(|_| Error::new("pdf_read_failed", "PDF text is not valid UTF-8."))?;
    let mut result = text::paginate(
        if source.trim().is_empty() { "" } else { source },
        offset,
        limit,
        params.line_byte_offset,
    )?;
    result["kind"] = json!("pdf_text");
    render::add_pdf_metadata(&mut result, page, page_count);
    Ok(result)
}

fn open_page(
    file: BufReader<File>,
    metadata: &Metadata,
    page: u32,
) -> Result<(Reader, File, u32), Error> {
    let mut input = snapshot(file, metadata)?;
    let reader = Reader::new()?;
    let info = reader.run(Program::Info, &["-"], &mut input, 64 * 1024)?;
    let page_count = String::from_utf8_lossy(&info)
        .lines()
        .find_map(|line| {
            line.strip_prefix("Pages:")
                .and_then(|count| count.trim().parse::<u32>().ok())
        })
        .filter(|count| *count > 0)
        .ok_or_else(|| Error::new("pdf_read_failed", "Could not determine the PDF page count."))?;
    if page > page_count {
        return Err(Error::new(
            "pdf_page_out_of_range",
            "Requested page is beyond the end of the PDF.",
        ));
    }
    Ok((reader, input, page_count))
}

fn render_image(
    file: BufReader<File>,
    metadata: &Metadata,
    page: u32,
) -> Result<render::Image, Error> {
    let (reader, mut input, page_count) = open_page(file, metadata, page)?;
    let number = page.to_string();
    let bytes = reader.run(
        Program::Image,
        &[
            "-f",
            &number,
            "-l",
            &number,
            "-png",
            "-singlefile",
            "-scale-to",
            "768",
            "-",
        ],
        &mut input,
        media::MAX_IMAGE as usize,
    )?;
    if media::sniff(&bytes) != Some("image/png") {
        return Err(Error::new(
            "pdf_read_failed",
            "Poppler did not return a PNG.",
        ));
    }
    Ok(render::Image {
        bytes,
        page_count: Some(page_count),
        raster: None,
        embedded: None,
    })
}

#[derive(Clone, Copy, PartialEq, Eq, Default, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Mode {
    #[default]
    Text,
    Image,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_pdf_headers_without_using_file_extensions() {
        assert!(header(b"%PDF-1.7\n"));
        assert!(header(b"Preamble\n%PDF-1.4\n%\xe2\xe3\xcf\xd3\n"));
        assert!(!header(b"Example text: %PDF-1.4\n% printable comment"));
        assert!(!header(b"\0bad prefix\n%PDF-1.4\n%\xe2\xe3\xcf\xd3\n"));
    }
}
