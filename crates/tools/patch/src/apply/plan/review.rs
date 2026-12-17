//! Build a bounded review and bind it to the exact workspace and plan.

use std::collections::BTreeSet;
use std::path::Path;
use std::time::{Duration, Instant};

use harmony_core::Error;
use ring::digest::{Context, SHA256};

use crate::apply::{
    Preview, formatter,
    report::{Change, Confinement, FileDiff},
};

use super::{Content, Entry, Image, Plan, Planned, Root, fs_error};

const MAX_REVIEW_BYTES: usize = 48 * 1024;
const MAX_RESULT_BYTES: usize = 60 * 1024;

impl Entry {
    fn bytes_for<'a>(&'a self, image: &'a Image) -> Option<&'a [u8]> {
        match image {
            Image::Original => self
                .original
                .as_ref()
                .and_then(|snapshot| snapshot.file.as_ref())
                .map(|file| file.bytes.as_slice()),
            Image::Missing => None,
            Image::Written(content) => Some(&content.bytes),
        }
    }
}

impl Plan {
    pub(super) fn format_final_files(&mut self, executable: &Path) -> Result<(), Error> {
        let mut touched = BTreeSet::new();
        let deadline = Instant::now() + Duration::from_secs(8);
        let mut batch = formatter::Batch::default();
        for index in (0..self.operations.len()).rev() {
            let (path, after) = match &self.operations[index] {
                Planned::Write { path, after, .. } => (path.clone(), after.clone()),
                Planned::Move {
                    from, path, after, ..
                } => {
                    touched.insert(from.clone());
                    (path.clone(), after.clone())
                }
                Planned::Delete { path, .. } => {
                    touched.insert(path.clone());
                    continue;
                }
            };
            if !touched.insert(path.clone())
                || Path::new(&path).extension().is_none_or(|ext| ext != "rs")
            {
                continue;
            }
            let bytes = batch.rustfmt(executable, &after.bytes, deadline)?;
            if bytes == after.bytes {
                continue;
            }
            let updated = self.content(bytes, after.mode, after.owner, after.label.clone())?;
            match &mut self.operations[index] {
                Planned::Write { after, .. } | Planned::Move { after, .. } => {
                    *after = updated.clone()
                }
                Planned::Delete { .. } => unreachable!(),
            }
            self.set(&path, Image::Written(updated));
        }
        Ok(())
    }

    pub(super) fn review(
        &self,
        root: &Root,
        workspace: &Path,
        text: &str,
        review_required: bool,
        external: bool,
    ) -> Result<Preview, Error> {
        let mut digest = Context::new(&SHA256);
        field(
            &mut digest,
            if external {
                b"harmony-external-patch-review-v1"
            } else {
                b"harmony-patch-review-v2"
            },
        );
        field(&mut digest, workspace.as_os_str().as_encoded_bytes());
        field(&mut digest, text.as_bytes());
        field(&mut digest, &[u8::from(review_required)]);
        field(
            &mut digest,
            &serde_json::to_vec(&root.fingerprint_identity().map_err(fs_error)?)
                .expect("root identity serializes"),
        );
        let confinement = if let Some(boundary) = root.boundary_fingerprint() {
            field(&mut digest, b"dedicated-tmpfs");
            field(
                &mut digest,
                &serde_json::to_vec(&boundary).expect("boundary serializes"),
            );
            Some(Confinement::DedicatedTmpfs)
        } else {
            None
        };
        let mut diffs = Vec::new();
        let mut budget = MAX_REVIEW_BYTES;
        field(&mut digest, &(self.directories.len() as u64).to_be_bytes());
        for (path, identity) in &self.directories {
            field(&mut digest, path.as_bytes());
            field(
                &mut digest,
                &serde_json::to_vec(identity).expect("directory identity serializes"),
            );
            if identity.is_none() {
                let mut diff = String::new();
                append(
                    &mut diff,
                    "Create directory (mode 0700, restricted by umask).",
                    &mut budget,
                )?;
                diffs.push(FileDiff {
                    change: Change::CreatedDirectory { path: path.clone() },
                    diff,
                });
            }
        }
        field(&mut digest, &(self.entries.len() as u64).to_be_bytes());
        for (path, entry) in &self.entries {
            field(&mut digest, path.as_bytes());
            if let Some(original) = &entry.original {
                field(
                    &mut digest,
                    &serde_json::to_vec(&original.parent).expect("parent identity serializes"),
                );
            } else {
                field(&mut digest, b"planned-parent");
            }
            if let Some(file) = entry
                .original
                .as_ref()
                .and_then(|snapshot| snapshot.file.as_ref())
            {
                field(&mut digest, b"present");
                field(
                    &mut digest,
                    &serde_json::to_vec(&file.fingerprint_metadata())
                        .expect("file identity serializes"),
                );
                field(
                    &mut digest,
                    &serde_json::to_vec(&file.label).expect("label serializes"),
                );
                field(&mut digest, &file.bytes);
            } else {
                field(&mut digest, b"absent");
            }
        }
        field(&mut digest, &(self.operations.len() as u64).to_be_bytes());
        for op in &self.operations {
            let change = op.change();
            field(
                &mut digest,
                &serde_json::to_vec(&change).expect("change serializes"),
            );
            let (old_path, new_path, before, after, metadata) = match op {
                Planned::Write {
                    path,
                    before,
                    after,
                    ..
                } => (
                    path,
                    path,
                    self.entries[path].bytes_for(before),
                    Some(after.bytes.as_slice()),
                    Some(after),
                ),
                Planned::Delete { path, before } => {
                    (path, path, self.entries[path].bytes_for(before), None, None)
                }
                Planned::Move {
                    from,
                    path,
                    source,
                    after,
                    ..
                } => (
                    from,
                    path,
                    self.entries[from].bytes_for(source),
                    Some(after.bytes.as_slice()),
                    Some(after),
                ),
            };
            if let Some(content) = metadata {
                field(&mut digest, b"postimage");
                let Content {
                    bytes,
                    mode,
                    owner,
                    label,
                } = content.as_ref();
                field(&mut digest, &mode.to_be_bytes());
                field(
                    &mut digest,
                    &serde_json::to_vec(owner).expect("ownership serializes"),
                );
                field(
                    &mut digest,
                    &serde_json::to_vec(label).expect("label serializes"),
                );
                field(&mut digest, bytes);
            } else {
                field(&mut digest, b"deleted");
            }
            let diff = render(old_path, new_path, before, after, &mut budget)?;
            diffs.push(FileDiff { change, diff });
        }
        let approval = harmony_generic::encoding::hex_lower(digest.finish().as_ref());
        let result = Preview {
            workspace: workspace.display().to_string(),
            approval,
            diffs,
            review_required,
            confinement,
        };
        // Size check includes JSON escaping, not just the rendered diff bytes.
        if serde_json::to_vec(&result)
            .expect("preview serializes")
            .len()
            > MAX_REVIEW_BYTES
        {
            return Err(too_large());
        }
        // Also bound the eventual success response (diffs plus the changes
        // list). Leave room for the bounded apply ID and JSONL envelope.
        let mut applied = serde_json::json!({
            "changes": result.diffs.iter().map(|item| &item.change).collect::<Vec<_>>(),
            "diffs": &result.diffs,
        });
        if let Some(proof) = confinement {
            applied["confinement"] = serde_json::json!(proof);
        }
        if applied.to_string().len() > MAX_RESULT_BYTES {
            return Err(too_large());
        }
        Ok(result)
    }
}

fn field(digest: &mut Context, bytes: &[u8]) {
    digest.update(&(bytes.len() as u64).to_be_bytes());
    digest.update(bytes);
}

fn too_large() -> Error {
    Error::new(
        "limit_exceeded",
        "Patch review or result exceeds the JSONL budget. Split the patch; no changes were applied.",
    )
}

fn append(output: &mut String, text: &str, budget: &mut usize) -> Result<(), Error> {
    *budget = budget.checked_sub(text.len()).ok_or_else(too_large)?;
    output.push_str(text);
    Ok(())
}

fn render(
    old_path: &str,
    new_path: &str,
    before: Option<&[u8]>,
    after: Option<&[u8]>,
    budget: &mut usize,
) -> Result<String, Error> {
    let mut out = String::new();
    let from = before.map_or_else(|| "/dev/null".to_owned(), |_| format!("a/{old_path}"));
    let to = after.map_or_else(|| "/dev/null".to_owned(), |_| format!("b/{new_path}"));
    append(&mut out, &format!("--- {from}\n+++ {to}\n"), budget)?;
    let before = lines(before.unwrap_or_default());
    let after = lines(after.unwrap_or_default());
    let prefix = before
        .iter()
        .zip(&after)
        .take_while(|(left, right)| left == right)
        .count();
    let suffix = before[prefix..]
        .iter()
        .rev()
        .zip(after[prefix..].iter().rev())
        .take_while(|(left, right)| left == right)
        .count();
    let before = &before[prefix..before.len() - suffix];
    let after = &after[prefix..after.len() - suffix];
    let (mut old, mut new) = (0, 0);
    while old < before.len() || new < after.len() {
        if old < before.len() && new < after.len() && before[old] == after[new] {
            old += 1;
            new += 1;
            continue;
        }
        let (start_old, start_new) = (old, new);
        let mut body = String::new();
        loop {
            let (removed, added) = (old, new);
            // Bounded local resynchronization, never eliding unmatched lines.
            while old < before.len() && new < after.len() && before[old] != after[new] {
                let deleted = before[old..]
                    .iter()
                    .take(32)
                    .position(|line| *line == after[new]);
                let inserted = after[new..]
                    .iter()
                    .take(32)
                    .position(|line| *line == before[old]);
                match (deleted, inserted) {
                    (Some(n), other) if other.is_none_or(|m| n < m) => old += n,
                    (_, Some(n)) => new += n,
                    _ => {
                        old += 1;
                        new += 1;
                    }
                }
            }
            if old == before.len() || new == after.len() {
                old = before.len();
                new = after.len();
            }
            for line in &before[removed..old] {
                diff_line(&mut body, "-", line, budget)?;
            }
            for line in &after[added..new] {
                diff_line(&mut body, "+", line, budget)?;
            }
            let gap = before[old..]
                .iter()
                .zip(&after[new..])
                .take(4)
                .take_while(|(a, b)| a == b)
                .count();
            if !(1..=3).contains(&gap) || (old + gap == before.len() && new + gap == after.len()) {
                break;
            }
            for line in &before[old..old + gap] {
                diff_line(&mut body, " ", line, budget)?;
            }
            old += gap;
            new += gap;
        }
        let (old_count, new_count) = (old - start_old, new - start_new);
        let old_line = prefix + start_old + usize::from(old_count != 0);
        let new_line = prefix + start_new + usize::from(new_count != 0);
        append(
            &mut out,
            &format!("@@ -{old_line},{old_count} +{new_line},{new_count} @@\n"),
            budget,
        )?;
        out.push_str(&body);
    }
    Ok(out)
}

fn diff_line(out: &mut String, marker: &str, line: &str, budget: &mut usize) -> Result<(), Error> {
    append(out, marker, budget)?;
    append(out, line, budget)?;
    if !line.ends_with('\n') {
        append(out, "\n\\ No newline at end of file\n", budget)?;
    }
    Ok(())
}

fn lines(bytes: &[u8]) -> Vec<&str> {
    std::str::from_utf8(bytes)
        .expect("planned text is UTF-8")
        .split_inclusive('\n')
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nearby_changes_keep_neutral_context_in_the_operator_diff() {
        let diff = render(
            "file",
            "file",
            Some(b"old one\noperator marker\nold two\n"),
            Some(b"new one\noperator marker\nnew two\n"),
            &mut 256,
        )
        .ok()
        .unwrap();
        assert!(diff.ends_with(
            "@@ -1,3 +1,3 @@\n-old one\n+new one\n operator marker\n-old two\n+new two\n"
        ));
    }

    #[test]
    fn splits_distant_hunks_and_tracks_shifted_line_numbers() {
        let common = "retained\n".repeat(10_000);
        let before = format!("first\n{common}last");
        let after = format!("new\nfirst\n{common}updated");
        let mut budget = 256;
        let diff = render(
            "file",
            "file",
            Some(before.as_bytes()),
            Some(after.as_bytes()),
            &mut budget,
        )
        .ok()
        .unwrap();
        assert!(diff.contains("@@ -0,0 +1,1 @@\n+new\n"));
        assert!(diff.contains("@@ -10002,1 +10003,1 @@\n-last\n"));
        assert!(!diff.contains("retained"));
        assert_eq!(diff.matches("No newline at end of file").count(), 2);
    }
}
