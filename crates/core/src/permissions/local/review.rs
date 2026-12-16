//! Managed review requirements and scoped approval metadata.
use super::super::{Effect, actions::matches_action, pattern::glob};
use super::{LocalPolicy, config::configured_root};

impl LocalPolicy {
    /// Report managed review requirements without changing the permission effect.
    pub fn requires_fresh_review(&self, action: &str, resources: &[impl AsRef<str>]) -> bool {
        self.policy.force_ask.iter().any(|rule| {
            matches_action(&rule.action, action)
                && resources
                    .iter()
                    .any(|resource| glob(&rule.resource, resource.as_ref()))
        })
    }

    pub fn protected_review(&self, action: &str, resources: &[impl AsRef<str>]) -> bool {
        self.requires_fresh_review(action, resources)
            || self.policy.no_save.iter().any(|rule| {
                matches_action(&rule.action, action)
                    && resources
                        .iter()
                        .any(|resource| glob(&rule.resource, resource.as_ref()))
            })
    }

    pub fn workspace_protected_review(&self, action: &str, path: &str) -> bool {
        let resource = self.project_path(path);
        self.protected_review(action, &[resource.as_ref()])
            || resource
                .match_indices('/')
                .any(|(offset, _)| self.protected_review(action, &[&resource[..offset]]))
    }

    /// A Pi host may remember an exact reviewed request, never a generic
    /// read/discover rule. This metadata does not authorize any operation.
    pub fn standing_scope(&self, action: &str, resource: &str) -> Option<serde_json::Value> {
        let profile = self.profile.as_deref()?;
        if !matches!(action, "read" | "discover" | "question")
            || self.effect(action, &[resource]) != Effect::Ask
            || self
                .policy
                .force_ask
                .iter()
                .chain(&self.policy.no_save)
                .any(|rule| glob(&rule.action, action) && glob(&rule.resource, resource))
        {
            return None;
        }

        let cwd = std::env::current_dir().ok()?;
        let project = configured_root().ok()?.unwrap_or_else(|| cwd.clone());
        if !cwd.starts_with(&project) {
            return None;
        }
        Some(serde_json::json!({ "project": project, "profile": profile }))
    }

    pub fn external_standing_scope(
        &self,
        project: &std::path::Path,
        root: &str,
        read_paths: &[&str],
    ) -> Option<serde_json::Value> {
        let profile = self.profile.as_deref()?;
        if self.protected_review("external_directory", &[root])
            || self.protected_review("read", read_paths)
        {
            return None;
        }
        Some(serde_json::json!({ "project": project, "profile": profile }))
    }

    pub fn workspace_standing_scope(&self, action: &str, path: &str) -> Option<serde_json::Value> {
        self.standing_scope(action, &self.project_path(path))
    }
}
