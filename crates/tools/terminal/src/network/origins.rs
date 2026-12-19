//! Closed, canonical HTTP(S) registry endpoints. Never resolve during preview.
use reqwest::Url;
use std::{
    io,
    net::{IpAddr, SocketAddr},
};

pub(super) fn denied() -> io::Error {
    io::ErrorKind::PermissionDenied.into()
}
pub(crate) fn validate(origins: &[String]) -> io::Result<()> {
    if origins.len() > 8 || origins.windows(2).any(|pair| pair[0] >= pair[1]) {
        return Err(denied());
    }
    for s in origins {
        let url = Url::parse(s).map_err(|_| denied())?;
        let host = url.domain().ok_or_else(denied)?;
        if !matches!(url.scheme(), "http" | "https")
            || *s != format!("{}://{}", url.scheme(), host)
            || !host.contains('.')
            || host.len() > 253
            || host
                .rsplit('.')
                .next()
                .is_none_or(|label| !label.bytes().any(|b| b.is_ascii_lowercase()))
            || host.split('.').any(|label| {
                label.is_empty()
                    || label.len() > 63
                    || label.starts_with('-')
                    || label.ends_with('-')
                    || !label
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            })
            || [
                "local",
                "localhost",
                "internal",
                "home.arpa",
                "onion",
                "test",
                "invalid",
                "example",
                "localdomain",
            ]
            .iter()
            .any(|s| host == *s || host.strip_suffix(s).is_some_and(|p| p.ends_with('.')))
        {
            return Err(denied());
        }
    }
    Ok(())
}
pub(super) fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => !matches!(
            ip.octets(),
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
        IpAddr::V6(ip) => {
            matches!(ip.segments()[0], 0x2000..=0x3fff)
                && !matches!(
                    ip.segments(),
                    [0x2001, 0..=0x1ff | 0x0db8, ..] | [0x2002, ..] | [0x3fff, ..]
                )
        }
    }
}
pub(super) async fn addresses(host: &str, port: u16) -> io::Result<Vec<SocketAddr>> {
    let dns = format!("{host}.");
    let all: Vec<_> = tokio::net::lookup_host((dns.as_str(), port))
        .await?
        .take(17)
        .collect();
    if all.is_empty() || all.len() > 16 || all.iter().any(|a| !public(a.ip()) || a.port() != port) {
        return Err(denied());
    }
    Ok(all)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn registry_scopes_are_canonical_sorted_public_dns_names() {
        assert!(
            validate(&[
                "http://packages.example.org".into(),
                "https://registry.npmjs.org".into()
            ])
            .is_ok()
        );
        for scope in [
            "http://127.0.0.1",
            "https://registry.npmjs.org:443",
            "https://host.local",
            "https://example.org/a",
            "ssh://example.org",
            "https://user@example.org",
        ] {
            assert!(validate(&[scope.into()]).is_err(), "{scope}");
        }
        assert!(validate(&["https://example.org".into(), "https://example.org".into()]).is_err());
        for ip in [
            "127.0.0.1",
            "10.0.0.1",
            "169.254.0.1",
            "::1",
            "::ffff:127.0.0.1",
            "2001:db8::1",
        ] {
            assert!(!public(ip.parse().unwrap()), "{ip}");
        }
    }
}
