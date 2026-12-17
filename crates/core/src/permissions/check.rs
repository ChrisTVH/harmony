//! Permission-query input contracts.
use serde::Deserialize;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Check {
    pub action: String,
    pub resources: Vec<String>,
    #[serde(default, deserialize_with = "present")]
    pub secondary: Option<SecondaryLimits>,
    #[serde(default, deserialize_with = "present")]
    pub primary_child: Option<SecondaryLimits>,
}

// Optional by omission only; null must not remove a security restriction.
fn present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SecondaryLimits {
    #[serde(default, deserialize_with = "present")]
    pub profile: Option<String>,
    #[serde(default)]
    pub deny: Vec<SecondaryDenial>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SecondaryDenial {
    pub action: String,
    pub resource: String,
}
