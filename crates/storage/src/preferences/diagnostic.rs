//! Safe diagnostics for operator display.
use rustix::io::Errno;
use serde::Serialize;
use std::io;

/// A fixed diagnostic never exposes contents, paths from inputs, or parser messages.
#[derive(Debug, Serialize)]
pub struct PreferenceDiagnostic {
    pub code: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<usize>,
}

impl PreferenceDiagnostic {
    pub(super) fn code(code: &'static str) -> Self {
        Self {
            code,
            field: None,
            line: None,
        }
    }
    pub(super) fn field(code: &'static str, field: &'static str) -> Self {
        Self {
            code,
            field: Some(field),
            line: None,
        }
    }
}

impl From<io::Error> for PreferenceDiagnostic {
    fn from(error: io::Error) -> Self {
        Self::code(
            if error.kind() == io::ErrorKind::PermissionDenied
                || error.raw_os_error() == Some(Errno::LOOP.raw_os_error())
                || error.raw_os_error() == Some(Errno::NOTDIR.raw_os_error())
            {
                "unsafe_location"
            } else {
                "io"
            },
        )
    }
}
