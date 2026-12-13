use crate::{
    linux::{Workspace, bad_params, normalize},
    search::{self, Results},
};
use harmony_core::Error;
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Params {
    pattern: String,
    path: Option<String>,
    hidden: Option<bool>,
    limit: Option<usize>,
}

pub(crate) fn find(params: Option<Value>) -> Result<Value, Error> {
    let params: Params =
        serde_json::from_value(params.unwrap_or(Value::Null)).map_err(|_| bad_params())?;
    let base = normalize(params.path.as_deref().unwrap_or("."))?;
    let pattern = search::pattern(&params.pattern)?;
    let workspace = Workspace::open()?;
    let mut result = Results::new(params.limit.unwrap_or(100))?;
    let complete = search::files(&workspace, &base, params.hidden.unwrap_or(false), |path| {
        Ok(!search::matches(&pattern, &base, path) || result.add(json!(path)))
    })?;
    Ok(json!({"paths":result.items,"truncated": result.truncated || !complete}))
}
