//! Bounded external edits. The trusted caller owns opt-in, project binding and consent.

use std::path::Path;

use harmony_core::Error;

use crate::apply::{
    Applied, Preview,
    plan::{Outcome, review_or_apply_external},
};

pub fn preview(root: &Path, expected_root: [u64; 2], patch_text: &str) -> Result<Preview, Error> {
    let Outcome::Preview(preview) =
        review_or_apply_external(root, expected_root, patch_text, None)?
    else {
        unreachable!("external preview never writes");
    };
    Ok(preview)
}

pub fn apply(
    root: &Path,
    expected_root: [u64; 2],
    patch_text: &str,
    approval: &str,
) -> Result<Applied, Error> {
    let Outcome::Applied(applied) =
        review_or_apply_external(root, expected_root, patch_text, Some(approval))?
    else {
        unreachable!("a confirmed external patch returns an effect");
    };
    Ok(applied)
}
