//! One bounded rendered image for the current JSONL connection.

use harmony_core::Error;
use ring::digest::{Context, SHA256};
use serde_json::{Value, json};

use super::{Params, media};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Source {
    Svg,
    Pdf(u32),
    Raster(&'static str, super::raster::Detail),
    Embedded(super::office::Format, u32, super::raster::Detail),
}

#[derive(Default)]
pub(super) struct Cache(Option<Rendered>);

pub(super) struct Image {
    pub bytes: Vec<u8>,
    pub page_count: Option<u32>,
    pub raster: Option<(&'static str, super::raster::Info)>,
    pub embedded: Option<(&'static str, String, u32)>,
}

struct Rendered {
    path: String,
    source_revision: String,
    source: Source,
    revision: String,
    image: Image,
}

impl Cache {
    pub(super) fn page(
        &mut self,
        params: &Params,
        source_revision: String,
        source: Source,
        render: impl FnOnce() -> Result<Image, Error>,
    ) -> Result<Value, Error> {
        if let Some(revision) = &params.revision {
            if !revision
                .strip_prefix(&source_revision)
                .is_some_and(|suffix| suffix.starts_with(':'))
            {
                return Err(media::changed());
            }
            if let Some(saved) = self.0.as_ref().filter(|saved| {
                saved.path == params.path
                    && saved.source_revision == source_revision
                    && saved.source == source
            }) {
                return saved.page(params);
            }
        }

        // Direct clients may open a fresh connection for each page. Recreate
        // the image on a cache miss, and still check its revision before use.
        self.0 = None;
        let image = render()?;
        let mut digest = Context::new(&SHA256);
        match source {
            Source::Svg => digest.update(b"svg"),
            Source::Raster(mime, detail) => {
                digest.update(b"raster");
                digest.update(mime.as_bytes());
                digest.update(&[u8::from(detail == super::raster::Detail::High)]);
            }
            Source::Embedded(format, index, detail) => {
                digest.update(b"embedded");
                digest.update(format.name().as_bytes());
                digest.update(&index.to_be_bytes());
                digest.update(&[u8::from(detail == super::raster::Detail::High)]);
            }
            Source::Pdf(page) => {
                digest.update(b"pdf");
                digest.update(&page.to_be_bytes());
            }
        }
        digest.update(&image.bytes);
        let hex = harmony_generic::encoding::hex_lower(digest.finish().as_ref());
        let revision = format!("{source_revision}:{hex}");
        let saved = Rendered {
            path: params.path.clone(),
            source_revision,
            source,
            revision,
            image,
        };
        let result = saved.page(params)?;
        self.0 = Some(saved);
        Ok(result)
    }
}

impl Rendered {
    fn page(&self, params: &Params) -> Result<Value, Error> {
        let total = self.image.bytes.len() as u64;
        let (offset, length) = media::page_range(total, &self.revision, params)?;
        let bytes = &self.image.bytes[offset as usize..(offset + length) as usize];
        let mime = self
            .image
            .raster
            .as_ref()
            .map_or("image/png", |(mime, _)| *mime);
        let mut result = media::frame(mime, &self.revision, total, offset, bytes);
        match self.source {
            Source::Svg => result["source_mime"] = json!("image/svg+xml"),
            Source::Raster(source_mime, _) => {
                result["source_mime"] = json!(source_mime);
                let (_, raster) = self.image.raster.as_ref().expect("raster metadata");
                result["raster"] = json!(raster);
            }
            Source::Embedded(format, index, _) => {
                let (source_mime, name, count) = self
                    .image
                    .embedded
                    .as_ref()
                    .expect("embedded asset metadata");
                let (_, info) = self.image.raster.as_ref().expect("raster metadata");
                result["source_mime"] = json!(source_mime);
                result["raster"] = json!(info);
                result["embedded"] =
                    json!({"format": format.name(), "index": index, "name": name, "count": count});
            }
            Source::Pdf(page) => {
                result["source_mime"] = json!("application/pdf");
                let page_count = self.image.page_count.expect("PDF image page count");
                add_pdf_metadata(&mut result, page, page_count);
            }
        }
        Ok(result)
    }
}

pub(super) fn add_pdf_metadata(result: &mut Value, page: u32, page_count: u32) {
    result["page"] = json!(page);
    result["page_count"] = json!(page_count);
    result["next_page"] = json!((page < page_count).then_some(page + 1));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn params(path: &str) -> Params {
        serde_json::from_value(json!({"path": path})).unwrap()
    }

    #[test]
    fn continues_one_render_and_checks_revision_on_fresh_connection() {
        let mut cache = Cache::default();
        let source = Source::Pdf(1);
        let image = || {
            Ok(Image {
                bytes: vec![0x55; 64 * 1024],
                page_count: Some(2),
                raster: None,
                embedded: None,
            })
        };
        let mut params = params("test.pdf");
        let first = cache
            .page(&params, "meta".into(), source, image)
            .unwrap_or_else(|_| panic!("first page"));
        params.revision = Some(first["revision"].as_str().unwrap().into());
        params.byte_offset = first["next_byte_offset"].as_u64();
        let cached = cache
            .page(&params, "meta".into(), source, || {
                panic!("must not rerender")
            })
            .unwrap_or_else(|_| panic!("cached continuation"));
        let fresh = Cache::default()
            .page(&params, "meta".into(), source, image)
            .unwrap_or_else(|_| panic!("fresh continuation"));
        assert_eq!(cached, fresh);
        assert_eq!(cached["next_page"], 2);
        assert!(
            cache
                .page(&params, "changed".into(), source, || panic!(
                    "must reject before render"
                ))
                .is_err()
        );
        assert!(
            cache
                .page(&params, "meta".into(), Source::Pdf(2), image)
                .is_err()
        );
    }

    #[test]
    fn unrelated_paths_never_reuse_cached_data() {
        let mut cache = Cache::default();
        let source = Source::Svg;
        let mut request = params("one.svg");
        let first = cache
            .page(&request, "meta".into(), source, || {
                Ok(Image {
                    bytes: vec![1; 64 * 1024],
                    page_count: None,
                    raster: None,
                    embedded: None,
                })
            })
            .unwrap_or_else(|_| panic!("first page"));
        request.path = "two.svg".into();
        request.revision = Some(first["revision"].as_str().unwrap().into());
        request.byte_offset = first["next_byte_offset"].as_u64();
        assert!(
            cache
                .page(&request, "meta".into(), source, || Ok(Image {
                    bytes: vec![2; 64 * 1024],
                    page_count: None,
                    raster: None,
                    embedded: None,
                }))
                .is_err()
        );
    }
}
