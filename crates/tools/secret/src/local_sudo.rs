//! One local, read-only diagnostic. No shell or caller-supplied argv.
use crate::deadline::DeadlineFile;
use serde_json::{Value, json};
use std::{
    fs::File,
    hint::black_box,
    io::{self, Read, Write},
    os::fd::{AsFd, AsRawFd, BorrowedFd, OwnedFd},
    process::{Child, Command, ExitStatus, Stdio},
    thread,
    time::{Duration, Instant},
};

const RUN_LIMIT: Duration = Duration::from_secs(12);
const REAP_LIMIT: Duration = Duration::from_millis(750);
const CHECK_INTERVAL: Duration = Duration::from_millis(20);
const PROMPT: &str = "Harmony-local-sudo-authentication:";

struct Preview {
    bytes: Vec<u8>,
    truncated: bool,
}

enum Diagnostic {
    Output(Preview),
    Unavailable,
    CleanupUnconfirmed,
}

pub fn process_list() -> io::Result<()> {
    crate::protect_credentials()?;
    let stdin = io::stdin();
    let control = stdin.as_fd();
    let ends = Instant::now() + RUN_LIMIT;
    let input = DeadlineFile::new(File::from(control.try_clone_to_owned()?), ends)?;
    {
        let mut output = io::stdout().lock();
        output.write_all(b"secret-sudo-ready\n")?;
        output.flush()?;
    }
    let result = submit(input, |password| {
        if cancelled(control) || Instant::now() >= ends {
            return Diagnostic::Unavailable;
        }
        run_ps(password, control, ends)
    });
    writeln!(io::stdout().lock(), "{result}")
}

fn submit(mut input: impl Read, run: impl FnOnce(&[u8]) -> Diagnostic) -> Value {
    let mut bytes = [0; 512];
    let result = (|| {
        let mut length = [0; 2];
        input.read_exact(&mut length).ok()?;
        let length = usize::from(u16::from_be_bytes(length));
        if !(1..=bytes.len()).contains(&length) {
            return None;
        }
        let password = &mut bytes[..length];
        input.read_exact(password).ok()?;
        if std::str::from_utf8(password).map_or(true, |text| text.chars().any(char::is_control)) {
            return None;
        }
        let Preview {
            bytes: out,
            truncated,
        } = match run(password) {
            Diagnostic::Output(out) => out,
            Diagnostic::Unavailable => return None,
            Diagnostic::CleanupUnconfirmed => return Some(json!({"status":"cleanup-unconfirmed"})),
        };
        if out.windows(password.len()).any(|part| part == password) {
            return None;
        }
        let safe: String = String::from_utf8_lossy(&out)
            .chars()
            .filter(|ch| *ch == '\n' || !ch.is_control())
            .collect();
        let mut lines = safe.lines();
        let shown = lines.by_ref().take(40).collect::<Vec<_>>().join("\n");
        Some(
            json!({"status":"local-processes","output":shown,"truncated":truncated || lines.next().is_some()}),
        )
    })();
    bytes.fill(0);
    black_box(&mut bytes);
    result.unwrap_or_else(|| json!({"status":"unavailable"}))
}

fn run_ps(password: &[u8], control: BorrowedFd<'_>, ends: Instant) -> Diagnostic {
    let Ok(mut child) = Command::new("/usr/bin/sudo")
        .args([
            "-k",
            "-S",
            "-p",
            PROMPT,
            "--",
            "/usr/bin/ps",
            "-eo",
            "pid,ppid,euser,stat,comm",
            "--sort=pid",
        ])
        .env_clear()
        .env("LC_ALL", "C")
        .current_dir("/")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    else {
        return Diagnostic::Unavailable;
    };
    let pipes = (|| {
        let stdout = child.stdout.take()?;
        let stderr = child.stderr.take()?;
        let stdin = child.stdin.take()?;
        Some((
            DeadlineFile::new(File::from(OwnedFd::from(stdout)), ends).ok()?,
            DeadlineFile::new(File::from(OwnedFd::from(stderr)), ends).ok()?,
            DeadlineFile::new(File::from(OwnedFd::from(stdin)), ends).ok()?,
        ))
    })();
    let Some((stdout, mut stderr, mut stdin)) = pipes else {
        return on_abort(&mut child);
    };
    thread::scope(|scope| {
        let output = scope.spawn(move || bounded_preview(stdout));
        let authentication = scope.spawn(move || {
            let sent = match expects_password(&mut stderr) {
                Some(true) if !cancelled(control) => stdin
                    .write_all(password)
                    .and_then(|()| stdin.write_all(b"\n"))
                    .is_ok(),
                Some(false) => true,
                _ => false,
            };
            drop(stdin);
            sent && io::copy(&mut stderr, &mut io::sink()).is_ok()
        });
        let status = match wait_for_exit(&mut child, ends, || cancelled(control)) {
            Some(exit) => exit,
            None => return on_abort(&mut child),
        };
        if !status.success() || !authentication.join().unwrap_or(false) || cancelled(control) {
            return Diagnostic::Unavailable;
        }
        match output.join().ok().flatten() {
            Some(bytes) => Diagnostic::Output(bytes),
            None => Diagnostic::Unavailable,
        }
    })
}

fn cancelled(control: BorrowedFd<'_>) -> bool {
    let mut entry = libc::pollfd {
        fd: control.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    // SAFETY: entry is one initialized pollfd; timeout 0 never blocks.
    let ready = unsafe { libc::poll(&mut entry, 1, 0) };
    ready != 0 && !(ready < 0 && io::Error::last_os_error().kind() == io::ErrorKind::Interrupted)
}

fn wait_for_exit(
    child: &mut Child,
    ends: Instant,
    cancel: impl Fn() -> bool,
) -> Option<ExitStatus> {
    loop {
        if cancel() || Instant::now() >= ends {
            return None;
        }
        match child.try_wait() {
            Ok(Some(exit)) => return Some(exit),
            Ok(None) => thread::sleep(CHECK_INTERVAL),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return None,
        }
    }
}

fn on_abort(child: &mut Child) -> Diagnostic {
    let _ = child.kill();
    if wait_for_exit(child, Instant::now() + REAP_LIMIT, || false).is_some() {
        Diagnostic::Unavailable
    } else {
        Diagnostic::CleanupUnconfirmed
    }
}

fn bounded_preview(mut input: impl Read) -> Option<Preview> {
    const LIMIT: usize = 8192;
    let mut preview = Vec::new();
    let mut truncated = false;
    let mut block = [0; 2048];
    loop {
        let count = input.read(&mut block).ok()?;
        if count == 0 {
            return Some(Preview {
                bytes: preview,
                truncated,
            });
        }
        let keep = count.min(LIMIT.saturating_sub(preview.len()));
        truncated |= keep != count;
        preview.extend_from_slice(&block[..keep]);
    }
}

fn expects_password(mut stderr: impl Read) -> Option<bool> {
    let mut note = Vec::new();
    let mut byte = [0; 1];
    while note.len() < 4096 {
        if stderr.read(&mut byte).ok()? == 0 {
            return Some(false);
        }
        note.push(byte[0]);
        if note.ends_with(PROMPT.as_bytes()) {
            return Some(true);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(raw: &[u8]) -> Vec<u8> {
        let mut framed = u16::try_from(raw.len()).unwrap().to_be_bytes().to_vec();
        framed.extend_from_slice(raw);
        framed
    }

    #[test]
    fn timeout_and_cancellation_reap_a_local_test_child() {
        for cancelled in [false, true] {
            let mut child = Command::new("/usr/bin/sleep").arg("60").spawn().unwrap();
            assert!(
                wait_for_exit(
                    &mut child,
                    Instant::now() + Duration::from_millis(30),
                    || cancelled
                )
                .is_none()
            );
            assert!(matches!(on_abort(&mut child), Diagnostic::Unavailable));
            assert!(child.try_wait().unwrap().is_some());
        }
    }

    #[test]
    fn delivers_one_secret_to_a_fixed_consumer_and_does_not_echo_it() {
        let raw = b"synthetic-local-password";
        let result = submit(frame(raw).as_slice(), |value| {
            assert_eq!(value, raw);
            Diagnostic::Output(
                bounded_preview(b"PID PPID EUSER STAT COMMAND\n1 0 root Ss init\n".as_slice())
                    .unwrap(),
            )
        });
        assert_eq!(result["status"], "local-processes");
        assert!(!result.to_string().contains("synthetic-local-password"));
        assert_eq!(
            submit(frame(raw).as_slice(), |value| Diagnostic::Output(
                bounded_preview(value).unwrap()
            ))["status"],
            "unavailable"
        );
    }

    #[test]
    fn byte_limit_reports_truncation_independently_of_line_count() {
        for (count, truncated) in [(8192, false), (8193, true)] {
            let result = submit(frame(b"synthetic").as_slice(), |_| {
                Diagnostic::Output(bounded_preview(vec![b'x'; count].as_slice()).unwrap())
            });
            assert_eq!(result["truncated"], truncated);
            assert_eq!(result["output"].as_str().unwrap().len(), 8192);
        }
    }

    #[test]
    fn large_process_lists_produce_a_bounded_preview() {
        let rows = "10 1 root Ss process\n".repeat(3000);
        let result = submit(frame(b"synthetic").as_slice(), |_| {
            Diagnostic::Output(bounded_preview(rows.as_bytes()).unwrap())
        });
        assert_eq!(result["status"], "local-processes");
        assert_eq!(result["truncated"], true);
        assert_eq!(result["output"].as_str().unwrap().lines().count(), 40);
    }

    #[test]
    fn does_not_treat_unrelated_stderr_as_a_password_prompt() {
        assert_eq!(expects_password(b"warning".as_slice()), Some(false));
        assert_eq!(expects_password(PROMPT.as_bytes()), Some(true));
    }

    #[test]
    fn rejects_multiple_lines_before_invoking_the_consumer() {
        assert_eq!(
            submit(frame(b"synthetic\nanother").as_slice(), |_| panic!(
                "unexpected execution"
            ))["status"],
            "unavailable"
        );
    }
}
