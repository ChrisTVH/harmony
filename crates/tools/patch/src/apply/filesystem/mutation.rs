//! Linux mutation primitives for explicitly trusted workspaces.

use std::io::Write;

use rustix::fs::{AtFlags, RenameFlags};

use super::{
    CONFINED, File, FileIdentity, FsError, Mode, OFlags, ORDINARY_MODE, OwnedFd, Ownership,
    ParentIdentity, Root, Snapshot, check_entry, entry, fs, fs_error, metadata, open_error,
    read_image, split, std_io_error, temporary_name,
};
use rustix::io::Errno;

impl Root {
    pub(crate) fn write(
        &self,
        path: &str,
        expected: &Snapshot,
        bytes: &[u8],
        mode: u32,
        owner: Option<Ownership>,
        label: Option<&[u8]>,
    ) -> Result<(), FsError> {
        let (parent_path, leaf) = split(path)?;
        let (parent, identity) = self.parent(parent_path)?;
        if identity != expected.parent {
            return Err(FsError::Conflict);
        }
        check_entry(&parent, leaf, expected.file.as_ref())?;
        self.check_parent(parent_path, &identity)?;
        metadata::check_parent(&parent)?;
        let mut temp = Temp::create(&parent, leaf)?;
        metadata::source_label(&temp.file)?;
        temp.file.write_all(bytes).map_err(std_io_error)?;
        self.revalidate(&parent, parent_path, leaf, expected)?;
        let wanted = owner.or_else(|| expected.file.as_ref().map(|image| image.owner()));
        let staged = Ownership::of(&fs::fstat(&temp.file).map_err(fs_error)?);
        if let Some(wanted) = wanted.filter(|wanted| *wanted != staged) {
            fs::fchown(
                &temp.file,
                Some(fs::Uid::from_raw(wanted.uid)),
                Some(fs::Gid::from_raw(wanted.gid)),
            )
            .map_err(fs_error)?;
        }
        fs::fchmod(&temp.file, Mode::from_bits_truncate(mode & ORDINARY_MODE)).map_err(fs_error)?;
        metadata::check_parent(&parent)?;
        let staged_label = metadata::source_label(&temp.file)?;
        let wanted_label = if owner.is_some() {
            Some(label)
        } else {
            expected.file.as_ref().map(|image| image.label.as_deref())
        };
        if wanted_label.is_some_and(|wanted| wanted != staged_label.as_deref()) {
            return Err(FsError::Unsupported);
        }
        let stamp = FileIdentity::regular(&fs::fstat(&temp.file).map_err(fs_error)?)?;
        if wanted.is_some_and(|wanted| wanted != stamp.owner)
            || entry(&parent, &temp.name)?.as_ref() != Some(&stamp)
        {
            return Err(FsError::Conflict);
        }
        // Check again after staging: use the same directory descriptor for the
        // last check and the mutation. Linux has no compare-and-rename/unlink.
        self.check_parent(parent_path, &expected.parent)?;
        check_entry(&parent, leaf, expected.file.as_ref())?;
        if expected.file.is_some() {
            fs::renameat(&parent, &temp.name, &parent, leaf).map_err(fs_error)?;
        } else {
            fs::renameat_with(&parent, &temp.name, &parent, leaf, RenameFlags::NOREPLACE)
                .map_err(open_error)?;
        }
        temp.armed = false;
        Ok(())
    }

    pub(crate) fn delete(&self, path: &str, expected: &Snapshot) -> Result<(), FsError> {
        let (parent_path, leaf) = split(path)?;
        let (parent, identity) = self.parent(parent_path)?;
        if identity != expected.parent || expected.file.is_none() {
            return Err(FsError::Conflict);
        }
        self.revalidate(&parent, parent_path, leaf, expected)?;
        metadata::check_parent(&parent)?;
        self.check_parent(parent_path, &expected.parent)?;
        check_entry(&parent, leaf, expected.file.as_ref())?;
        fs::unlinkat(&parent, leaf, AtFlags::empty()).map_err(fs_error)
    }

    fn revalidate(
        &self,
        parent: &OwnedFd,
        parent_path: &str,
        leaf: &str,
        expected: &Snapshot,
    ) -> Result<(), FsError> {
        self.check_parent(parent_path, &expected.parent)?;
        let limit = expected.file.as_ref().map_or(0, |image| image.bytes.len());
        match read_image(parent, leaf, limit) {
            Ok(image) if image == expected.file => Ok(()),
            Ok(_) | Err(FsError::Limit) => Err(FsError::Conflict),
            Err(err) => Err(err),
        }
    }
}

struct Temp<'a> {
    parent: &'a OwnedFd,
    name: String,
    file: File,
    armed: bool,
}

impl<'a> Temp<'a> {
    fn create(parent: &'a OwnedFd, target: &str) -> Result<Self, FsError> {
        for _ in 0..64 {
            let name = temporary_name();
            if name == target {
                continue;
            }
            match fs::openat2(
                parent,
                &name,
                OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC | OFlags::NOFOLLOW,
                Mode::RUSR | Mode::WUSR,
                CONFINED,
            ) {
                Ok(fd) => {
                    return Ok(Self {
                        parent,
                        name,
                        file: File::from(fd),
                        armed: true,
                    });
                }
                Err(Errno::EXIST) => continue,
                Err(err) => return Err(open_error(err)),
            }
        }
        Err(FsError::Conflict)
    }
}

impl Drop for Temp<'_> {
    fn drop(&mut self) {
        if self.armed
            && let Ok(stat) = fs::fstat(&self.file)
            && let Ok(Some(named)) = entry(self.parent, &self.name)
            && named.inode == ParentIdentity::of(&stat)
        {
            let _ = fs::unlinkat(self.parent, &self.name, AtFlags::empty());
        }
    }
}
