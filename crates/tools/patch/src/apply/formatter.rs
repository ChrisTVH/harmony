//! Optional operator-selected rustfmt; it sees only the planned Rust text.

use std::{
    path::Path,
    time::{Duration, Instant},
};

use harmony_core::Error;
use harmony_generic::process::{CaptureError, Input, Runner};

const MAX_OUTPUT_BYTES: usize = 1024 * 1024;

#[derive(Default)]
pub(super) struct Batch(Option<Runner>);

impl Batch {
    pub(super) fn rustfmt(
        &mut self,
        executable: &Path,
        original: &[u8],
        deadline: Instant,
    ) -> Result<Vec<u8>, Error> {
        let deadline = deadline.min(Instant::now() + Duration::from_secs(2));
        let runner = match &self.0 {
            Some(runner) => runner,
            None => self.0.insert(Runner::new().map_err(|_| failed())?),
        };
        let text = std::str::from_utf8(original).map_err(|_| failed())?;
        let body = text.strip_prefix('\u{feff}').unwrap_or(text);
        let mut command = tokio::process::Command::new(executable);
        command
            .args([
                "--emit",
                "stdout",
                "--edition",
                "2024",
                "--config-path",
                "/dev/null",
            ])
            .current_dir("/")
            .env_clear();
        let output = runner
            .capture_until(
                command,
                Input::Bytes(body.as_bytes()),
                MAX_OUTPUT_BYTES,
                deadline,
            )
            .map_err(|error| match error {
                CaptureError::Timeout => Error::new(
                    "formatter_failed",
                    "Rust formatter timed out; no changes were applied.",
                ),
                _ => failed(),
            })?;
        let mut formatted = String::from_utf8(output)
            .map_err(|_| failed())?
            .replace("\r\n", "\n");
        if formatted.contains(['\r', '\0']) {
            return Err(failed());
        }
        if body.ends_with('\n') && !formatted.ends_with('\n') && !formatted.is_empty() {
            formatted.push('\n');
        } else if !body.ends_with('\n') && formatted.ends_with('\n') {
            formatted.pop();
        }
        if body.contains("\r\n") {
            formatted = formatted.replace('\n', "\r\n");
        }
        if text.starts_with('\u{feff}') {
            formatted.insert(0, '\u{feff}');
        }
        Ok(formatted.into_bytes())
    }
}

fn failed() -> Error {
    Error::new(
        "formatter_failed",
        "Rust formatter did not produce a usable result; no changes were applied.",
    )
}
