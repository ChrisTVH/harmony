//! Bounded capture for short-lived, noninteractive programs.

use std::{
    fs::File,
    io,
    process::{ExitStatus, Stdio},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
};

pub enum Input<'a> {
    Bytes(&'a [u8]),
    File(File),
}

#[derive(Debug)]
pub enum CaptureError {
    Spawn(io::Error),
    Io(io::Error),
    Exit(ExitStatus),
    OutputLimit,
    Timeout,
}

pub struct Runner(tokio::runtime::Runtime);

impl Runner {
    pub fn new() -> io::Result<Self> {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map(Self)
    }

    /// Capture stdout, with stderr dropped. The caller owns command selection,
    /// cwd, environment, process-specific limits, and result policy.
    pub fn capture(
        &self,
        mut command: Command,
        input: Input<'_>,
        max_bytes: usize,
        deadline: Duration,
    ) -> Result<Vec<u8>, CaptureError> {
        self.0.block_on(async {
            let bytes = match input {
                Input::Bytes(bytes) => {
                    command.stdin(Stdio::piped());
                    Some(bytes.to_vec())
                }
                Input::File(file) => {
                    command.stdin(Stdio::from(file));
                    None
                }
            };
            let mut child = command
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true)
                .spawn()
                .map_err(CaptureError::Spawn)?;
            let mut pipe = child
                .stdout
                .take()
                .expect("piped stdout")
                .take((max_bytes as u64).saturating_add(1));
            let mut send = bytes.map(|bytes| {
                let mut input = child.stdin.take().expect("piped stdin");
                tokio::spawn(async move { input.write_all(&bytes).await })
            });
            let result = tokio::time::timeout(deadline, async {
                let mut output = Vec::new();
                pipe.read_to_end(&mut output)
                    .await
                    .map_err(CaptureError::Io)?;
                if output.len() > max_bytes {
                    return Err(CaptureError::OutputLimit);
                }
                if let Some(send) = &mut send {
                    send.await
                        .map_err(|e| CaptureError::Io(io::Error::other(e)))?
                        .map_err(CaptureError::Io)?;
                }
                let exit = child.wait().await.map_err(CaptureError::Io)?;
                if !exit.success() {
                    return Err(CaptureError::Exit(exit));
                }
                Ok(output)
            })
            .await
            .unwrap_or(Err(CaptureError::Timeout));
            if result.is_err() {
                if let Some(send) = send {
                    send.abort();
                }
                let _ = child.kill().await;
            }
            result
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shell() -> Command {
        Command::new("/bin/sh")
    }

    #[test]
    fn captures_bidirectional_io_with_bounds() {
        let runner = Runner::new().unwrap();
        let mut command = shell();
        command.args(["-c", "cat"]);
        let bytes = b"example\n".repeat(16_000);
        assert_eq!(
            runner
                .capture(
                    command,
                    Input::Bytes(&bytes),
                    bytes.len(),
                    Duration::from_secs(2)
                )
                .unwrap(),
            bytes
        );
        let mut command = shell();
        command.args(["-c", "printf 1234"]);
        assert!(matches!(
            runner.capture(command, Input::Bytes(b""), 3, Duration::from_secs(2)),
            Err(CaptureError::OutputLimit)
        ));
    }

    #[test]
    fn reports_timeout_and_nonzero_exit_separately() {
        let runner = Runner::new().unwrap();
        let mut command = shell();
        command.args(["-c", "exec sleep 5"]);
        assert!(matches!(
            runner.capture(command, Input::Bytes(b""), 10, Duration::from_millis(20)),
            Err(CaptureError::Timeout)
        ));
        let mut command = shell();
        command.args(["-c", "exit 7"]);
        assert!(
            matches!(runner.capture(command, Input::Bytes(b""), 10, Duration::from_secs(2)), Err(CaptureError::Exit(status)) if status.code() == Some(7))
        );
    }
}
