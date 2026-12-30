use super::*;
use crate::project_model::{ProjectLanguage, Storyboard};
use crate::storyboard_jobs::TaskDirectory;

fn simple_book(revision: &str) -> ProjectState {
    ProjectState {
        project_name: "History book".into(),
        last_modified: revision.into(),
        visible_images: vec!["cover.png".into(), "one.png".into(), "two.png".into()],
        storyboard: Some(Storyboard { page_ids: vec!["cover".into(), "one".into(), "two".into()], ..Default::default() }),
        default_language: Some("en".into()),
        print_settings: crate::project_model::PrintSettings { has_back_cover: false, ..Default::default() },
        languages: [
            ("en".into(), ProjectLanguage {
                script: "[Cover]\nA book\n\n[1]\nEarlier one\n\n[1.2]\nAnother box\n\n[2]\nPrivate page two".into(),
                ..Default::default()
            }),
            ("zh-CN".into(), ProjectLanguage {
                script: "[Cover]\n一本书\n\n[1]\n前一版\n\n[2]\n另一页".into(),
                ..Default::default()
            }),
        ].into(),
        ..Default::default()
    }
}

fn assets(workspace: &Path) {
    fs::write(workspace.join("cover.png"), b"cover artwork").unwrap();
    fs::write(workspace.join("one.png"), b"previous page one artwork").unwrap();
    fs::write(workspace.join("two.png"), b"page two artwork").unwrap();
}

#[test]
fn artwork_swap_is_one_history_record_for_both_page_ids_after_reopen() {
    let root = TaskDirectory::create().unwrap();
    let workspace = root.path().join("workspace");
    let local = root.path().join("local");
    let archive = root.path().join("book.scproj");
    fs::create_dir_all(&workspace).unwrap();
    assets(&workspace);
    let before = simple_book("before");
    let mut after = before.clone();
    after.last_modified = "after".into();
    after.visible_images.swap(1, 2);
    let transfer = serde_json::from_value(serde_json::json!({
        "mode":"swap", "from":{"pageId":"one"}, "to":{"pageId":"two"}
    }))
    .unwrap();
    let mut history =
        VersionHistory::open_with_root(local.clone(), workspace.clone(), Some(&archive)).unwrap();
    let id = history
        .record(&before, &after, None, Some(transfer))
        .unwrap()
        .unwrap();
    drop(history);
    let mut reopened = VersionHistory::open_with_root(local, workspace, Some(&archive)).unwrap();
    let entries = reopened.list().unwrap();
    assert_eq!(entries.len(), 1);
    for page_id in ["one", "two"] {
        assert!(entries[0]
            .changes
            .iter()
            .any(|change| change.page_id == page_id && change.content_changed));
        let version = reopened.preview(id, Some(page_id), None, true).unwrap();
        assert!(version.missing_assets.is_empty());
        assert!(version.state.languages["en"].script.contains("Earlier one"));
    }
    assert_eq!(
        serde_json::to_value(&entries[0]).unwrap()["artworkTransfer"]["mode"],
        "swap"
    );
}

#[test]
fn structure_keeps_the_before_page_ids_and_index_metadata() {
    let mut before = simple_book("before");
    let mut after = simple_book("after");
    after.storyboard.as_mut().unwrap().page_ids.swap(1, 2);
    after.visible_images.swap(1, 2);
    after.languages.get_mut("en").unwrap().script =
        "[Cover]\nA book\n\n[1]\nPrivate page two\n\n[2]\nEarlier one\n\n[2.2]\nAnother box".into();
    after.languages.get_mut("zh-CN").unwrap().script =
        "[Cover]\n一本书\n\n[1]\n另一页\n\n[2]\n前一版".into();
    let (kind, changes) = snapshot::changes(&before, &after).unwrap();
    assert!(matches!(kind, VersionKind::Structure));
    let one = changes
        .iter()
        .find(|change| change.page_id == "one")
        .unwrap();
    assert_eq!(
        (one.before, one.after, one.content_changed),
        (Some(1), Some(2), false)
    );
    before = after.clone();
    after.last_modified = "raw".into();
    after.storyboard.as_mut().unwrap().page_ids.remove(2);
    after.visible_images.remove(2);
    assert!(snapshot::changes(&before, &after)
        .unwrap()
        .1
        .iter()
        .any(|change| {
            change.page_id == "one" && change.before == Some(2) && change.after.is_none()
        }));
}

#[test]
fn same_path_reopens_local_history_and_portable_page_pins_travel_without_other_pages() {
    let root = TaskDirectory::create().unwrap();
    let first = root.path().join("first");
    let second = root.path().join("second");
    let other_location = root.path().join("copied");
    let archive = root.path().join("book.scproj");
    let local = root.path().join("local");
    fs::create_dir_all(&first).unwrap();
    assets(&first);
    let before = simple_book("before");
    let mut after = before.clone();
    after.last_modified = "after".into();
    after.visible_images[1] = "replacement.png".into();
    fs::write(first.join("replacement.png"), b"new artwork").unwrap();
    let mut history =
        VersionHistory::open_with_root(local.clone(), first.clone(), Some(&archive)).unwrap();
    history.set_limit(1024).unwrap();
    assert!(history.set_limit(200).is_err());
    project_storage::save_revision(
        &first,
        &after,
        Some((&mut history, &before, Some(VersionKind::Raw), None)),
    )
    .unwrap();
    let revisions = history.list().unwrap();
    let auto = revisions[0].id;
    assert!(matches!(revisions[0].kind, VersionKind::Raw));
    let pin = history
        .pin(
            Some(auto),
            Some("one".into()),
            "Page one before redraw".into(),
        )
        .unwrap();
    let pinned = history.preview(pin.id, Some("one"), None, true).unwrap();
    assert!(pinned.state.languages["en"].script.contains("Earlier one"));
    assert!(pinned.state.languages["en"].script.contains("Another box"));
    assert!(!pinned.state.languages["en"]
        .script
        .contains("Private page two"));
    assert_eq!(pinned.state.visible_images[2], "blank://two");
    project_archive::write(&first, archive.to_str().unwrap(), None, |_, _| {}).unwrap();
    project_archive::extract(archive.to_str().unwrap(), &second).unwrap();
    let mut reopened =
        VersionHistory::open_with_root(local.clone(), second, Some(&archive)).unwrap();
    assert_eq!(reopened.limit_mib, 1024);
    assert_eq!(reopened.list().unwrap().len(), 2);
    assert_eq!(
        reopened
            .preview(auto, Some("one"), None, true)
            .unwrap()
            .state
            .visible_images[1],
        "one.png"
    );
    assert_eq!(
        reopened
            .preview(pin.id, Some("one"), None, true)
            .unwrap()
            .state
            .visible_images[1],
        "one.png"
    );
    assert_eq!(
        project_storage::load_state(&reopened.workspace)
            .unwrap()
            .visible_images[1],
        "replacement.png"
    );

    let copied = root.path().join("other-book.scproj");
    fs::copy(&archive, &copied).unwrap();
    project_archive::extract(copied.to_str().unwrap(), &other_location).unwrap();
    let mut portable =
        VersionHistory::open_with_root(local, other_location, Some(&copied)).unwrap();
    assert_eq!(portable.limit_mib, 1024);
    assert_eq!(portable.list().unwrap()[0].id, pin.id);
    assert_eq!(portable.list().unwrap().len(), 1);
    assert_eq!(
        fs::read(portable.workspace.join("one.png")).unwrap(),
        b"previous page one artwork"
    );
    assert!(portable.preview(pin.id, Some("two"), None, true).is_err());
    assert!(!portable.workspace.join(PORTABLE_DIR).join("auto").exists());

    let exported = root.path().join("historical.scproj");
    reopened.export(auto, &exported).unwrap();
    let exported_workspace = root.path().join("exported");
    project_archive::extract(exported.to_str().unwrap(), &exported_workspace).unwrap();
    let restored = project_storage::load_state(&exported_workspace).unwrap();
    assert_eq!(
        restored.languages["zh-CN"].script,
        before.languages["zh-CN"].script
    );
    assert_eq!(
        fs::read(exported_workspace.join(&restored.visible_images[1])).unwrap(),
        b"previous page one artwork"
    );
}

#[test]
fn expiry_and_budget_keep_pins_and_shared_assets_intact() {
    let root = TaskDirectory::create().unwrap();
    let workspace = root.path().join("work");
    fs::create_dir_all(&workspace).unwrap();
    assets(&workspace);
    let local = root.path().join("local");
    let mut store = VersionHistory::open_with_root(local, workspace.clone(), None).unwrap();
    let mut state = simple_book("1");
    project_storage::save_state(&workspace, &state).unwrap();
    let pinned = store.pin(None, None, "Milestone".into()).unwrap();
    for revision in 2..=3 {
        let before = state.clone();
        state.last_modified = revision.to_string();
        store.record(&before, &state, None, None).unwrap();
    }
    let objects = store.local_dir().join("objects");
    assert_eq!(fs::read_dir(&objects).unwrap().count(), 3);
    let before_expiry = store.list().unwrap();
    assert_eq!(before_expiry.len(), 3);
    store.prune(Utc::now().timestamp_millis(), 1).unwrap();
    assert_eq!(store.list().unwrap().len(), 2);
    assert_eq!(fs::read_dir(&objects).unwrap().count(), 3);
    store
        .prune(
            Utc::now().timestamp_millis() + RETENTION_MS + 1,
            u64::from(DEFAULT_LIMIT_MIB) * MIB,
        )
        .unwrap();
    assert_eq!(fs::read_dir(&objects).unwrap().count(), 0);
    assert_eq!(store.list().unwrap()[0].id, pinned.id);
    assert!(store.preview(pinned.id, Some("one"), None, true).is_ok());
}

#[test]
fn history_capture_preserves_previous_bytes_and_drops_failed_writes() {
    let root = TaskDirectory::create().unwrap();
    let workspace = root.path().join("work");
    fs::create_dir_all(&workspace).unwrap();
    assets(&workspace);
    let mut history =
        VersionHistory::open_with_root(root.path().join("local"), workspace.clone(), None).unwrap();
    let before = simple_book("1");
    let after = simple_book("2");
    let id = history
        .record(&before, &after, None, None)
        .unwrap()
        .unwrap();
    fs::write(workspace.join("one.png"), b"overwritten old filename").unwrap();
    let recovered = history.preview(id, Some("one"), None, true).unwrap();
    assert_ne!(recovered.state.visible_images[1], "one.png");
    assert_eq!(
        fs::read(workspace.join(&recovered.state.visible_images[1])).unwrap(),
        b"previous page one artwork"
    );

    fs::create_dir(workspace.join(project_storage::PROJECT_STATE_FILENAME)).unwrap();
    assert!(project_storage::save_revision(
        &workspace,
        &after,
        Some((&mut history, &before, None, None))
    )
    .is_err());
    assert_eq!(history.list().unwrap().len(), 1);
}
