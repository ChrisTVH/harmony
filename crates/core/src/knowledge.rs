//! Project actor contract. The trusted host resolves the actor; this type never grants access alone.
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(
    tag = "type",
    content = "id",
    rename_all = "snake_case",
    deny_unknown_fields
)]
pub enum ProjectActor {
    Operator,
    Primary(String),
    Secondary(String),
}

/// A role is a ceiling, not a grant. The verified project/policy must also allow the operation.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ProjectOperation {
    Read,
    Write,
    ControlPlan,
    MaintainArchive,
}

impl ProjectActor {
    pub fn valid(&self) -> bool {
        let id = match self {
            Self::Operator => return true,
            Self::Primary(id) | Self::Secondary(id) => id,
        };
        !id.is_empty()
            && id.len() <= 64
            && id.as_bytes()[0].is_ascii_alphanumeric()
            && id
                .bytes()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'_'))
    }

    pub fn allows(&self, operation: ProjectOperation) -> bool {
        self.valid()
            && match operation {
                ProjectOperation::Read | ProjectOperation::Write => true,
                ProjectOperation::ControlPlan => matches!(self, Self::Primary(_)),
                ProjectOperation::MaintainArchive => {
                    matches!(self, Self::Operator | Self::Primary(_))
                }
            }
    }

    pub fn may_edit(&self, origin: &Self) -> bool {
        self.allows(ProjectOperation::Write)
            && origin.valid()
            && match self {
                Self::Primary(_) | Self::Operator => true,
                Self::Secondary(_) => self == origin,
            }
    }
}

/// Distinguish a filtered record from loss of project authority or storage failure.
pub fn record_visible(decision: Result<(), crate::Error>) -> Result<bool, crate::Error> {
    match decision {
        Ok(()) => Ok(true),
        Err(error) if error.code == "knowledge_record_hidden" => Ok(false),
        Err(error) => Err(error),
    }
}

/// Project only tasks visible in their own right and through their parent.
/// Load lazily in the caller's snapshot, so denied records need no content read.
pub fn visible_task<T, P: ?Sized>(
    allowed: bool,
    load: impl FnOnce() -> Result<T, crate::Error>,
    parent: impl FnOnce(&T) -> Option<&P>,
    can_read: impl FnOnce(&P) -> Result<bool, crate::Error>,
) -> Result<Option<T>, crate::Error> {
    if !allowed {
        return Ok(None);
    }
    let task = load()?;
    if let Some(plan) = parent(&task)
        && !can_read(plan)?
    {
        return Ok(None);
    }
    Ok(Some(task))
}

#[cfg(test)]
mod tests {
    use super::{ProjectActor::*, ProjectOperation::*};

    #[test]
    fn task_projections_require_both_permissions_and_propagate_scope_errors() {
        let read = || Ok(Some("release"));
        fn parent<'a>(task: &'a Option<&str>) -> Option<&'a str> {
            *task
        }
        assert!(
            super::visible_task(false, || panic!(), parent, |_| panic!())
                .ok()
                .unwrap()
                .is_none()
        );
        assert!(
            super::visible_task(true, read, parent, |_| Ok(false))
                .ok()
                .unwrap()
                .is_none()
        );
        let stale = super::visible_task(true, read, parent, |_| {
            Err(crate::Error::new("stale", "Fixture"))
        });
        assert_eq!(stale.err().unwrap().code, "stale");
    }

    #[test]
    fn project_roles_never_grant_plan_control_to_a_secondary_or_operator_actor() {
        let primary = Primary("lead".into());
        let owner = Secondary("owner".into());
        let other = Secondary("other".into());
        let invalid = Secondary("../other".into());
        assert!(primary.allows(ControlPlan) && primary.allows(MaintainArchive));
        assert!(Operator.allows(MaintainArchive) && !Operator.allows(ControlPlan));
        assert!(owner.allows(Read) && owner.allows(Write));
        assert!(!owner.allows(ControlPlan) && !owner.allows(MaintainArchive));
        assert!(primary.may_edit(&owner) && owner.may_edit(&owner));
        assert!(!owner.may_edit(&other) && !owner.may_edit(&primary));
        assert!(!invalid.allows(Read) && !primary.may_edit(&invalid));
    }
}
