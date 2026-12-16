//! Common path policy for tools that expose workspace contents.

use std::path::Path;

/// Reserved private storage and known credential paths. This is not a content scanner.
pub fn sensitive_component(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    matches!(
        name.as_str(),
        ".ssh"
            | ".gnupg"
            | ".aws"
            | ".azure"
            | ".kube"
            | ".docker"
            | ".pi"
            | ".harmony"
            | ".netrc"
            | "_netrc"
            | ".npmrc"
            | ".pypirc"
            | ".git-credentials"
            | ".envrc"
            | "credentials.json"
            | "sftp-config.json"
            | "auth.json"
            | "secrets.yml"
            | "secrets.yaml"
            | "secrets.json"
            | "secrets.toml"
            | "websearch-keys.toml"
            | "id_rsa"
            | "id_ed25519"
            | "id_ecdsa"
            | "id_dsa"
    ) || name == ".env"
        || name.starts_with(".env.")
        || [".pem", ".key", ".p12", ".pfx", ".jks", ".kdbx"]
            .iter()
            .any(|suffix| name.ends_with(suffix))
}

pub fn sensitive_path(path: &Path) -> bool {
    path.components()
        .any(|part| part.as_os_str().to_str().is_some_and(sensitive_component))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reserved_names_are_case_insensitive_and_component_scoped() {
        for path in [
            "workspace/.HARMONY/knowledge.sqlite3",
            ".pi/harmony",
            "sample/.Env.local",
            "sftp-config.json",
            "WEbsearch-keys.TOML",
        ] {
            assert!(sensitive_path(Path::new(path)));
        }
        for path in [
            "workspace/harmony",
            ".harmony-notes",
            "docs/env.example",
            "sftp-config.example.json",
        ] {
            assert!(!sensitive_path(Path::new(path)));
        }
    }
}
