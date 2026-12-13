use std::io::{self, Read};

pub struct BoundedRead {
    pub bytes: Vec<u8>,
    pub exceeded: bool,
}

/// Read at most the limit plus one sentinel byte. The returned payload never
/// includes the sentinel; callers choose how to handle an incomplete read.
pub fn read_bounded(reader: impl Read, limit: usize) -> io::Result<BoundedRead> {
    let mut bytes = Vec::new();
    reader
        .take((limit as u64).saturating_add(1))
        .read_to_end(&mut bytes)?;
    let exceeded = bytes.len() > limit;
    bytes.truncate(limit);
    Ok(BoundedRead { bytes, exceeded })
}

#[cfg(test)]
mod tests {
    #[test]
    fn distinguishes_exact_limit_and_overflow_without_reading_the_tail() {
        let mut exact = &b"123"[..];
        let page = super::read_bounded(&mut exact, 3).unwrap();
        assert_eq!(page.bytes, b"123");
        assert!(!page.exceeded);

        let mut long = &b"12345"[..];
        let page = super::read_bounded(&mut long, 3).unwrap();
        assert_eq!(page.bytes, b"123");
        assert!(page.exceeded);
        assert_eq!(long, b"5");
    }
}
