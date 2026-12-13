use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum Change {
    Added { path: String },
    Updated { path: String },
    Deleted { path: String },
    Moved { from: String, path: String },
}

#[derive(Debug, Serialize)]
pub struct Applied {
    pub(crate) changes: Vec<Change>,
}
