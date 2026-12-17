//! The initial offline consumer accepts only a public test value.
use std::hint::black_box;
use std::io::{self, Read, Write};

const SAMPLE: &[u8] = b"harmony-fixture-v1";

/// One EOF-delimited delivery, one fixed receipt; no model JSONL or echo.
pub fn probe(input: impl Read, mut output: impl Write) -> io::Result<()> {
    let mut bytes = [0; SAMPLE.len() + 1];
    let mut count = 0;
    let mut input = input;
    let result = (|| {
        while count < bytes.len() {
            match input.read(&mut bytes[count..]) {
                Ok(0) => break,
                Ok(n) => count += n,
                Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => return false,
            }
        }
        count == SAMPLE.len() && &bytes[..count] == SAMPLE
    })();
    bytes.fill(0);
    black_box(&mut bytes);
    output.write_all(if result { b"verified\n" } else { b"rejected\n" })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_exact_public_value_returns_a_receipt() {
        for (input, expected) in [
            (SAMPLE, "verified\n"),
            (b"".as_slice(), "rejected\n"),
            (b"harmony-fixture-v1\n".as_slice(), "rejected\n"),
            (
                b"harmony-fixture-v1harmony-fixture-v1".as_slice(),
                "rejected\n",
            ),
            (b"not-a-real-secret".as_slice(), "rejected\n"),
        ] {
            let mut output = Vec::new();
            probe(input, &mut output).unwrap();
            assert_eq!(output, expected.as_bytes());
        }
    }

    #[test]
    fn partial_read_error_does_not_return_the_value() {
        let input = SAMPLE.chain(Failed);
        let mut output = Vec::new();
        probe(input, &mut output).unwrap();
        assert_eq!(output, b"rejected\n");
    }

    struct Failed;
    impl Read for Failed {
        fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
            Err(io::Error::other("fixture"))
        }
    }
}

#[cfg(target_os = "linux")]
pub mod ssh;

#[cfg(target_os = "linux")]
pub mod api;

#[cfg(target_os = "linux")]
pub mod local_sudo;

#[cfg(target_os = "linux")]
mod deadline;

/// These native brokers run in dedicated processes, never in the tool server.
#[cfg(target_os = "linux")]
fn protect_credentials() -> io::Result<()> {
    let zero: libc::c_ulong = 0;
    // SAFETY: PR_SET_DUMPABLE accepts this scalar and no pointers.
    if unsafe { libc::prctl(libc::PR_SET_DUMPABLE, zero, zero, zero, zero) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}
