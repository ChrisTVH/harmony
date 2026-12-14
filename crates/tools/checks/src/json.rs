use serde::{Deserialize, Serialize, de::IgnoredAny};

const MAX_BYTES: usize = 4096;
const MAX_DEPTH: usize = 32;

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Limit {
    ByteLimit,
    DepthLimit,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub(super) enum Outcome {
    Valid,
    Invalid,
    Unavailable { reason: Limit },
}

fn within_depth(input: &[u8]) -> bool {
    let mut depth = 0_usize;
    let mut in_string = false;
    let mut escaped = false;
    for &byte in input {
        if in_string {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                in_string = false;
            }
            continue;
        }
        match byte {
            b'"' => in_string = true,
            b'[' | b'{' => {
                depth += 1;
                if depth > MAX_DEPTH {
                    return false;
                }
            }
            b']' | b'}' => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    true
}

pub(super) fn check(bytes: &[u8]) -> Outcome {
    // Bound work before grammar validation; a resource rejection is not a syntax verdict.
    if bytes.len() > MAX_BYTES {
        return Outcome::Unavailable {
            reason: Limit::ByteLimit,
        };
    }
    if bytes.starts_with(b"\xef\xbb\xbf") || std::str::from_utf8(bytes).is_err() {
        return Outcome::Invalid;
    }
    if !within_depth(bytes) {
        return Outcome::Unavailable {
            reason: Limit::DepthLimit,
        };
    }
    // IgnoredAny checks number grammar without converting to floating point.
    let mut parser = serde_json::Deserializer::from_slice(bytes);
    if IgnoredAny::deserialize(&mut parser).is_ok() && parser.end().is_ok() {
        Outcome::Valid
    } else {
        Outcome::Invalid
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_one_value_without_interpreting_numbers_or_keys() {
        for input in [
            " null \r\n",
            "true",
            "[]",
            "1e400",
            r#"{"x":1,"x":2}"#,
            r#""an escaped \" quote""#,
        ] {
            assert_eq!(check(input.as_bytes()), Outcome::Valid, "{input}");
        }
        for invalid in [
            b"".as_slice(),
            b" \n",
            b"{} []",
            b"false trailing",
            b"01",
            b"1e+",
            b"[1,]",
            b"\xef\xbb\xbf{}",
            b"\"\xff\"",
            br#""bad \q""#,
        ] {
            assert_eq!(check(invalid), Outcome::Invalid, "{invalid:?}");
        }
    }

    #[test]
    fn checks_byte_and_depth_boundaries_without_counting_inside_strings() {
        let exact = format!("\"{}\"", "é".repeat((MAX_BYTES - 2) / 2));
        assert_eq!(exact.len(), MAX_BYTES);
        assert_eq!(check(exact.as_bytes()), Outcome::Valid);
        assert_eq!(
            check(format!("{exact} ").as_bytes()),
            Outcome::Unavailable {
                reason: Limit::ByteLimit
            }
        );
        for (open, close) in [("[", "]"), ("{\"x\":", "}")] {
            let exact = format!("{}0{}", open.repeat(MAX_DEPTH), close.repeat(MAX_DEPTH));
            let too_deep = format!("{open}{exact}{close}");
            assert_eq!(check(exact.as_bytes()), Outcome::Valid);
            assert_eq!(
                check(too_deep.as_bytes()),
                Outcome::Unavailable {
                    reason: Limit::DepthLimit
                }
            );
        }
        assert_eq!(
            check("[".repeat(MAX_DEPTH + 1).as_bytes()),
            Outcome::Unavailable {
                reason: Limit::DepthLimit
            }
        );
        assert_eq!(
            check(format!("\"{}\"", r#"\"["#.repeat(50)).as_bytes()),
            Outcome::Valid
        );
    }
}
