//! Local SVG rasterization. File and network resources are never resolved.

use std::{fs::File, fs::Metadata, io::BufReader, path::Path};

use harmony_core::Error;
use resvg::{
    tiny_skia::{Pixmap, Transform},
    usvg::{self, roxmltree},
};

use super::{Params, filesystem::open_file_error, media, render::Image};

const SOURCE_LIMIT: usize = 256 * 1024;
const MAX_DIMENSION: f32 = 1024.0;

pub(super) fn requested(params: &Params) -> bool {
    params.offset.is_none()
        && params.limit.is_none()
        && Path::new(&params.path)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("svg"))
}

fn invalid_svg() -> Error {
    Error::new(
        "invalid_svg",
        "Could not render SVG. Expected a valid UTF-8 SVG without a document type declaration.",
    )
}

fn rasterize(source: &str) -> Result<Vec<u8>, Error> {
    let document = roxmltree::Document::parse_with_options(
        source,
        roxmltree::ParsingOptions {
            allow_dtd: false,
            nodes_limit: 4096,
            ..Default::default()
        },
    )
    .map_err(|_| invalid_svg())?;
    if !document
        .root_element()
        .has_tag_name(("http://www.w3.org/2000/svg", "svg"))
    {
        return Err(invalid_svg());
    }
    if document
        .descendants()
        .any(|node| node.ancestors().take(66).count() > 65)
    {
        return Err(Error::new(
            "svg_too_complex",
            "SVG element nesting exceeds the rendering limit.",
        ));
    }

    let mut options = usvg::Options {
        image_href_resolver: usvg::ImageHrefResolver {
            // Block both arbitrary URIs and nested/embedded images.
            resolve_data: Box::new(|_, _, _| None),
            resolve_string: Box::new(|_, _| None),
        },
        ..Default::default()
    };
    if document
        .descendants()
        .any(|node| node.has_tag_name(("http://www.w3.org/2000/svg", "text")))
    {
        options.fontdb_mut().load_system_fonts();
    }
    let tree = usvg::Tree::from_xmltree(&document, &options).map_err(|_| invalid_svg())?;
    let size = tree.size();

    // Try the native or capped dimensions first, then shrink complex PNGs that exceed our wire budget.
    for max_dimension in [MAX_DIMENSION, 768.0, 512.0] {
        let scale = (max_dimension / size.width().max(size.height())).min(1.0);
        let width = (size.width() * scale).ceil().clamp(1.0, max_dimension) as u32;
        let height = (size.height() * scale).ceil().clamp(1.0, max_dimension) as u32;
        let mut pixmap = Pixmap::new(width, height).ok_or_else(invalid_svg)?;
        resvg::render(
            &tree,
            Transform::from_scale(scale, scale),
            &mut pixmap.as_mut(),
        );
        let png = pixmap.encode_png().map_err(|_| invalid_svg())?;
        if png.len() as u64 <= media::MAX_IMAGE {
            return Ok(png);
        }
    }
    Err(Error::new(
        "image_too_large",
        "Converted SVG exceeds the 2 MiB PNG limit.",
    ))
}

pub(super) fn render(mut reader: BufReader<File>, metadata: &Metadata) -> Result<Image, Error> {
    if metadata.len() > SOURCE_LIMIT as u64 {
        return Err(Error::new(
            "svg_too_large",
            "SVG source exceeds the 256 KiB rendering limit.",
        ));
    }
    let bounded = harmony_generic::io::read_bounded(&mut reader, SOURCE_LIMIT)
        .map_err(|_| open_file_error())?;
    let source = bounded.bytes;
    let before = media::revision(metadata);
    let after = media::revision(&reader.get_ref().metadata().map_err(|_| open_file_error())?);
    if before != after {
        return Err(media::changed());
    }
    if bounded.exceeded {
        return Err(Error::new(
            "svg_too_large",
            "SVG source exceeds the 256 KiB rendering limit.",
        ));
    }
    let source = std::str::from_utf8(&source).map_err(|_| invalid_svg())?;
    let bytes = rasterize(source.strip_prefix('\u{feff}').unwrap_or(source))?;
    Ok(Image {
        bytes,
        page_count: None,
        raster: None,
        embedded: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_color_and_caps_dimensions_proportionally() {
        let png = rasterize(
            r##"<svg xmlns="http://www.w3.org/2000/svg" width="2500" height="1000">
          <rect width="2500" height="1000" fill="#f00"/>
        </svg>"##,
        )
        .unwrap_or_else(|_| panic!("SVG should render"));
        let pixmap = Pixmap::decode_png(&png).unwrap();
        assert_eq!((pixmap.width(), pixmap.height()), (1024, 410));
        assert_eq!(pixmap.pixel(200, 200).unwrap().red(), 255);
    }

    #[test]
    fn rejects_document_types_and_does_not_render_images_or_scripts() {
        assert!(rasterize(r#"<!DOCTYPE svg [<!ENTITY x "red">]><svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>"#).is_err());
        let png = rasterize(
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8">
          <script>throw 1</script><image href="file:///outside.png" width="8" height="8"/>
        </svg>"#,
        )
        .unwrap_or_else(|_| panic!("unresolved images should be omitted"));
        let pixmap = Pixmap::decode_png(&png).unwrap();
        assert!(pixmap.data().iter().all(|byte| *byte == 0));
    }
}
