//! Authority bound to trusted local launcher inputs.
mod config;
mod decision;
mod delegation;
mod review;
mod workspace;

use super::{Policy, Rule};
use config::valid_profile;

pub struct LocalPolicy {
    policy: Policy,
    actor: Vec<Rule>,
    session: Vec<Rule>,
    saved: Vec<Rule>,
    profile: Option<String>,
    secondary_baseline: Option<String>,
    workspace_prefix: String,
    profiles: std::collections::BTreeMap<String, Vec<Rule>>,
}

impl LocalPolicy {
    /// Delegation is not a continuation of the primary's interactive approvals.
    pub fn without_saved(mut self) -> Self {
        self.saved.clear();
        self
    }

    pub fn profile_name(&self) -> Option<&str> {
        self.profile.as_deref()
    }

    pub fn is_named(&self) -> bool {
        self.profile.is_some()
    }

    pub fn has_named_profile(&self, name: &str) -> bool {
        self.is_named() && valid_profile(name) && self.profiles.contains_key(name)
    }
}

fn blocked() -> crate::Error {
    crate::Error::new(
        "permission_denied",
        "Operation blocked by the local permission policy.",
    )
}
