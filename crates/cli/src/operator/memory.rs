//! Local Memory entry point.
use std::{ffi::OsString, io, path::PathBuf};
pub(super) fn run(mut args: impl Iterator<Item = OsString>) -> io::Result<()> {
    if args.next().is_some() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Memory accepts no arguments.",
        ));
    }
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "Memory requires operator HOME.",
            )
        })?;
    harmony_memory::serve(&home, io::stdin().lock(), io::stdout().lock())
}
