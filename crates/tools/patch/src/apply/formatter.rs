//! Optional operator-selected rustfmt; it sees only the planned Rust text.

use std::{path::Path, process::Stdio, time::Duration};

use harmony_core::Error;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const MAX_OUTPUT_BYTES: usize = 1024 * 1024;

pub(super) fn rustfmt(
    executable: &Path,
    original: &[u8],
    remaining: Duration,
) -> Result<Vec<u8>, Error> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| failed())?;
    let timeout = remaining.min(Duration::from_secs(2));
    let text = std::str::from_utf8(original).map_err(|_| failed())?;
    let body = text.strip_prefix('\u{feff}').unwrap_or(text);
    let output = runtime.block_on(async {
        tokio::time::timeout(timeout, async {
            let mut child = tokio::process::Command::new(executable)
                .args([
                    "--emit",
                    "stdout",
                    "--edition",
                    "2024",
                    "--config-path",
                    "/dev/null",
                ])
                .current_dir("/")
                .env_clear()
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .spawn()
                .map_err(|_| failed())?;
            let mut input = child.stdin.take().ok_or_else(failed)?;
            let mut stream = child
                .stdout
                .take()
                .ok_or_else(failed)?
                .take(MAX_OUTPUT_BYTES as u64 + 1);
            let mut output = Vec::new();
            let bytes = body.as_bytes().to_vec();
            let send =
                tokio::spawn(async move { input.write_all(&bytes).await.map_err(|_| failed()) });
            stream
                .read_to_end(&mut output)
                .await
                .map_err(|_| failed())?;
            if output.len() > MAX_OUTPUT_BYTES {
                return Err(failed());
            }
            send.await.map_err(|_| failed())??;
            if !child.wait().await.map_err(|_| failed())?.success() {
                return Err(failed());
            }
            Ok(output)
        })
        .await
        .map_err(|_| {
            Error::new(
                "formatter_failed",
                "Rust formatter timed out; no changes were applied.",
            )
        })?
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

fn failed() -> Error {
    Error::new(
        "formatter_failed",
        "Rust formatter did not produce a usable result; no changes were applied.",
    )
}
