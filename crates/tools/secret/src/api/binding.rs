//! Validate one launcher-selected HTTP profile and construct its authentication.
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::{Method, Url, header};
use serde::Deserialize;
use serde_json::Value;
use std::hint::black_box;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Binding {
    pub(super) id: String,
    url: String,
    method: String,
    pub(super) auth: Auth,
    fields: Vec<Field>,
    #[serde(default)]
    pub(super) credential_lifetime: CredentialLifetime,
    pub(super) output: Projection,
}

#[derive(Deserialize)]
#[serde(untagged)]
pub(super) enum Auth {
    Header(HeaderAuth),
    Basic(BasicAuth),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct HeaderAuth {
    header: String,
    prefix: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct BasicAuth {
    #[serde(rename = "kind")]
    _kind: BasicKind,
    username: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
enum BasicKind {
    Basic,
}

#[derive(Default, Deserialize, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub(super) enum CredentialLifetime {
    #[default]
    Session,
    OneShot,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Field {
    name: String,
    kind: Kind,
    #[serde(default)]
    required: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Kind {
    String,
    Strings,
    Number,
    Boolean,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Projection {
    pub(super) name: String,
    pub(super) path: Vec<String>,
}

fn identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 48
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        && value.as_bytes()[0].is_ascii_alphabetic()
        && !matches!(value, "__proto__" | "constructor" | "prototype")
}

impl Binding {
    pub(super) fn prepare(&self, body: &Value) -> Option<(Url, Method, header::HeaderName)> {
        let url = Url::parse(&self.url).ok()?;
        let host = url.domain()?;
        if url.scheme() != "https"
            || self.url.len() > 512
            || !host.contains('.')
            || host.ends_with('.')
            || host.ends_with(".local")
            || host.ends_with(".localhost")
            || url.port_or_known_default() != Some(443)
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
            || !identifier(&self.id)
            || !identifier(&self.output.name)
            || !(1..=6).contains(&self.output.path.len())
            || self
                .output
                .path
                .iter()
                .any(|part| part != "*" && !identifier(part))
        {
            return None;
        }
        let method = match self.method.as_str() {
            "GET" => Method::GET,
            "POST" => Method::POST,
            "PUT" => Method::PUT,
            "PATCH" => Method::PATCH,
            "DELETE" => Method::DELETE,
            _ => return None,
        };
        let auth_name = self.auth.header()?;
        let body = body.as_object()?;
        if self.fields.len() > 16 || (method == Method::GET && !body.is_empty()) {
            return None;
        }
        let fields = &self.fields;
        if fields.iter().enumerate().any(|(i, field)| {
            !identifier(&field.name)
                || fields[..i]
                    .iter()
                    .any(|existing| existing.name == field.name)
                || (field.required && !body.contains_key(&field.name))
        }) || body.iter().any(|(name, value)| {
            !fields
                .iter()
                .any(|field| field.name == *name && field.kind.accepts(value))
        }) {
            return None;
        }
        Some((url, method, auth_name))
    }
}

impl Kind {
    fn accepts(&self, value: &Value) -> bool {
        match self {
            Self::String => value
                .as_str()
                .is_some_and(|s| !s.is_empty() && s.len() <= 512),
            Self::Strings => value.as_array().is_some_and(|values| {
                (1..=8).contains(&values.len()) && values.iter().all(|v| Self::String.accepts(v))
            }),
            Self::Number => value.is_number(),
            Self::Boolean => value.is_boolean(),
        }
    }
}

pub(super) struct Key(pub(super) Vec<u8>);

impl Drop for Key {
    fn drop(&mut self) {
        self.0.fill(0);
        black_box(&mut self.0);
    }
}

impl Auth {
    pub(super) fn header(&self) -> Option<header::HeaderName> {
        match self {
            Self::Header(auth) => {
                let name = header::HeaderName::from_bytes(auth.header.as_bytes()).ok()?;
                (matches!(
                    name.as_str(),
                    "authorization" | "x-api-key" | "api-key" | "x-auth-token"
                ) && auth.prefix.len() <= 48
                    && auth
                        .prefix
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b' ' | b'-' | b'_')))
                .then_some(name)
            }
            Self::Basic(auth) => ((!auth.username.is_empty() && auth.username.len() <= 64)
                && auth.username.bytes().all(|b| {
                    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'@' | b'+' | b'-')
                }))
            .then_some(header::AUTHORIZATION),
        }
    }

    pub(super) fn credential(&self, key: &[u8]) -> Key {
        match self {
            Self::Header(auth) => {
                let mut bytes = auth.prefix.as_bytes().to_vec();
                bytes.extend_from_slice(key);
                Key(bytes)
            }
            Self::Basic(auth) => {
                let mut pair = Key(auth.username.as_bytes().to_vec());
                pair.0.push(b':');
                pair.0.extend_from_slice(key);
                let mut header = Key(vec![0; 6 + pair.0.len().div_ceil(3) * 4]);
                header.0[..6].copy_from_slice(b"Basic ");
                STANDARD
                    .encode_slice(&pair.0, &mut header.0[6..])
                    .expect("space for base64 encoding");
                header
            }
        }
    }
}
