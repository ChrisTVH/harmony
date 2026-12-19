//! Private operator connection for an explicitly selected external raster.
use super::{Review, denied, resolve, stale};
use crate::{media, raster, render::Image};
use harmony_core::Error;
use ring::rand::{SecureRandom, SystemRandom};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{fs::File, io::BufReader, path::Path};

const SOURCE_LIMIT: usize = raster::SOURCE_CAP as usize;

#[derive(Default)]
pub struct ExternalRasterReviews(State);

#[derive(Default)]
enum State {
    #[default]
    Idle,
    Review(Review),
    Prepared {
        review: Review,
        image: Option<Image>,
        source_mime: &'static str,
        revision: String,
        next_offset: u64,
    },
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Request {
    Prepare {
        path: String,
    },
    Read {
        path: String,
        approval: String,
    },
    Next {
        path: String,
        approval: String,
        offset: u64,
    },
    Check {
        path: String,
        approval: String,
    },
}

fn current(
    project: &Path,
    review: &Review,
    path: &str,
    approval: &str,
) -> Result<super::Descriptor, Error> {
    if review.project != project {
        return Err(stale());
    }
    let (_, _, file) = resolve(
        project,
        Some(json!({ "path": path, "approval": approval })),
        Some(review),
        true,
    )?;
    if file.identity(SOURCE_LIMIT)? != review.identity {
        return Err(stale());
    }
    Ok(file)
}

impl ExternalRasterReviews {
    pub fn clear(&mut self) {
        self.0 = State::Idle;
    }

    /// Every failed or out-of-order exchange invalidates the private connection's ticket.
    pub fn request(&mut self, project: &Path, input: Option<Value>) -> Result<Value, Error> {
        let previous = std::mem::take(&mut self.0);
        match serde_json::from_value(input.unwrap_or_default()).map_err(|_| denied())? {
            Request::Prepare { path } => {
                let (file, root, descriptor) =
                    resolve(project, Some(json!({"path": path})), None, true)?;
                let (identity, bytes) = descriptor.snapshot(SOURCE_LIMIT)?;
                if bytes == 0 {
                    return Err(invalid_image());
                }
                let mut random = [0u8; 16];
                SystemRandom::new()
                    .fill(&mut random)
                    .map_err(|_| denied())?;
                let token = harmony_generic::encoding::hex_lower(&random);
                let result = json!({ "root": root, "path": file, "approval": token });
                self.0 = State::Review(Review {
                    token,
                    file,
                    project: project.to_owned(),
                    identity,
                });
                Ok(result)
            }
            Request::Read { path, approval } => {
                let State::Review(review) = previous else {
                    return Err(stale());
                };
                let descriptor = current(project, &review, &path, &approval)?;
                let fd =
                    harmony_generic::linux::descriptor::reopen_readable(&descriptor.file, false)
                        .map_err(|_| denied())?;
                let source = File::from(fd);
                let metadata = source.metadata().map_err(|_| denied())?;
                let revision = media::revision(&metadata);
                let mut source = BufReader::new(source);
                let source_mime = std::io::BufRead::fill_buf(&mut source)
                    .ok()
                    .and_then(media::sniff)
                    .ok_or_else(invalid_image)?;
                let image =
                    raster::prepare(source, &metadata, source_mime, raster::Detail::Standard)?;
                current(project, &review, &path, &approval)?;
                self.page(review, image, source_mime, revision, 0)
            }
            Request::Next {
                path,
                approval,
                offset,
            } => {
                let State::Prepared {
                    review,
                    image: Some(image),
                    source_mime,
                    revision,
                    next_offset,
                } = previous
                else {
                    return Err(stale());
                };
                if offset != next_offset {
                    return Err(stale());
                }
                current(project, &review, &path, &approval)?;
                self.page(review, image, source_mime, revision, offset)
            }
            Request::Check { path, approval } => {
                let State::Prepared {
                    review,
                    image: None,
                    ..
                } = previous
                else {
                    return Err(stale());
                };
                current(project, &review, &path, &approval)?;
                Ok(json!({"checked": true}))
            }
        }
    }

    fn page(
        &mut self,
        review: Review,
        image: Image,
        source_mime: &'static str,
        revision: String,
        offset: u64,
    ) -> Result<Value, Error> {
        let total = image.bytes.len() as u64;
        if offset >= total || total > media::MAX_IMAGE {
            return Err(invalid_image());
        }
        let end = total.min(offset + media::CHUNK);
        let (mime, info) = image.raster.as_ref().ok_or_else(invalid_image)?;
        let mut result = media::frame(
            mime,
            &revision,
            total,
            offset,
            &image.bytes[offset as usize..end as usize],
        );
        result["source_mime"] = json!(source_mime);
        result["raster"] = json!(info);
        self.0 = State::Prepared {
            review,
            image: (end < total).then_some(image),
            source_mime,
            revision,
            next_offset: end,
        };
        Ok(result)
    }
}

fn invalid_image() -> Error {
    Error::new(
        "external_image_required",
        "Choose one supported PNG, JPEG, GIF or WebP raster.",
    )
}
