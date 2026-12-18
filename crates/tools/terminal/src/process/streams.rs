//! Bounded command I/O, capture and UTF-8-safe paging.
use super::Process;
use std::{
    collections::VecDeque,
    io::{self, Write},
    os::unix::process::ExitStatusExt,
    process::ExitStatus,
};

const RETAIN: usize = 64 * 1024;
const PAGE: usize = 8 * 1024;
const MAX_CAPTURE: usize = 8 * 1024;

impl Process {
    pub(super) fn drain(&mut self, passes: usize) {
        let mut scratch = [0; 4096];
        for _ in 0..passes {
            let before = self.buffered.len() as u64 + self.dropped;
            for (index, stream) in self.outputs.iter_mut().enumerate() {
                let Some(reader) = stream.as_mut() else {
                    continue;
                };
                match reader.read(&mut scratch) {
                    Ok(0) => {
                        *stream = None;
                        if index == 0
                            && let Some(capture) = &mut self.capture
                        {
                            capture.complete = true;
                        }
                    }
                    Ok(n) => {
                        if index == 0
                            && let Some(capture) = &mut self.capture
                            && !capture.overflow
                        {
                            if capture.bytes.len() + n <= MAX_CAPTURE {
                                capture.bytes.extend_from_slice(&scratch[..n]);
                            } else {
                                capture.bytes.clear();
                                capture.overflow = true;
                            }
                        }
                        let excess = (self.buffered.len() + n).saturating_sub(RETAIN);
                        self.buffered.drain(..excess);
                        self.dropped += excess as u64;
                        self.buffered.extend(&scratch[..n]);
                    }
                    Err(error)
                        if matches!(
                            error.kind(),
                            io::ErrorKind::Interrupted | io::ErrorKind::WouldBlock
                        ) => {}
                    Err(_) => *stream = None,
                }
            }
            if self.buffered.len() as u64 + self.dropped == before {
                break;
            }
        }
    }

    pub(crate) fn input_total(&self) -> u64 {
        self.written_input
    }

    pub(crate) fn enqueue(&mut self, bytes: Vec<u8>) -> (usize, &'static str) {
        if self.inputs.is_none() || self.eof_pending {
            return (0, "closed");
        }
        if !self.pending_input.is_empty() {
            return (0, "would_block");
        }
        // Accept the whole UTF-8 request or none of it. The worker retains a
        // byte-exact suffix after partial kernel writes, even mid-codepoint.
        let accepted = bytes.len();
        self.pending_input.extend(bytes);
        (accepted, "queued")
    }

    pub(crate) fn request_eof(&mut self) -> &'static str {
        self.eof_pending = true;
        if self.pending_input.is_empty() {
            self.inputs.take();
            "closed"
        } else {
            "eof_queued"
        }
    }

    pub(super) fn flush_input(&mut self) {
        if let Some(input) = &mut self.inputs
            && !self.pending_input.is_empty()
        {
            match flush_once(&mut self.pending_input, input) {
                Ok(n) => self.written_input += n as u64,
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                    ) => {}
                Err(_) => self.drop_input(),
            }
        }
        if self.eof_pending && self.pending_input.is_empty() {
            self.inputs.take();
        }
    }

    pub(super) fn drop_input(&mut self) {
        self.inputs.take();
        self.discarded_input += self.pending_input.len() as u64;
        self.pending_input.clear();
    }

    pub(crate) fn take_stdout(&mut self, session_id: &str) -> serde_json::Value {
        let unavailable =
            |reason: &str| serde_json::json!({"session_id": session_id, "status": reason});
        if self.finished.is_none() {
            return unavailable("pending");
        }
        let Some(capture) = self.capture.take() else {
            return unavailable("unavailable");
        };
        if self.reason != Some("exited") || !self.exit.as_ref().is_some_and(ExitStatus::success) {
            return unavailable("unsuccessful");
        }
        if capture.overflow {
            return unavailable("oversized");
        }
        if !capture.complete {
            return unavailable("incomplete");
        }
        match String::from_utf8(capture.bytes) {
            Ok(text) if !text.contains('\0') => {
                serde_json::json!({"session_id": session_id, "status": "ready", "text": text})
            }
            _ => unavailable("invalid_text"),
        }
    }

    pub(crate) fn snapshot(
        &mut self,
        session_id: &str,
        accepted: usize,
        before: u64,
        input_status: &str,
    ) -> serde_json::Value {
        let count = self.buffered.len().min(PAGE);
        let mut output: Vec<_> = self.buffered.drain(..count).collect();
        // Keep a split UTF-8 suffix even if an earlier byte was invalid.
        // Binary output is otherwise decoded with loss.
        if self.finished.is_none() || !self.buffered.is_empty() {
            let tail = output.len().saturating_sub(3);
            if let Some(start) = (tail..output.len())
                .rev()
                .find(|&index| output[index] & 0xc0 != 0x80)
                && let Err(error) = std::str::from_utf8(&output[start..])
                && error.error_len().is_none()
            {
                for byte in output.drain(start..).rev() {
                    self.buffered.push_front(byte);
                }
            }
        }
        let written = if accepted == 0 {
            0
        } else {
            (self.written_input - before).min(accepted as u64)
        };
        let status = if accepted > 0 && written == accepted as u64 {
            "sent"
        } else if (accepted > 0 || input_status == "eof_queued") && self.inputs.is_none() {
            "closed"
        } else {
            input_status
        };
        serde_json::json!({
            "session_id": session_id,
            "state": self.state(),
            "exit_code": self.exit.as_ref().and_then(ExitStatus::code),
            "signal": self.exit.as_ref().and_then(ExitStatusExt::signal),
            "output": String::from_utf8_lossy(&output),
            "more_output": has_output(&mut self.buffered, self.finished.is_some()),
            "dropped_bytes": std::mem::take(&mut self.dropped),
            "bytes_written": written,
            "input_status": status,
            "bytes_accepted": accepted,
            "pending_input_bytes": self.pending_input.len(),
            "discarded_input_bytes": self.discarded_input,
        })
    }
}

// A trailing fragment of a Unicode scalar needs another read, not another
// page. At EOF it becomes deliverable with the usual lossy decoding.
fn has_output(bytes: &mut VecDeque<u8>, finished: bool) -> bool {
    if bytes.is_empty() {
        return false;
    }
    if finished || bytes.len() > 3 {
        return true;
    }
    !matches!(std::str::from_utf8(bytes.make_contiguous()), Err(error)
        if error.valid_up_to() == 0 && error.error_len().is_none())
}

fn flush_once(queue: &mut VecDeque<u8>, writer: &mut impl Write) -> io::Result<usize> {
    let accepted = writer.write(queue.as_slices().0)?;
    queue.drain(..accepted);
    Ok(accepted)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incomplete_output_needs_a_later_read_or_eof_not_an_immediate_poll() {
        let mut bytes = VecDeque::new();
        assert!(!has_output(&mut bytes, true));
        for &byte in &"🦀".as_bytes()[..3] {
            bytes.push_back(byte);
            assert!(!has_output(&mut bytes, false));
            assert!(has_output(&mut bytes, true));
        }
        bytes.push_back("🦀".as_bytes()[3]);
        assert!(has_output(&mut bytes, false));
        assert!(has_output(&mut VecDeque::from([0xff]), false));
        assert!(has_output(&mut VecDeque::from([b'x', 0xf0]), false));
    }

    struct ShortWriter(Vec<u8>);
    impl Write for ShortWriter {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            let n = bytes.len().min(1);
            self.0.extend(&bytes[..n]);
            Ok(n)
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn retains_the_byte_suffix_of_utf8_after_a_short_write() {
        let data = "🦀 café\n".as_bytes();
        let mut queue = VecDeque::from(data.to_vec());
        let mut writer = ShortWriter(Vec::new());
        assert_eq!(flush_once(&mut queue, &mut writer).unwrap(), 1);
        assert_eq!(writer.0, data[..1]);
        while !queue.is_empty() {
            flush_once(&mut queue, &mut writer).unwrap();
        }
        assert_eq!(writer.0, data);
    }
}
