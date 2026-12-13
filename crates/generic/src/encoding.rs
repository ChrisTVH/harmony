/// Encode bytes as lowercase hexadecimal.
pub fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len().saturating_mul(2));
    for &byte in bytes {
        out.push(char::from(HEX[(byte >> 4) as usize]));
        out.push(char::from(HEX[(byte & 0xf) as usize]));
    }
    out
}

#[cfg(test)]
mod tests {
    #[test]
    fn lowercase_hex_keeps_leading_zeroes() {
        assert_eq!(super::hex_lower(&[0, 15, 16, 0xa5, 0xff]), "000f10a5ff");
    }
}
