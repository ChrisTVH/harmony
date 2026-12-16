//! Typed project plans for a trusted host. No model-facing registration.
#![cfg(target_os = "linux")]

mod model;
mod service;

pub use harmony_core::knowledge::ProjectActor;
pub use model::{Access, Draft, Page, PlanDocument, PlanId, Progress, State, Summary, Version};
pub use service::Plan;
