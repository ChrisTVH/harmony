//! Confined directory inspection and creation for approved patch plans.

use super::{
    FsError, Mode, OFlags, OwnedFd, ParentIdentity, Root, confined_open, fs, fs_error, metadata,
    open_error, split, temporary_name,
};
use rustix::fs::{AtFlags, FileType, RenameFlags};
use rustix::io::Errno;

impl Root {
    pub(crate) fn directory(&self, path: &str) -> Result<Option<ParentIdentity>, FsError> {
        let fd = match confined_open(&self.fd, path, OFlags::PATH | OFlags::DIRECTORY) {
            Ok(fd) => fd,
            Err(Errno::NOENT) => return Ok(None),
            Err(error) => return Err(open_error(error)),
        };
        metadata::check_parent(&fd)?;
        let identity = ParentIdentity::of(&fs::fstat(&fd).map_err(fs_error)?);
        self.check_parent(path, &identity)?;
        Ok(Some(identity))
    }

    pub(crate) fn create_directory(
        &self,
        path: &str,
        expected_parent: &ParentIdentity,
    ) -> Result<ParentIdentity, FsError> {
        let (parent_path, name) = split(path)?;
        let (parent, identity) = self.parent(parent_path)?;
        if &identity != expected_parent {
            return Err(FsError::Conflict);
        }
        metadata::check_parent(&parent)?;
        self.check_parent(parent_path, expected_parent)?;
        let mut staged = StagedDirectory::create(&parent)?;
        let fd = confined_open(&parent, &staged.name, OFlags::PATH | OFlags::DIRECTORY)
            .map_err(open_error)?;
        metadata::check_parent(&fd)?;
        if ParentIdentity::of(&fs::fstat(&fd).map_err(fs_error)?) != staged.identity
            || directory_entry(&parent, &staged.name)? != staged.identity
        {
            return Err(FsError::Conflict);
        }
        metadata::check_parent(&parent)?;
        self.check_parent(parent_path, expected_parent)?;
        // Bind subsequent file writes to the staged inode, not to whatever
        // a new lookup of the destination finds after publication.
        fs::renameat_with(&parent, &staged.name, &parent, name, RenameFlags::NOREPLACE)
            .map_err(open_error)?;
        staged.armed = false;
        Ok(staged.identity.clone())
    }
}

struct StagedDirectory<'a> {
    parent: &'a OwnedFd,
    name: String,
    identity: ParentIdentity,
    armed: bool,
}

impl<'a> StagedDirectory<'a> {
    fn create(parent: &'a OwnedFd) -> Result<Self, FsError> {
        for _ in 0..64 {
            let name = temporary_name();
            match fs::mkdirat(parent, &name, Mode::RWXU) {
                Ok(()) => {
                    return Ok(Self {
                        parent,
                        // mkdirat does not return a descriptor. Never unlink a
                        // name whose original identity could not be established.
                        identity: directory_entry(parent, &name)
                            .map_err(|_| FsError::StagingUnverified)?,
                        name,
                        armed: true,
                    });
                }
                Err(Errno::EXIST) => continue,
                Err(error) => return Err(open_error(error)),
            }
        }
        Err(FsError::Conflict)
    }
}

impl Drop for StagedDirectory<'_> {
    fn drop(&mut self) {
        if self.armed && directory_entry(self.parent, &self.name).as_ref() == Ok(&self.identity) {
            let _ = fs::unlinkat(self.parent, &self.name, AtFlags::REMOVEDIR);
        }
    }
}

fn directory_entry(parent: &OwnedFd, name: &str) -> Result<ParentIdentity, FsError> {
    let stat = fs::statat(parent, name, AtFlags::SYMLINK_NOFOLLOW).map_err(open_error)?;
    if FileType::from_raw_mode(stat.st_mode) != FileType::Directory {
        return Err(FsError::Conflict);
    }
    Ok(ParentIdentity::of(&stat))
}
