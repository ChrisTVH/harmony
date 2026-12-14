//! Pure checks over bytes supplied by the caller; no live workspace access.

mod json;

use harmony_core::{Capability, Error};
use serde::Deserialize;
use serde_json::Value;

pub const JSON_SYNTAX: Capability = Capability {
    operation: "checks.json_syntax",
    summary: "Validate one bounded JSON document without materializing its values.",
    permissions: &[],
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    text: String,
}

pub fn json_syntax(params: Option<Value>) -> Result<Value, Error> {
    let input: Input = serde_json::from_value(params.unwrap_or(Value::Null))
        .map_err(|_| Error::new("invalid_request", "Expected the JSON document as text."))?;
    serde_json::to_value(json::check(input.text.as_bytes()))
        .map_err(|_| Error::new("internal_error", "Could not encode the check result."))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    #[test]
    fn typed_results_do_not_echo_the_document_or_parser_errors() {
        let result = super::json_syntax(Some(json!({"text":"{\"private-fixture-marker\":"}))).ok();
        assert_eq!(result, Some(json!({"status":"invalid"})));
        assert_eq!(
            super::json_syntax(Some(json!({"text":"1".repeat(4097)}))).ok(),
            Some(json!({"status":"unavailable","reason":"byte_limit"}))
        );
        assert!(super::json_syntax(Some(json!({"text":"{}", "path":"elsewhere"}))).is_err());
    }
}
