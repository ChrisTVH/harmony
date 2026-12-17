//! Rebase workspace resources and apply authorization to ancestors and leaves.
use super::super::{Effect, SecondaryLimits};
use super::{LocalPolicy, blocked};

impl LocalPolicy {
    /// Walk ancestors before the leaf: a denied directory is not a traversable
    /// path. Its name may otherwise appear as a discovery result.
    pub fn workspace_path(&self, action: &str, path: &str) -> Result<(), crate::Error> {
        let resource = self.project_path(path);
        for (offset, _) in resource.match_indices('/') {
            self.unprompted(action, &[&resource[..offset]])?;
        }
        self.unprompted(action, &[resource])
    }

    /// Only after the containing directory and all of its ancestors have passed
    /// the same policy, and only for a single name from that opened directory.
    pub fn workspace_child(&self, action: &str, path: &str) -> Result<(), crate::Error> {
        self.unprompted(action, &[self.project_path(path)])
    }

    /// A scoped secondary may traverse only paths where both its current
    /// authority and the trusted workspace ceiling allow each component.
    pub fn secondary_workspace_path(
        &self,
        action: &str,
        path: &str,
        limits: &SecondaryLimits,
    ) -> Result<(), crate::Error> {
        let resource = self.project_path(path);
        let mut chain = resource
            .match_indices('/')
            .map(|(index, _)| &resource[..index])
            .collect::<Vec<_>>();
        chain.push(&resource);
        (self.secondary_effect(action, &chain, limits) == Effect::Allow)
            .then_some(())
            .ok_or_else(blocked)
    }

    /// The parent has already passed the delegated path check and was opened
    /// through the same attested workspace. Check the discovered leaf before
    /// examining any metadata or including it in the ordered page.
    pub fn secondary_workspace_child(
        &self,
        action: &str,
        path: &str,
        limits: &SecondaryLimits,
    ) -> Result<(), crate::Error> {
        (self.secondary_effect(action, &[self.project_path(path)], limits) == Effect::Allow)
            .then_some(())
            .ok_or_else(blocked)
    }

    /// Review only the leaf for one action. Traversing ancestors still needs Allow.
    pub fn workspace_leaf_effect(&self, action: &str, path: &str) -> Result<Effect, crate::Error> {
        let resource = self.project_path(path);
        for (offset, _) in resource.match_indices('/') {
            self.unprompted(action, &[&resource[..offset]])?;
        }
        match self.effect(action, &[resource]) {
            Effect::Deny => Err(blocked()),
            effect => Ok(effect),
        }
    }

    /// An exact file can be reviewed by the trusted host; directory traversal
    /// still requires an existing allow and cannot be widened by this review.
    pub fn read_review_effect(&self, path: &str, visual: bool) -> Result<Effect, crate::Error> {
        let resource = self.project_path(path);
        for (offset, _) in resource.match_indices('/') {
            self.unprompted("read", &[&resource[..offset]])?;
            if visual {
                self.unprompted("view", &[&resource[..offset]])?;
            }
        }
        let mut effect = self.effect("read", &[&resource]);
        if visual {
            effect = effect.max(self.effect("view", &[resource]));
        }
        if effect == Effect::Deny {
            Err(blocked())
        } else {
            Ok(effect)
        }
    }

    pub fn reviewed_paths(&self, action: &str, paths: &[&str]) -> Result<(), crate::Error> {
        let mut resources = std::collections::BTreeSet::new();
        for path in paths {
            let path = self.project_path(path);
            for (offset, _) in path.match_indices('/') {
                resources.insert(path[..offset].to_owned());
            }
            resources.insert(path.into_owned());
        }
        self.reviewed(action, &resources.into_iter().collect::<Vec<_>>())
    }

    pub(super) fn project_path<'a>(&self, path: &'a str) -> std::borrow::Cow<'a, str> {
        if self.workspace_prefix.is_empty() {
            path.into()
        } else if path == "." {
            self.workspace_prefix.clone().into()
        } else {
            format!("{}/{path}", self.workspace_prefix).into()
        }
    }
}
