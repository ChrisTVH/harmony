//! Bounded capture for short-lived, noninteractive programs.

use std::{
    fs::File,
    io,
    process::{ExitStatus, Stdio},
    task::Poll,
    time::{Duration, Instant},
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
        command: Command,
        input: Input<'_>,
        max_bytes: usize,
        timeout: Duration,
    ) -> Result<Vec<u8>, CaptureError> {
        let deadline = Instant::now()
            .checked_add(timeout)
            .ok_or(CaptureError::Timeout)?;
        self.capture_until(command, input, max_bytes, deadline)
    }

    /// An absolute budget covers setup, spawn and I/O. Synchronous spawn cannot
    /// be preempted; killing and reaping a late child may outlast the budget.
    pub fn capture_until(
        &self,
        mut command: Command,
        input: Input<'_>,
        max_bytes: usize,
        deadline: Instant,
    ) -> Result<Vec<u8>, CaptureError> {
        self.0.block_on(async {
            let bytes = match input {
                Input::Bytes(bytes) => {
                    command.stdin(Stdio::piped());
                    Some(bytes)
                }
                Input::File(file) => {
                    command.stdin(Stdio::from(file));
                    None
                }
            };
            command
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            if Instant::now() >= deadline {
                return Err(CaptureError::Timeout);
            }
            let mut child = command.spawn().map_err(CaptureError::Spawn)?;
            if Instant::now() >= deadline {
                let _ = child.kill().await;
                return Err(CaptureError::Timeout);
            }
            let mut pipe = child
                .stdout
                .take()
                .expect("piped stdout")
                .take((max_bytes as u64).saturating_add(1));
            let stdin = child.stdin.take();
            let result = tokio::time::timeout_at(deadline.into(), async {
                // Poll both pipes on the same task: the input stays borrowed
                // and cancellation drops the writer rather than detaching it.
                let mut send = std::pin::pin!(async move {
                    if let Some(bytes) = bytes {
                        stdin
                            .expect("piped stdin")
                            .write_all(bytes)
                            .await
                            .map_err(CaptureError::Io)?;
                    }
                    Ok::<(), CaptureError>(())
                });
                let mut receive = std::pin::pin!(async {
                    let mut output = Vec::new();
                    pipe.read_to_end(&mut output)
                        .await
                        .map_err(CaptureError::Io)?;
                    if output.len() > max_bytes {
                        return Err(CaptureError::OutputLimit);
                    }
                    Ok(output)
                });
                let mut sent = false;
                let output = std::future::poll_fn(|cx| {
                    if !sent && let Poll::Ready(result) = send.as_mut().poll(cx) {
                        result?;
                        sent = true;
                    }
                    receive.as_mut().poll(cx)
                })
                .await?;
                if !sent {
                    send.await?;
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
    fn expired_budget_is_checked_before_spawn() {
        let runner = Runner::new().unwrap();
        let command = Command::new("/nonexistent/harmony-test-no-such-command");
        assert!(matches!(
            runner.capture(command, Input::Bytes(b""), 10, Duration::ZERO),
            Err(CaptureError::Timeout)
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
