//! Child process supervision and externally visible status.
mod launch;
mod streams;

use std::{
    collections::VecDeque,
    fs::File,
    io::{self, Read, Write},
    os::unix::process::ExitStatusExt,
    process::{Child, ExitStatus},
    time::Instant,
};

#[derive(Default)]
struct CapturedStdout {
    bytes: Vec<u8>,
    complete: bool,
    overflow: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Shell {
    #[default]
    Sh,
    Bash,
}

impl Shell {
    pub(super) fn executable(self) -> &'static str {
        match self {
            Self::Sh => "/bin/sh",
            Self::Bash => "/bin/bash",
        }
    }
}

enum Input {
    Pipe(std::process::ChildStdin),
    Pty(File),
}

impl Write for Input {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        match self {
            Self::Pipe(pipe) => pipe.write(data),
            Self::Pty(pty) => pty.write(data),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub(super) enum SpawnFailure {
    BeforeStart,
    AfterStart,
}

impl From<io::Error> for SpawnFailure {
    fn from(_: io::Error) -> Self {
        Self::BeforeStart
    }
}

pub(super) struct Process {
    child: Child,
    pub(super) network: Option<crate::network::Broker>,
    inputs: Option<Input>,
    pending_input: VecDeque<u8>,
    written_input: u64,
    discarded_input: u64,
    eof_pending: bool,
    outputs: [Option<Box<dyn Read + Send>>; 2],
    buffered: VecDeque<u8>,
    dropped: u64,
    capture: Option<CapturedStdout>,
    pub(super) exit: Option<ExitStatus>,
    pub(super) reason: Option<&'static str>,
    pub(super) deadline: Instant,
    pub(super) finished: Option<Instant>,
    pub(super) tty: bool,
}

impl Process {
    pub(super) fn tick(&mut self) {
        self.drain(8);
        if self.finished.is_some() {
            return;
        }
        if self.reason.is_some() {
            self.reap_if_exited();
        } else if leader_exited(&self.child) {
            self.finish("exited");
        } else if Instant::now() >= self.deadline {
            self.finish("timed_out");
        } else {
            self.flush_input();
        }
    }

    pub(super) fn finish(&mut self, reason: &'static str) {
        if self.reason.is_some() {
            return;
        }
        // The unreaped leader pins its PID until the process group is signalled.
        self.network.take();
        signal_group(&self.child);
        self.reason = Some(reason);
        self.drop_input();
        self.reap_if_exited();
    }

    fn reap_if_exited(&mut self) {
        // The group has already been signalled. Reap without blocking
        // other sessions, even during shutdown.
        self.exit = match self.child.try_wait() {
            Ok(Some(status)) => Some(status),
            Err(error) if error.raw_os_error() == Some(libc::ECHILD) => None,
            _ => return,
        };
        self.finished = Some(Instant::now());
        self.drain(128);
        if let Some(capture) = &mut self.capture
            && (self.reason != Some("exited")
                || !self.exit.as_ref().is_some_and(ExitStatus::success))
        {
            capture.bytes = Vec::new();
        }
        self.outputs = [None, None];
    }

    fn state(&self) -> &'static str {
        match (self.reason, self.finished) {
            (Some(reason), Some(_)) => reason,
            (Some(_), None) => "stopping",
            _ => "running",
        }
    }

    pub(super) fn status(&self, session_id: &str) -> serde_json::Value {
        serde_json::json!({
            "session_id": session_id,
            "state": self.state(),
            "exit_code": self.exit.as_ref().and_then(ExitStatus::code),
            "signal": self.exit.as_ref().and_then(ExitStatusExt::signal),
        })
    }

    pub(super) fn redacted_status(&self, session_id: &str) -> serde_json::Value {
        serde_json::json!({
            "session_id": session_id,
            "state": self.state(),
            "output_redacted": true,
        })
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        self.finish("cancelled");
    }
}

fn leader_exited(child: &Child) -> bool {
    // SAFETY: waitid initializes siginfo; WNOWAIT leaves the child unreaped.
    unsafe {
        let mut info: libc::siginfo_t = std::mem::zeroed();
        libc::waitid(
            libc::P_PID,
            child.id(),
            &mut info,
            libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
        ) == 0
            && info.si_pid() != 0
    }
}

fn signal_group(child: &Child) {
    // SAFETY: this child was made a process-group leader. The PID remains
    // reserved until wait(), including when the leader has already exited.
    unsafe {
        libc::kill(-(child.id() as i32), libc::SIGKILL);
    }
}
