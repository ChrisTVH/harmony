//! Bounded copies without buffering the full input.

use std::io::{self, Read, Write};

pub struct BoundedCopy {
    pub written: u64,
    pub exceeded: bool,
}

/// Copy up to the limit, then read at most one extra source byte to distinguish
/// an exact fit from overflow. The extra byte is never written.
pub fn copy_bounded(
    mut source: impl Read,
    mut destination: impl Write,
    limit: u64,
) -> io::Result<BoundedCopy> {
    let written = io::copy(&mut (&mut source).take(limit), &mut destination)?;
    let exceeded = written == limit && io::copy(&mut source.take(1), &mut io::sink())? != 0;
    Ok(BoundedCopy { written, exceeded })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_bounded_payload_is_written() {
        for (input, cap, expected, overflow, tail) in [
            (&b"1234"[..], 3, &b"123"[..], true, &b""[..]),
            (&b"12345"[..], 3, &b"123"[..], true, &b"5"[..]),
            (&b"123"[..], 3, &b"123"[..], false, &b""[..]),
            (&b"12"[..], 3, &b"12"[..], false, &b""[..]),
            (&b"12"[..], 0, &b""[..], true, &b"2"[..]),
        ] {
            let mut source = input;
            let mut destination = Vec::new();
            let result = copy_bounded(&mut source, &mut destination, cap).unwrap();
            assert_eq!(destination, expected);
            assert_eq!(result.written, expected.len() as u64);
            assert_eq!(result.exceeded, overflow);
            assert_eq!(source, tail);
        }
    }
}
