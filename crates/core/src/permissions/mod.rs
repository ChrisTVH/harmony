//! Ordered permission rules. A policy decision is not an OS capability or a grant.
mod actions;
mod check;
mod local;
mod pattern;
mod rules;

use serde::{Deserialize, Serialize};

pub use check::{Check, SecondaryDenial, SecondaryLimits};
pub use local::LocalPolicy;
pub use rules::{Policy, Rule};

#[cfg(test)]
mod tests;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Effect {
    Allow,
    Ask,
    Deny,
}
