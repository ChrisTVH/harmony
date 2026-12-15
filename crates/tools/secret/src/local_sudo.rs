//! One local, read-only diagnostic. No shell or caller-supplied argv.
use serde_json::{Value, json};
use std::{
    hint::black_box,
    io::{self, Read, Write},
    process::{Command, Stdio},
};

pub fn process_list(mut input: impl Read, mut output: impl Write) -> io::Result<()> {
    let result = submit(&mut input, run_ps);
    writeln!(output, "{result}")
}

fn submit(input: impl Read, run: impl FnOnce(&[u8]) -> Option<Vec<u8>>) -> Value {
    let mut bytes = [0; 513];
    let result = (|| {
        let mut reader = input.take(bytes.len() as u64);
        let mut length = 0;
        while length < bytes.len() {
            let count = reader.read(&mut bytes[length..]).ok()?;
            if count == 0 {
                break;
            }
            length += count;
        }
        if !(1..=512).contains(&length) {
            return None;
        }
        let password = &bytes[..length];
        if std::str::from_utf8(password).map_or(true, |text| text.chars().any(char::is_control)) {
            return None;
        }
        let out = run(password)?;
        if out.windows(password.len()).any(|part| part == password) {
            return None;
        }
        let safe: String = String::from_utf8_lossy(&out)
            .chars()
            .filter(|ch| *ch == '\n' || !ch.is_control())
            .collect();
        let mut lines = safe.lines();
        let shown = lines.by_ref().take(40).collect::<Vec<_>>().join("\n");
        Some(json!({"status":"local-processes","output":shown,"truncated":lines.next().is_some()}))
    })();
    bytes.fill(0);
    black_box(&mut bytes);
    result.unwrap_or_else(|| json!({"status":"unavailable"}))
}

const PROMPT: &str = "Harmony-local-sudo-authentication:";

fn run_ps(password: &[u8]) -> Option<Vec<u8>> {
    let mut child = Command::new("/usr/bin/sudo")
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
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || bounded_preview(&mut stdout));
    let result = (|| {
        let mut stderr = child.stderr.take()?;
        let mut input = child.stdin.take()?;
        if expects_password(&mut stderr)? {
            input.write_all(password).ok()?;
            input.write_all(b"\n").ok()?;
        }
        drop(input);
        if !child.wait().ok()?.success() {
            return None;
        }
        reader.join().ok().flatten()
    })();
    if result.is_none() {
        let _ = child.kill();
        let _ = child.wait();
    }
    result
}

fn bounded_preview(mut input: impl Read) -> Option<Vec<u8>> {
    const LIMIT: usize = 8192;
    let mut preview = Vec::new();
    let mut block = [0; 2048];
    loop {
        let count = input.read(&mut block).ok()?;
        if count == 0 {
            return Some(preview);
        }
        let keep = count.min(LIMIT.saturating_sub(preview.len()));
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

    #[test]
    fn delivers_one_secret_to_a_fixed_consumer_and_does_not_echo_it() {
        let raw = b"synthetic-local-password";
        let result = submit(raw.as_slice(), |value| {
            assert_eq!(value, raw);
            Some(b"PID PPID EUSER STAT COMMAND\n1 0 root Ss init\n".to_vec())
        });
        assert_eq!(result["status"], "local-processes");
        assert!(!result.to_string().contains("synthetic-local-password"));
        assert_eq!(
            submit(raw.as_slice(), |value| Some(value.to_vec()))["status"],
            "unavailable"
        );
    }

    #[test]
    fn large_process_lists_produce_a_bounded_preview() {
        let rows = "10 1 root Ss process\n".repeat(3000);
        let result = submit(b"synthetic".as_slice(), |_| {
            bounded_preview(rows.as_bytes())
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
            submit(b"synthetic\nanother".as_slice(), |_| panic!(
                "unexpected execution"
            ))["status"],
            "unavailable"
        );
    }
}
