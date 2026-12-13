//! Validate the URL and every DNS address before transport sees them.
use harmony_core::Error;
use reqwest::Url;
use std::net::{IpAddr, SocketAddr};

const MAX_URL: usize = 2048;
const MAX_ADDRESSES: usize = 16;

pub(super) fn parse(input: &str) -> Result<Url, Error> {
    let invalid = || {
        Error::new(
            "invalid_url",
            "Use an HTTPS URL with a public DNS name, port 443, and no credentials.",
        )
    };
    let rest = input.strip_prefix("https://").ok_or_else(invalid)?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if input.len() > MAX_URL
        || authority.is_empty()
        || authority.contains('@')
        || input
            .bytes()
            .any(|byte| !byte.is_ascii_graphic() || byte == b'\\')
    {
        return Err(invalid());
    }
    let mut url = Url::parse(input).map_err(|_| invalid())?;
    let host = url.domain().ok_or_else(invalid)?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.port_or_known_default() != Some(443)
        || !host.contains('.')
        || host.len() > 253
        || host.split('.').any(|label| {
            label.is_empty()
                || label.len() > 63
                || label.starts_with('-')
                || label.ends_with('-')
                || !label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
        || [".local", ".localhost", ".internal", ".home.arpa", ".onion"]
            .iter()
            .any(|suffix| host.ends_with(suffix))
        || host == "home.arpa"
    {
        return Err(invalid());
    }
    url.set_fragment(None);
    if url.as_str().len() > MAX_URL {
        return Err(invalid());
    }
    Ok(url)
}

fn public(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => !matches!(
            address.octets(),
            [0 | 10 | 127 | 224..=255, ..]
                | [100, 64..=127, ..]
                | [169, 254, ..]
                | [172, 16..=31, ..]
                | [192, 0, 0 | 2, _]
                | [192, 88, 99, _]
                | [192, 168, ..]
                | [198, 18 | 19, ..]
                | [198, 51, 100, _]
                | [203, 0, 113, _]
        ),
        IpAddr::V6(address) => {
            matches!(address.segments()[0], 0x2000..=0x3fff)
                && !matches!(
                    address.segments(),
                    [0x2001, 0..=0x1ff | 0x0db8, ..] | [0x2002, ..] | [0x3fff, ..]
                )
        }
    }
}

pub(super) fn addresses(
    records: impl IntoIterator<Item = SocketAddr>,
) -> Result<Vec<SocketAddr>, Error> {
    let mut checked = Vec::new();
    for address in records.into_iter().take(MAX_ADDRESSES + 1) {
        if !public(address.ip()) || address.port() != 443 {
            return Err(Error::new(
                "destination_denied",
                "The host does not resolve exclusively to public addresses.",
            ));
        }
        checked.push(address);
    }
    if checked.is_empty() || checked.len() > MAX_ADDRESSES {
        return Err(Error::new(
            "dns_failed",
            "The host did not return a bounded, usable address set.",
        ));
    }
    checked.dedup();
    Ok(checked)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonicalizes_public_https_without_a_fragment() {
        assert_eq!(
            parse("https://EXAMPLE.org:443/guide?q=one#section")
                .unwrap_or_else(|e| panic!("{}", e.code))
                .as_str(),
            "https://example.org/guide?q=one"
        );
    }

    #[test]
    fn accepts_a_public_answer_and_rejects_a_nonpublic_answer_set() {
        let public: SocketAddr = "1.1.1.1:443".parse().unwrap();
        let private: SocketAddr = "10.0.0.1:443".parse().unwrap();
        assert_eq!(addresses([public]).ok().unwrap(), [public]);
        assert_eq!(
            addresses([public, private]).err().unwrap().code,
            "destination_denied"
        );
        assert!(addresses([public; MAX_ADDRESSES + 1]).is_err());
        assert!(addresses([]).is_err());
    }
}
