//! Connection-local review, identity binding and visual continuation.

use super::Reader;
#[cfg(not(target_os = "linux"))]
use crate::unavailable;
#[cfg(target_os = "linux")]
use crate::{Params, View, filesystem, invalid, parse_params, validate_params};
use harmony_core::Error;
use serde_json::Value;

#[cfg(target_os = "linux")]
pub(super) struct Prepared {
    id: String,
    input: Params,
    file: std::fs::File,
    identity: [u64; 7],
}

#[cfg(target_os = "linux")]
pub(super) struct ApprovedImage {
    review: Prepared,
    revision: String,
    next: u64,
}

#[cfg(target_os = "linux")]
fn stale() -> Error {
    Error::new(
        "stale_read_review",
        "The read review is no longer current. Review the file again.",
    )
}

#[cfg(target_os = "linux")]
fn identity(file: &std::fs::File) -> Result<[u64; 7], Error> {
    use std::os::unix::fs::MetadataExt;
    let m = file.metadata().map_err(|_| filesystem::open_file_error())?;
    Ok([
        m.dev(),
        m.ino(),
        m.size(),
        m.mtime() as u64,
        m.mtime_nsec() as u64,
        m.ctime() as u64,
        m.ctime_nsec() as u64,
    ])
}

impl Reader {
    pub fn prepare(&mut self, input: Option<Value>) -> Result<Value, Error> {
        #[cfg(target_os = "linux")]
        {
            self.prepared = None;
            self.approved_image = None;
            let input = parse_params(input)?;
            let view = match input.view {
                Some(View::Text) => "text",
                Some(View::Image) => "image",
                None => return Err(invalid("Specify a text or image view for approval.")),
            };
            validate_params(&input)?;
            if input.revision.is_some() {
                return Err(invalid("A read review must start at the first fragment."));
            }
            let (file, path) =
                filesystem::review_file(&input.path, input.view == Some(View::Image))?;
            let snapshot = identity(&file)?;
            self.review_id = self
                .review_id
                .checked_add(1)
                .ok_or_else(|| invalid("Read review counter exhausted."))?;
            let workspace = std::env::current_dir().map_err(|_| filesystem::open_file_error())?;
            let created = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_err(|_| invalid("Cannot establish an exact read review ID."))?
                .as_nanos();
            let id = format!("{:x}-{created:x}-{}", std::process::id(), self.review_id);
            let mut result = serde_json::json!({
                "review_id": id, "path": path, "workspace": workspace, "view": view,
                "offset": input.offset.unwrap_or(1), "limit": input.limit.unwrap_or(2_000),
                "line_byte_offset": input.line_byte_offset, "page": input.page,
            });
            if let Some(index) = input.image_index {
                result["image_index"] = serde_json::json!(index);
                result["asset_name"] =
                    serde_json::json!(crate::office::review_asset(&file, &path, index)?);
                if identity(&file)? != snapshot {
                    return Err(stale());
                }
            }
            if let Some(detail) = input.detail {
                result["detail"] = serde_json::json!(detail);
            }
            let policy = harmony_core::permissions::LocalPolicy::load_workspace(None)?;
            let review_required = policy.workspace_protected_review("read", &path)
                || (view == "image" && policy.workspace_protected_review("view", &path));
            result["review_required"] = serde_json::json!(review_required);
            if view == "text"
                && !review_required
                && let Some(standing) = policy.workspace_standing_scope("read", &path)
            {
                result["standing"] = standing;
            }
            self.prepared = Some(Prepared {
                id,
                input,
                file,
                identity: snapshot,
            });
            Ok(result)
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = input;
            Err(unavailable())
        }
    }

    pub fn approve(&mut self, input: Option<Value>) -> Result<Value, Error> {
        #[cfg(target_os = "linux")]
        {
            self.approved_image = None;
            #[derive(serde::Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Approval {
                review_id: String,
            }
            let pending = self.prepared.take().ok_or_else(stale)?;
            let approval: Approval = serde_json::from_value(input.unwrap_or(Value::Null))
                .map_err(|_| invalid("Expected an exact read review ID."))?;
            if pending.id != approval.review_id {
                return Err(stale());
            }
            self.read_reviewed(pending, None)
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = input;
            Err(unavailable())
        }
    }

    pub fn continue_image(&mut self, input: Option<Value>) -> Result<Value, Error> {
        #[cfg(target_os = "linux")]
        {
            #[derive(serde::Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Continuation {
                review_id: String,
                offset: u64,
            }
            let approved = self.approved_image.take().ok_or_else(stale)?;
            let input: Continuation = serde_json::from_value(input.unwrap_or(Value::Null))
                .map_err(|_| invalid("Expected a reviewed image ID and its next byte offset."))?;
            if approved.review.id != input.review_id || approved.next != input.offset {
                return Err(stale());
            }
            self.read_reviewed(approved.review, Some((approved.next, approved.revision)))
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = input;
            Err(unavailable())
        }
    }

    #[cfg(target_os = "linux")]
    fn read_reviewed(
        &mut self,
        pending: Prepared,
        resume: Option<(u64, String)>,
    ) -> Result<Value, Error> {
        let (current, _) =
            filesystem::review_file(&pending.input.path, pending.input.view == Some(View::Image))?;
        if identity(&current)? != pending.identity || identity(&pending.file)? != pending.identity {
            return Err(stale());
        }
        let mut params = pending.input.clone();
        let previous_offset = resume.as_ref().map_or(0, |(offset, _)| *offset);
        if let Some((offset, revision)) = resume {
            params.byte_offset = Some(offset);
            params.revision = Some(revision);
        }
        let result = self.read_file(params, current)?;
        if identity(&pending.file)? != pending.identity {
            return Err(stale());
        }
        if pending.input.view == Some(View::Image) {
            if previous_offset == 0
                && pending.input.image_index.is_none()
                && result["kind"] == "document_images"
            {
                return Ok(result);
            }
            if result["kind"] != "image" || result["byte_offset"].as_u64() != Some(previous_offset)
            {
                return Err(stale());
            }
            if let Some(next) = result["next_byte_offset"].as_u64() {
                let revision = result["revision"]
                    .as_str()
                    .filter(|_| next > previous_offset)
                    .ok_or_else(stale)?
                    .to_owned();
                self.approved_image = Some(ApprovedImage {
                    review: pending,
                    revision,
                    next,
                });
            }
        }
        Ok(result)
    }
}
