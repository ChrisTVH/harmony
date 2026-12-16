//! In-memory snapshots for already authorized input.

use rustix::fs::{MemfdFlags, SealFlags, fcntl_add_seals, memfd_create};
use std::{fs::File, io, os::fd::AsFd};

/// Create an anonymous file, with close-on-exec and support for seals.
pub fn create(name: &str) -> io::Result<File> {
    Ok(File::from(memfd_create(
        name,
        MemfdFlags::CLOEXEC | MemfdFlags::ALLOW_SEALING,
    )?))
}

/// Prevent writes, resize, and further changes to seals. Does not flush or
/// change the file cursor; a caller handing off the descriptor must set its
/// cursor and validate the original source as appropriate.
pub fn seal(file: &impl AsFd) -> io::Result<()> {
    Ok(fcntl_add_seals(
        file,
        SealFlags::SEAL | SealFlags::SHRINK | SealFlags::GROW | SealFlags::WRITE,
    )?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Seek, Write};

    #[test]
    fn seals_bytes_without_moving_the_cursor() {
        let mut file = create("harmony-test").unwrap();
        file.write_all(b"sealed").unwrap();
        assert!(
            rustix::io::fcntl_getfd(&file)
                .unwrap()
                .contains(rustix::io::FdFlags::CLOEXEC)
        );
        seal(&file).unwrap();
        assert_eq!(file.stream_position().unwrap(), 6);
        assert!(file.write_all(b"x").is_err());
        assert!(file.set_len(1).is_err());
        assert!(file.set_len(7).is_err());
        file.rewind().unwrap();
        let mut text = String::new();
        file.read_to_string(&mut text).unwrap();
        assert_eq!(text, "sealed");
    }
}
