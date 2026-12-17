#![cfg(target_os = "linux")]

use harmony_core::Error;
use harmony_storage::{Key, ProjectKnowledge, SearchQuery};
use harmony_todo::{Access, Draft, PlanId, ProjectActor, State, TaskId, Todo};
use serde_json::json;
use std::{
    cell::Cell,
    fs,
    path::{Path, PathBuf},
    sync::Barrier,
};

struct Fixture {
    home: PathBuf,
    project: PathBuf,
}
impl Fixture {
    fn new() -> Self {
        let home = std::env::temp_dir().join(format!(
            "harmony-todo-{}-{}",
            std::process::id(),
            time::OffsetDateTime::now_utc().unix_timestamp_nanos(),
        ));
        let project = home.join("project");
        fs::create_dir_all(&project).unwrap();
        Self { home, project }
    }
    fn todo(&self) -> Todo<'_, fn(Access<'_>) -> Result<(), Error>> {
        Todo::new(&self.home, &self.project, ProjectActor::Operator, allow)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.home);
    }
}

fn allow(_: Access<'_>) -> Result<(), Error> {
    Ok(())
}
fn id(value: &str) -> TaskId {
    TaskId::parse(value).ok().unwrap()
}
fn plan_id(value: &str) -> PlanId {
    PlanId::parse(value).ok().unwrap()
}
fn task(plan: Option<&str>, dependencies: &[&str], state: State) -> Draft {
    Draft {
        title: "Project task".into(),
        body: "Track planeación".into(),
        state,
        plan: plan.map(plan_id),
        dependencies: dependencies.iter().map(|value| id(value)).collect(),
    }
}
fn seed_plan(project: &Path, plan: &str) {
    let db = ProjectKnowledge::open(project).unwrap();
    db.records()
        .put(
            &Key::parse(&format!("plan-{plan}")).unwrap(),
            r#"{"content":{"title":"Plan","body":"Steps"},"updated_utc":"2026-12-01"}"#,
            None,
        )
        .unwrap();
}

#[test]
fn completed_tasks_release_dependencies_but_cancelled_or_archived_tasks_do_not() {
    let f = Fixture::new();
    seed_plan(&f.project, "release");
    let todo = f.todo();
    let base = id("base");
    let next = id("next");
    let pending = todo
        .create(&base, task(Some("release"), &[], State::Pending))
        .ok()
        .unwrap();
    let dependent = todo
        .create(&next, task(Some("release"), &["base"], State::Pending))
        .ok()
        .unwrap();
    assert!(!todo.show(&next).ok().unwrap().summary.ready);
    assert_eq!(
        todo.edit(
            &next,
            task(Some("release"), &["base"], State::InProgress),
            &dependent.revision
        )
        .err()
        .unwrap()
        .code,
        "todo_blocked"
    );
    let cancelled = todo
        .edit(
            &base,
            task(Some("release"), &[], State::Cancelled),
            &pending.revision,
        )
        .ok()
        .unwrap();
    assert!(
        todo.show(&base)
            .ok()
            .unwrap()
            .summary
            .terminal_since_unix
            .is_some()
    );
    assert!(!todo.show(&next).ok().unwrap().summary.ready);
    let reopened = todo
        .edit(
            &base,
            task(Some("release"), &[], State::Pending),
            &cancelled.revision,
        )
        .ok()
        .unwrap();
    assert!(
        todo.show(&base)
            .ok()
            .unwrap()
            .summary
            .terminal_since_unix
            .is_none()
    );
    let complete = todo
        .edit(
            &base,
            task(Some("release"), &[], State::Completed),
            &reopened.revision,
        )
        .ok()
        .unwrap();
    assert!(todo.show(&next).ok().unwrap().summary.ready);
    let db = ProjectKnowledge::open(&f.project).unwrap();
    db.archive(&Key::parse("task-base").unwrap(), &complete.revision)
        .unwrap();
    assert!(!todo.show(&next).ok().unwrap().summary.ready);
    assert_eq!(todo.show(&base).err().unwrap().code, "todo_missing");
    assert_eq!(todo.list(None, 32).ok().unwrap().items.len(), 1);
    assert_eq!(
        db.search(&SearchQuery::parse("planeacion").unwrap())
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn dependencies_are_same_plan_and_two_concurrent_writes_cannot_create_a_cycle() {
    let f = Fixture::new();
    seed_plan(&f.project, "one");
    seed_plan(&f.project, "two");
    let todo = f.todo();
    let a = todo
        .create(&id("a"), task(Some("one"), &[], State::Pending))
        .ok()
        .unwrap();
    let b = todo
        .create(&id("b"), task(Some("one"), &[], State::Pending))
        .ok()
        .unwrap();
    todo.create(&id("foreign"), task(Some("two"), &[], State::Pending))
        .ok()
        .unwrap();
    assert_eq!(
        todo.create(&id("bad"), task(Some("one"), &["foreign"], State::Pending))
            .err()
            .unwrap()
            .code,
        "todo_dependency"
    );
    assert_eq!(
        todo.create(&id("bad"), task(Some("one"), &["missing"], State::Pending))
            .err()
            .unwrap()
            .code,
        "todo_dependency"
    );
    assert_eq!(
        todo.create(&id("bad"), task(Some("one"), &["bad"], State::Pending))
            .err()
            .unwrap()
            .code,
        "todo_invalid"
    );
    assert_eq!(
        todo.create(&id("bad"), task(None, &["a"], State::Pending))
            .err()
            .unwrap()
            .code,
        "todo_invalid"
    );
    let gate = Barrier::new(2);
    let results = std::thread::scope(|scope| {
        let first = scope.spawn(|| {
            gate.wait();
            todo.edit(
                &id("a"),
                task(Some("one"), &["b"], State::Pending),
                &a.revision,
            )
            .map_err(|e| e.code)
        });
        let second = scope.spawn(|| {
            gate.wait();
            todo.edit(
                &id("b"),
                task(Some("one"), &["a"], State::Pending),
                &b.revision,
            )
            .map_err(|e| e.code)
        });
        [first.join().unwrap(), second.join().unwrap()]
    });
    assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
    assert!(
        results
            .iter()
            .any(|result| result.as_ref().err() == Some(&"todo_dependency"))
    );
    let a = todo.show(&id("a")).ok().unwrap();
    let b = todo.show(&id("b")).ok().unwrap();
    let root = if a.dependencies.is_empty() { a } else { b };
    assert_eq!(
        todo.edit(
            &root.summary.id,
            task(Some("two"), &[], State::Pending),
            &root.summary.revision
        )
        .err()
        .unwrap()
        .code,
        "todo_plan_linked"
    );
}

#[test]
fn authority_revision_and_project_are_independent() {
    let f = Fixture::new();
    let creator = ProjectActor::Secondary("owner".into());
    let owner = Todo::new(&f.home, &f.project, creator.clone(), allow);
    let name = id("handoff");
    let first = owner
        .create(&name, task(None, &[], State::Pending))
        .ok()
        .unwrap();
    let outsider = Todo::new(
        &f.home,
        &f.project,
        ProjectActor::Secondary("other".into()),
        allow,
    );
    assert_eq!(
        outsider
            .edit(&name, task(None, &[], State::Completed), &first.revision)
            .err()
            .unwrap()
            .code,
        "todo_denied"
    );
    let calls = Cell::new(0);
    let revoked = Todo::new(
        &f.home,
        &f.project,
        ProjectActor::Operator,
        |access: Access<'_>| {
            assert!(matches!(access, Access::Edit(_)));
            calls.set(calls.get() + 1);
            if calls.get() < 3 {
                Ok(())
            } else {
                Err(Error::new("test_revoked", "Fixture authority changed."))
            }
        },
    );
    assert_eq!(
        revoked
            .edit(&name, task(None, &[], State::InProgress), &first.revision)
            .err()
            .unwrap()
            .code,
        "test_revoked"
    );
    assert_eq!(
        owner.show(&name).ok().unwrap().summary.revision,
        first.revision
    );
    let updated = f
        .todo()
        .edit(&name, task(None, &[], State::InProgress), &first.revision)
        .ok()
        .unwrap();
    assert_ne!(first.revision, updated.revision);
    assert_eq!(
        owner.show(&name).ok().unwrap().summary.origin,
        Some(creator)
    );
    assert_eq!(
        owner
            .edit(&name, task(None, &[], State::Completed), &first.revision)
            .err()
            .unwrap()
            .code,
        "todo_stale"
    );
    let peer = f.home.join("peer");
    fs::create_dir(&peer).unwrap();
    let other = Todo::new(&f.home, &peer, ProjectActor::Operator, allow);
    assert!(other.list(None, 8).ok().unwrap().items.is_empty());
    assert_eq!(other.show(&name).err().unwrap().code, "todo_missing");
    assert!(!peer.join(".harmony").exists());
}

#[test]
fn utf16_limits_quota_and_legacy_records_do_not_evict_live_tasks() {
    let f = Fixture::new();
    let todo = f.todo();
    let mut boundary = task(None, &[], State::Pending);
    boundary.body = "😀".repeat(500) + "x";
    assert_eq!(
        todo.create(&id("boundary"), boundary).err().unwrap().code,
        "todo_invalid"
    );
    assert!(!f.project.join(".harmony").exists());
    let db = ProjectKnowledge::open(&f.project).unwrap();
    let records = db.records();
    let value = json!({"content":{"title":"Legacy","body":"Earlier task","visibility":"private",
        "state":"todo","reference":null},"updated_utc":"2026-12-01"})
    .to_string();
    records
        .atomic(|| {
            for i in 0..499 {
                records.put(&Key::parse(&format!("task-legacy-{i:03}"))?, &value, None)?;
            }
            Ok(())
        })
        .unwrap();
    let old = todo.show(&id("legacy-000")).ok().unwrap();
    assert!(!old.summary.ready && old.summary.origin.is_none());
    assert_eq!(
        todo.edit(
            &old.summary.id,
            task(None, &[], State::InProgress),
            &old.summary.revision
        )
        .err()
        .unwrap()
        .code,
        "todo_legacy"
    );
    let mut boundary = task(None, &[], State::Pending);
    boundary.body = "😀".repeat(500);
    let saved = todo.create(&id("boundary"), boundary).ok().unwrap();
    assert_eq!(saved.active_tasks, 500);
    assert_eq!(
        todo.create(&id("extra"), task(None, &[], State::Pending))
            .err()
            .unwrap()
            .code,
        "todo_limit"
    );
    let first = todo.list(None, 1).ok().unwrap();
    let second = todo.list(first.next_after.as_ref(), 1).ok().unwrap();
    assert_eq!(first.items[0].id.as_str(), "boundary");
    assert_eq!(second.items[0].id.as_str(), "legacy-000");
    db.archive(
        &Key::parse("task-legacy-000").unwrap(),
        &old.summary.revision,
    )
    .unwrap();
    assert_eq!(
        todo.create(&id("extra"), task(None, &[], State::Pending))
            .ok()
            .unwrap()
            .active_tasks,
        500
    );
    assert_eq!(
        todo.show(&id("boundary"))
            .ok()
            .unwrap()
            .body
            .encode_utf16()
            .count(),
        1_000
    );
}

#[test]
fn readiness_only_treats_expected_invisibility_as_blocked() {
    let f = Fixture::new();
    seed_plan(&f.project, "release");
    let todo = f.todo();
    todo.create(&id("base"), task(Some("release"), &[], State::Completed))
        .ok()
        .unwrap();
    let next = id("next");
    let saved = todo
        .create(&next, task(Some("release"), &["base"], State::Pending))
        .ok()
        .unwrap();
    for code in ["knowledge_record_hidden", "fixture_revoked"] {
        let restricted = Todo::new(
            &f.home,
            &f.project,
            ProjectActor::Operator,
            |access: Access<'_>| {
                if matches!(access, Access::Read(id) if id.as_str() == "base") {
                    return Err(Error::new(code, "Fixture"));
                }
                Ok(())
            },
        );
        let show = restricted.show(&next);
        let edit = restricted.edit(
            &next,
            task(Some("release"), &["base"], State::Completed),
            &saved.revision,
        );
        if code == "knowledge_record_hidden" {
            assert!(!show.ok().unwrap().summary.ready);
            assert_eq!(edit.err().unwrap().code, "todo_blocked");
        } else {
            assert_eq!(show.err().unwrap().code, code);
            assert_eq!(edit.err().unwrap().code, code);
        }
    }
    assert_eq!(
        todo.show(&next).ok().unwrap().summary.revision,
        saved.revision
    );
}
