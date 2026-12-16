use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum Change {
    CreatedDirectory { path: String },
    Added { path: String },
    Updated { path: String },
    Deleted { path: String },
    Moved { from: String, path: String },
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Confinement {
    DedicatedTmpfs,
}

#[derive(Debug, Serialize)]
pub struct Applied {
    pub(crate) changes: Vec<Change>,
    pub(crate) diffs: Vec<FileDiff>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) confinement: Option<Confinement>,
}

#[derive(Debug, Serialize)]
pub(crate) struct FileDiff {
    pub(crate) change: Change,
    pub(crate) diff: String,
}

#[derive(Debug, Serialize)]
pub struct Preview {
    pub(crate) workspace: String,
    pub(crate) approval: String,
    pub(crate) review_required: bool,
    pub(crate) diffs: Vec<FileDiff>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) confinement: Option<Confinement>,
}
