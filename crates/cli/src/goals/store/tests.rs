use super::*;
use crate::goals::model::{Change, Scope, State};
use std::{
    fs as host,
    os::unix::fs::{PermissionsExt, symlink},
    path::PathBuf,
    sync::atomic::{AtomicU32, Ordering},
};

const NAMESPACE: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

struct Home(PathBuf);
impl Home {
    fn new() -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!(
            "harmony-goals-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        host::DirBuilder::new().mode(0o700).create(&dir).unwrap();
        Self(dir)
    }
    fn store(&self) -> Store {
        Store::open(&self.0, NAMESPACE).ok().unwrap()
    }
    fn root(&self) -> PathBuf {
        self.0.join(".pi/harmony/goals/v2").join(NAMESPACE)
    }
}
use std::os::unix::fs::DirBuilderExt;

impl Drop for Home {
    fn drop(&mut self) {
        host::remove_dir_all(&self.0).unwrap();
    }
}

fn goal() -> Goal {
    Goal::new(
        1,
        Scope {
            root: "/tmp/project".into(),
            device: 1,
            inode: 2,
            birth_seconds: 3,
            birth_nanos: 4,
            profile: "primary".into(),
        },
        "Release a verified change".into(),
        vec!["Tests pass".into()],
    )
    .ok()
    .unwrap()
}

#[test]
fn lock_survives_record_replacement_and_stale_revision_is_rejected() {
    let home = Home::new();
    let store = home.store();
    let mut goal = goal();
    assert!(store.save(&goal, true).is_ok());
    assert!(goal.update(1, Change::Pause).is_ok());
    assert!(store.save(&goal, false).is_ok());
    assert_eq!(
        Store::open(&home.0, NAMESPACE).err().unwrap().code,
        "goal_busy"
    );
    drop(store);
    let next = home.store();
    let mut record = next.load(1).ok().unwrap();
    assert_eq!(record.revision, 2);
    assert_eq!(
        record.update(1, Change::Resume).err().unwrap().code,
        "goal_stale"
    );
    assert_eq!(record.state, State::Paused);
}

#[test]
fn interrupts_at_each_save_stage_leave_complete_old_or_new_records() {
    for stage in [
        Stage::BeforeRename,
        Stage::BeforeDirectorySync,
        Stage::Synced,
    ] {
        let home = Home::new();
        let store = home.store();
        let mut goal = goal();
        assert!(store.save(&goal, true).is_ok());
        assert!(goal.update(1, Change::Pause).is_ok());
        assert!(
            store
                .save_observed(&goal, false, |now| {
                    if now == stage {
                        Err(unavailable())
                    } else {
                        Ok(())
                    }
                })
                .is_err()
        );
        drop(store);
        let store = home.store();
        let record = store.load(1).ok().unwrap();
        assert_eq!(
            record.revision,
            if stage == Stage::BeforeRename { 1 } else { 2 }
        );
        assert!(store.save(&goal, false).is_ok());
        assert!(!home.root().join(PENDING).exists());
    }
}

#[test]
fn closure_requires_current_evidence_and_positive_confirmation() {
    let mut goal = goal();
    assert_eq!(
        goal.update(1, Change::Complete { confirm: true })
            .err()
            .unwrap()
            .code,
        "goal_evidence_missing"
    );
    assert!(
        goal.update(
            1,
            Change::Evidence {
                criterion: 1,
                reference: "commit abc123: tests passed".into()
            }
        )
        .is_ok()
    );
    assert!(goal.update(2, Change::Complete { confirm: false }).is_err());
    assert!(goal.update(2, Change::Pause).is_ok());
    assert!(goal.update(3, Change::Resume).is_ok());
    assert_eq!(
        goal.update(4, Change::Complete { confirm: true })
            .err()
            .unwrap()
            .code,
        "goal_evidence_missing"
    );
    assert!(
        goal.update(
            4,
            Change::Evidence {
                criterion: 1,
                reference: "tests passed".into()
            }
        )
        .is_ok()
    );
    assert!(goal.update(5, Change::Complete { confirm: true }).is_ok());
    assert_eq!(
        goal.update(6, Change::Resume).err().unwrap().code,
        "goal_closed"
    );
}

#[test]
fn corrupt_symlinked_or_shared_records_are_rejected() {
    let home = Home::new();
    let store = home.store();
    let record = home.root().join(filename(1));
    let outside = home.0.join("sentinel");
    host::write(&outside, b"unchanged").unwrap();
    symlink(&outside, &record).unwrap();
    assert_eq!(store.load(1).err().unwrap().code, "goal_corrupt");
    host::remove_file(&record).unwrap();
    host::write(&record, b"{broken").unwrap();
    host::set_permissions(&record, host::Permissions::from_mode(0o600)).unwrap();
    assert_eq!(store.load(1).err().unwrap().code, "goal_corrupt");
    assert_eq!(host::read(outside).unwrap(), b"unchanged");
    drop(store);
    host::set_permissions(home.root(), host::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(
        Store::open(&home.0, NAMESPACE).err().unwrap().code,
        "goal_store"
    );
}

#[test]
fn archive_releases_capacity_without_reusing_ids() {
    let home = Home::new();
    let store = home.store();
    for i in 1..=MAX_GOALS as u32 {
        let mut goal = goal();
        goal.id = store.reserve_id().ok().unwrap();
        assert_eq!(goal.id, i);
        assert!(goal.update(1, Change::Abandon { confirm: true }).is_ok());
        assert!(store.save(&goal, true).is_ok());
    }
    assert_eq!(store.reserve_id().err().unwrap().code, "goal_limit");
    assert!(store.archive(1).is_ok());
    assert_eq!(store.load(1).err().unwrap().code, "goal_not_found");
    assert_eq!(store.inspect(1).ok().unwrap().0.state, State::Abandoned);
    drop(store);
    assert_eq!(
        home.store().reserve_id().ok().unwrap(),
        MAX_GOALS as u32 + 1
    );
}

#[test]
fn missing_sequence_cannot_restart_id_allocation() {
    let home = Home::new();
    let store = home.store();
    assert_eq!(store.reserve_id().ok(), Some(1));
    let mut entry = goal();
    assert!(entry.update(1, Change::Abandon { confirm: true }).is_ok());
    assert!(store.save(&entry, true).is_ok());
    assert!(store.archive(1).is_ok());
    host::remove_file(home.root().join(SEQUENCE)).unwrap();
    assert_eq!(store.reserve_id().err().unwrap().code, "goal_corrupt");
}
