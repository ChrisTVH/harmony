#![cfg(target_os = "linux")]

use harmony_core::Error;
use harmony_plan::{Access, Draft, Plan, PlanId, Progress, ProjectActor, State, Version};
use harmony_storage::{Key, ProjectKnowledge, SearchQuery};
use std::{cell::Cell, fs, path::PathBuf, sync::Barrier};

struct Fixture {
    home: PathBuf,
    project: PathBuf,
}
impl Fixture {
    fn new() -> Self {
        let home = std::env::temp_dir().join(format!(
            "harmony-plan-{}-{}",
            std::process::id(),
            time::OffsetDateTime::now_utc().unix_timestamp_nanos(),
        ));
        let project = home.join("project");
        fs::create_dir_all(&project).unwrap();
        Self { home, project }
    }

    fn plan(&self, actor: ProjectActor) -> Plan<'_, fn(Access<'_>) -> Result<(), Error>> {
        Plan::new(&self.home, &self.project, actor, allow)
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
fn id(slug: &str) -> PlanId {
    PlanId::parse(slug).ok().unwrap()
}
fn primary() -> ProjectActor {
    ProjectActor::Primary("lead".into())
}
fn secondary(name: &str) -> ProjectActor {
    ProjectActor::Secondary(name.into())
}
fn draft(body: impl Into<String>) -> Draft {
    Draft {
        title: "Delivery".into(),
        body: body.into(),
    }
}

#[test]
fn approved_content_survives_drafting_and_only_primary_can_replace_it() {
    let f = Fixture::new();
    let id = id("delivery");
    let author = f.plan(secondary("writer"));
    let primary = f.plan(primary());
    let created = author
        .create(&id, draft("Primera planeación"))
        .ok()
        .unwrap();
    assert_eq!(
        f.plan(secondary("other"))
            .revise(&id, draft("Other"), &created)
            .err()
            .unwrap()
            .code,
        "plan_denied"
    );
    assert_eq!(
        author.approve(&id, &created).err().unwrap().code,
        "plan_denied"
    );
    assert_eq!(
        f.plan(ProjectActor::Operator)
            .approve(&id, &created)
            .err()
            .unwrap()
            .code,
        "plan_denied"
    );
    let approved = primary.approve(&id, &created).ok().unwrap();
    assert_eq!(
        primary.approve(&id, &created).err().unwrap().code,
        "plan_stale"
    );
    let revised = author
        .revise(&id, draft("Segunda planificación"), &approved)
        .ok()
        .unwrap();
    let latest = author.show(&id, Version::Latest).ok().unwrap();
    assert_eq!(latest.content.body, "Segunda planificación");
    assert_eq!(latest.summary.state, State::RevisionPending);
    assert_eq!(latest.summary.origin, Some(secondary("writer")));
    let baseline = author.show(&id, Version::Approved).ok().unwrap();
    assert_eq!(baseline.content.body, "Primera planeación");
    assert_eq!(baseline.version, Version::Approved);
    assert_eq!(baseline.document_revision, created);
    assert_eq!(baseline.summary.revision, revised);
    assert_eq!(baseline.summary.approved_revision, Some(created));
    assert_eq!(latest.version, Version::Latest);
    assert_eq!(latest.document_revision, revised);
    assert_eq!(
        baseline.approved_by,
        Some(ProjectActor::Primary("lead".into()))
    );
    let db = ProjectKnowledge::open(&f.project).unwrap();
    assert_eq!(db.list_active(None, 64).unwrap().len(), 1);
    assert_eq!(
        db.search(&SearchQuery::parse("planificacion").unwrap())
            .unwrap()
            .len(),
        1
    );
    assert!(
        db.search(&SearchQuery::parse("planeacion").unwrap())
            .unwrap()
            .is_empty()
    );
    primary.approve(&id, &revised).ok().unwrap();
    assert_eq!(
        primary
            .show(&id, Version::Approved)
            .ok()
            .unwrap()
            .content
            .body,
        "Segunda planificación"
    );
    assert_eq!(
        primary.list(None, 1).ok().unwrap().items[0].state,
        State::Approved
    );
}

#[test]
fn separate_baseline_allows_two_full_sized_versions_and_retains_revision_on_noop() {
    let f = Fixture::new();
    let plan = f.plan(primary());
    let z = id("z-last");
    let a = id("a-first");
    let before = "界".repeat(200_000);
    let after = "語".repeat(200_000);
    let created = plan.create(&z, draft(&before)).ok().unwrap();
    let approved = plan.approve(&z, &created).ok().unwrap();
    assert_eq!(
        plan.revise(&z, draft(&before), &approved).ok().unwrap(),
        approved
    );
    assert_eq!(
        plan.revise(&z, draft(format!("{after}x")), &approved)
            .err()
            .unwrap()
            .code,
        "plan_invalid"
    );
    plan.revise(&z, draft(&after), &approved).ok().unwrap();
    plan.create(&a, draft("Other")).ok().unwrap();
    let first = plan.list(None, 1).ok().unwrap();
    assert_eq!(first.items[0].id, a);
    let second = plan.list(first.next_after.as_ref(), 1).ok().unwrap();
    assert_eq!(second.items[0].id, z);
    assert!(second.next_after.is_none());
    assert_eq!(
        plan.show(&z, Version::Approved).ok().unwrap().content.body,
        before
    );
    assert_eq!(
        plan.show(&z, Version::Latest).ok().unwrap().content.body,
        after
    );
    let other_project = f.home.join("other");
    fs::create_dir(&other_project).unwrap();
    assert!(
        Plan::new(&f.home, &other_project, primary(), allow)
            .list(None, 32)
            .ok()
            .unwrap()
            .items
            .is_empty()
    );
}

#[test]
fn progress_uses_only_active_linked_tasks_and_checks_scope_before_delivery() {
    let f = Fixture::new();
    let plan = f.plan(primary());
    let id = id("delivery");
    plan.create(&id, draft("Steps")).ok().unwrap();
    let db = ProjectKnowledge::open(&f.project).unwrap();
    let records = db.records();
    for (slug, linked, state) in [
        ("writing", "delivery", "in_progress"),
        ("checked", "delivery", "completed"),
        ("archived", "delivery", "completed"),
        ("elsewhere", "another", "pending"),
    ] {
        let key = Key::parse(&format!("task-{slug}")).unwrap();
        let row = serde_json::json!({
            "content": {"plan": linked, "state": state, "title": slug, "body": "Fixture"},
        });
        let revision = records.put(&key, &row.to_string(), None).unwrap();
        if slug == "archived" {
            db.archive(&key, &revision).unwrap();
        }
    }
    assert_eq!(
        plan.progress(&id).ok().unwrap(),
        Progress {
            in_progress: 1,
            completed: 1,
            ..Progress::default()
        }
    );
    let filtered = Plan::new(
        &f.home,
        &f.project,
        secondary("writer"),
        |access: Access<'_>| {
            if access == Access::ReadTask("writing") {
                return Err(Error::new("knowledge_record_hidden", "Not visible."));
            }
            Ok(())
        },
    );
    assert_eq!(
        filtered.progress(&id).ok().unwrap(),
        Progress {
            completed: 1,
            ..Progress::default()
        }
    );
    let restricted = Plan::new(
        &f.home,
        &f.project,
        secondary("writer"),
        |access: Access<'_>| {
            if access == Access::ReadTask("writing") {
                return Err(Error::new("fixture_denied", "Outside scope."));
            }
            Ok(())
        },
    );
    assert_eq!(
        restricted.progress(&id).err().unwrap().code,
        "fixture_denied"
    );
}

#[test]
fn revoked_approval_rolls_back_and_concurrent_approval_cannot_use_stale_draft() {
    let f = Fixture::new();
    let id = id("delivery");
    let plan = f.plan(primary());
    let created = plan.create(&id, draft("Draft")).ok().unwrap();
    let checks = Cell::new(0);
    let revoked = Plan::new(&f.home, &f.project, primary(), |access: Access<'_>| {
        if matches!(access, Access::Approve(..)) {
            checks.set(checks.get() + 1);
            if checks.get() == 4 {
                return Err(Error::new("fixture_revoked", "Revoked inside transaction."));
            }
        }
        Ok(())
    });
    assert_eq!(
        revoked.approve(&id, &created).err().unwrap().code,
        "fixture_revoked"
    );
    assert!(
        ProjectKnowledge::open(&f.project)
            .unwrap()
            .records()
            .get(&Key::parse("planbase-delivery").unwrap())
            .unwrap()
            .is_none()
    );
    assert_eq!(
        plan.show(&id, Version::Latest)
            .ok()
            .unwrap()
            .summary
            .revision,
        created
    );

    let gate = Barrier::new(2);
    std::thread::scope(|scope| {
        let approval = scope.spawn(|| {
            gate.wait();
            f.plan(primary()).approve(&id, &created)
        });
        let revision = scope.spawn(|| {
            gate.wait();
            f.plan(primary()).revise(&id, draft("Revision"), &created)
        });
        match (approval.join().unwrap(), revision.join().unwrap()) {
            (Ok(_), Err(error)) | (Err(error), Ok(_)) => assert_eq!(error.code, "plan_stale"),
            _ => panic!("exactly one operation must win"),
        }
    });
}

#[test]
fn active_quota_keeps_legacy_read_only_and_archive_hides_the_baseline() {
    let f = Fixture::new();
    let plan = f.plan(primary());
    let archived = id("archived");
    let created = plan
        .create(&archived, draft("Approved first"))
        .ok()
        .unwrap();
    let head = plan.approve(&archived, &created).ok().unwrap();
    let db = ProjectKnowledge::open(&f.project).unwrap();
    let records = db.records();
    records.atomic(|| {
        for i in 1..500 {
            let key = Key::parse(&format!("plan-legacy-{i}"))?;
            records.put(&key, r#"{"content":{"title":"Legacy","body":"Legacy content"},"updated_utc":"2026-12-01"}"#, None)?;
        }
        Ok(())
    }).unwrap();
    assert_eq!(
        plan.create(&id("new"), draft("New")).err().unwrap().code,
        "plan_limit"
    );
    let legacy = plan.show(&id("legacy-1"), Version::Latest).ok().unwrap();
    assert_eq!(legacy.summary.state, State::LegacyDraft);
    assert_eq!(
        plan.revise(
            &id("legacy-1"),
            draft("Overwrite"),
            &legacy.summary.revision
        )
        .err()
        .unwrap()
        .code,
        "plan_legacy"
    );
    db.archive(&Key::parse("plan-archived").unwrap(), &head)
        .unwrap();
    assert_eq!(
        plan.show(&archived, Version::Approved).err().unwrap().code,
        "plan_missing"
    );
    plan.create(&id("new"), draft("New")).ok().unwrap();
}
