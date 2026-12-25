use super::*;
use crate::project_model::Storyboard;
use crate::storyboard_jobs::TaskDirectory;
use image::{ImageFormat, Rgb, RgbImage};
use serde_json::json;
use std::collections::BTreeSet;
use std::sync::{Arc, Barrier};
use std::thread;
use zip::write::SimpleFileOptions;
use zip::{ZipArchive, ZipWriter};

fn png(color: u8) -> Vec<u8> {
    let mut cursor = Cursor::new(Vec::new());
    RgbImage::from_pixel(4, 5, Rgb([color, 200, 90]))
        .write_to(&mut cursor, ImageFormat::Png)
        .unwrap();
    cursor.into_inner()
}

fn draft(name: &str) -> StyleProfileDraft {
    StyleProfileDraft {
        name: name.into(),
        prompt: "柔和的粉彩\n保持纸纹。".into(),
        status: "validated-text-only".into(),
        preview: Some(png(4)),
        generator: Some(json!({
            "provider":"codex","model":"gpt-6.2-sol","effort":"max",
            "criticModel":"/private/raw/path","cli_version":"0.180.0-alpha.5",
            "secret":{"attachment":"raw-source.png"}
        })),
        validation: Some(json!({
            "score":85,"state":"validated-text-only","contentPass":true,
            "referenceAssisted":"passed","referenceAssistedScore":83.5,"referenceAssistedChecks":2,
            "textOnly":"passed","textOnlyContentPass":true,"textOnlyChecks":1,
            "dimensions":{"materials":4,"lines":3,"source":"/private/raw/path"},
            "condition":"textOnly","holdoutScore":1000,"referenceRecipe":["raw-source.png"],
            "rounds":[{"prompt":"identifying material"}],"report":"validation/report.json"
        })),
    }
}

fn write_zip(path: &Path, members: &[(&str, &[u8])]) {
    let mut archive = ZipWriter::new(File::create(path).unwrap());
    for (name, bytes) in members {
        archive
            .start_file(*name, SimpleFileOptions::default())
            .unwrap();
        archive.write_all(bytes).unwrap();
    }
    archive.finish().unwrap();
}

fn legacy_manifest(id: &str, preview: &str) -> Value {
    json!({
        "format":"storybook-style-profile","schemaVersion":1,"id":id,
        "name":"原型 · 保留名称","revision":3,"prompt":"prompt.md","preview":preview,
        "state":"pilot-passed-with-references","prototype":true,
        "generator":{"provider":"codex","model":"gpt-6.2-sol","effort":"high","cli_version":"0.180.0-alpha.5"},
        "references":[
            {"id":"reference-1","role":"generation-reference","path":"references/raw.png","sha256":package::digest(&png(1))},
            {"id":"reference-2","role":"held-out-evaluation-reference","path":"validation/references/heldout.png","sha256":package::digest(&png(2))}
        ],
        "validation":{
            "report":"validation/report.json","contactSheets":["validation/contact.png"],"referenceRecipe":["reference-1"],
            "score":87.5,"visualScore":86,"holdoutScore":82.5,"referenceAssisted":"pilot-passed",
            "textOnly":"single-scene exploratory","round":"a-refined-2","raw":{"secret":"original-house.png"}
        }
    })
}

fn member_names(path: &Path) -> BTreeSet<String> {
    fs::read_dir(path)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect()
}

fn zip_names(path: &Path) -> BTreeSet<String> {
    ZipArchive::new(File::open(path).unwrap())
        .unwrap()
        .file_names()
        .map(str::to_owned)
        .collect()
}

fn saved_names(with_preview: bool) -> BTreeSet<String> {
    if with_preview {
        [MANIFEST_FILE, PROMPT_FILE, "preview.png"]
            .map(str::to_owned)
            .into()
    } else {
        [MANIFEST_FILE, PROMPT_FILE].map(str::to_owned).into()
    }
}

#[test]
fn draft_persists_only_prompt_optional_sample_and_safe_metadata() {
    let temp = TaskDirectory::create().unwrap();
    let library = Library::open(temp.path().join("library")).unwrap();
    let profile = library
        .publish(Package::from_draft(draft("命名画风")).unwrap())
        .unwrap();
    let directory = library.directory(&profile.id).unwrap();
    assert_eq!(member_names(&directory), saved_names(true));
    let profile = library.load(&profile.id).unwrap();
    let detail = serde_json::to_value(profile.detail().unwrap()).unwrap();
    assert_eq!(detail["prompt"], "柔和的粉彩\n保持纸纹。");
    assert_eq!(detail["references"], json!([]));
    assert_eq!(detail["referenceCount"], 0);
    assert_eq!(detail["generationReferenceFilenames"], json!([]));
    assert_eq!(detail["validation"]["score"], 85);
    assert_eq!(detail["validation"]["referenceAssistedScore"], 83.5);
    assert_eq!(detail["validation"]["textOnlyChecks"], 1);
    assert_eq!(
        detail["validation"]["dimensions"],
        json!({"materials":4,"lines":3})
    );
    assert_eq!(detail["generator"]["cliVersion"], "0.180.0-alpha.5");
    let manifest = fs::read_to_string(directory.join(MANIFEST_FILE)).unwrap();
    for private in [
        "referenceRecipe",
        "raw-source.png",
        "identifying material",
        "/private/",
        "report",
        "holdoutScore",
    ] {
        assert!(!manifest.contains(private), "{private}");
    }
    assert_eq!(
        profile.asset("preview").unwrap(),
        format!("data:image/png;base64,{}", STANDARD.encode(png(4)))
    );
    assert!(profile.asset("reference-1").is_err());
}

#[test]
fn legacy_import_preserves_exact_prompt_and_sample_without_private_members() {
    let temp = TaskDirectory::create().unwrap();
    let id = Uuid::new_v4().to_string();
    let manifest = serde_json::to_vec(&legacy_manifest(&id, "preview.png")).unwrap();
    let prompt = "保留编码\r\n和尾部空格  \r\n".as_bytes();
    let source = temp.path().join("legacy.scstyle");
    write_zip(
        &source,
        &[
            (MANIFEST_FILE, &manifest),
            (PROMPT_FILE, prompt),
            ("preview.png", &png(4)),
            ("references/raw.png", &png(1)),
            ("validation/references/heldout.png", &png(2)),
            ("validation/contact.png", &png(9)),
            (
                "validation/report.json",
                br#"{"path":"/private/raw/image.png"}"#,
            ),
        ],
    );
    let untouched = fs::read(&source).unwrap();
    let library = Library::open(temp.path().join("library")).unwrap();
    let summary = library.import(&source).unwrap();
    assert_eq!(summary.id, id);
    assert_eq!(summary.name, "原型 · 保留名称");
    assert_eq!(summary.revision, 3);
    assert_eq!(summary.status, "pilot-passed-with-references");
    assert_eq!(summary.prompt_sha256, package::digest(prompt));
    let dir = library.directory(&id).unwrap();
    assert_eq!(member_names(&dir), saved_names(true));
    assert_eq!(fs::read(dir.join(PROMPT_FILE)).unwrap(), prompt);
    assert_eq!(fs::read(dir.join("preview.png")).unwrap(), png(4));
    assert_eq!(fs::read(&source).unwrap(), untouched);
    let detail = serde_json::to_value(library.load(&id).unwrap().detail().unwrap()).unwrap();
    assert_eq!(detail["validation"]["holdoutScore"], 82.5);
    assert_eq!(detail["validation"]["referenceAssisted"], "pilot-passed");
    assert!(detail["validation"].get("report").is_none());

    let portable = temp.path().join("portable.scstyle");
    let markdown = temp.path().join("style.md");
    library.export(&id, &portable).unwrap();
    library.export(&id, &markdown).unwrap();
    assert_eq!(zip_names(&portable), saved_names(true));
    assert_eq!(fs::read(&markdown).unwrap(), prompt);
    let exported = read_import_package(&portable).unwrap();
    assert_eq!(exported.prompt_bytes, prompt);
    assert_eq!(exported.preview_bytes.unwrap(), png(4));
}

#[test]
fn legacy_preview_aliases_or_missing_generated_preview_are_dropped() {
    let temp = TaskDirectory::create().unwrap();
    let library = Library::open(temp.path().join("library")).unwrap();
    for (case, declared_preview, included_preview, remove_reference_hash) in [
        ("declared-hash", "preview.png", Some(png(1)), false),
        ("observed-hash", "preview.png", Some(png(1)), true),
        ("contact-sheet", "preview.png", Some(png(9)), false),
        ("original-path", "references/raw.png", None, false),
        ("no-file", "preview.png", None, false),
    ] {
        let id = Uuid::new_v4().to_string();
        let mut manifest = legacy_manifest(&id, declared_preview);
        if remove_reference_hash {
            manifest["references"][0]
                .as_object_mut()
                .unwrap()
                .remove("sha256");
        }
        let manifest = serde_json::to_vec(&manifest).unwrap();
        let source_ref = png(1);
        let contact = png(9);
        let mut members: Vec<(&str, &[u8])> = vec![
            (MANIFEST_FILE, &manifest),
            (PROMPT_FILE, b"Prompt"),
            ("references/raw.png", &source_ref),
            ("validation/contact.png", &contact),
        ];
        if let Some(bytes) = included_preview.as_deref() {
            members.push(("preview.png", bytes));
        }
        let path = temp.path().join(format!("{case}.scstyle"));
        write_zip(&path, &members);
        let summary = library.import(&path).unwrap();
        assert!(!summary.preview_available, "{case}");
        assert_eq!(
            member_names(&library.directory(&id).unwrap()),
            saved_names(false)
        );
    }
}

#[test]
fn library_open_migrates_legacy_id_in_place_and_resumes_after_manifest_replacement() {
    let temp = TaskDirectory::create().unwrap();
    let root = temp.path().join("library");
    let id = Uuid::new_v4().to_string();
    let directory = root.join("profiles").join(&id);
    let references = directory.join("references");
    let holdouts = directory.join("validation/references");
    fs::create_dir_all(&references).unwrap();
    fs::create_dir_all(&holdouts).unwrap();
    let prompt = "准确的提示词\r\n";
    fs::write(directory.join(PROMPT_FILE), prompt).unwrap();
    fs::write(directory.join("preview.png"), png(4)).unwrap();
    fs::write(references.join("raw.png"), png(1)).unwrap();
    fs::write(holdouts.join("heldout.png"), png(2)).unwrap();
    fs::write(directory.join("validation/contact.png"), png(9)).unwrap();
    fs::write(
        directory.join("validation/report.json"),
        br#"{"private":"path"}"#,
    )
    .unwrap();
    fs::write(
        directory.join(MANIFEST_FILE),
        serde_json::to_vec(&legacy_manifest(&id, "preview.png")).unwrap(),
    )
    .unwrap();
    let untouched = temp.path().join("project-reference.png");
    fs::write(&untouched, png(7)).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&untouched, references.join("external.png")).unwrap();

    let library = Library::open(root.clone()).unwrap();
    assert_eq!(library.list().unwrap()[0].id, id);
    assert_eq!(library.load(&id).unwrap().prompt, prompt);
    assert_eq!(member_names(&directory), saved_names(true));
    assert_eq!(fs::read(directory.join("preview.png")).unwrap(), png(4));
    assert_eq!(fs::read(&untouched).unwrap(), png(7));
    let safe_manifest = fs::read(directory.join(MANIFEST_FILE)).unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&safe_manifest).unwrap()["schemaVersion"],
        2
    );
    drop(library);

    // Simulate interruption just after atomic publication of a v2 manifest.
    fs::create_dir_all(&holdouts).unwrap();
    fs::write(holdouts.join("heldout.png"), png(2)).unwrap();
    fs::create_dir_all(&references).unwrap();
    fs::write(references.join("raw.png"), png(1)).unwrap();
    let reopened = Library::open(root).unwrap();
    assert_eq!(member_names(&directory), saved_names(true));
    assert_eq!(
        fs::read(directory.join(MANIFEST_FILE)).unwrap(),
        safe_manifest
    );
    assert!(reopened.load(&id).unwrap().asset("preview").is_ok());
    assert_eq!(fs::read(untouched).unwrap(), png(7));
}

#[test]
fn markdown_and_current_book_save_only_meaningful_prompt() {
    let temp = TaskDirectory::create().unwrap();
    let library = Library::open(temp.path().join("library")).unwrap();
    let source = temp.path().join("水彩.md");
    fs::write(&source, "\u{feff}# 油画\n\n用暖色。\n").unwrap();
    let summary = library.import(&source).unwrap();
    assert_eq!(summary.name, "水彩");
    assert_eq!(summary.status, "text-only");
    assert_eq!(
        library.load(&summary.id).unwrap().prompt,
        "# 油画\n\n用暖色。\n"
    );
    fs::write(&source, "　 \n").unwrap();
    assert!(library.import(&source).is_err());

    let mut state = ProjectState {
        storyboard: Some(Storyboard {
            references: vec!["absent-source-reference.png".into()],
            ..Default::default()
        }),
        ..ProjectState::default()
    };
    assert!(
        matches!(capture_book_style(&state, "Blank".into()), Err(error) if error == "STYLE_PROFILE_EMPTY")
    );
    state.storyboard.as_mut().unwrap().style = "Book prompt exactly\n".into();
    let captured = capture_book_style(&state, "Saved from book".into()).unwrap();
    let summary = library
        .publish(Package::from_draft(captured).unwrap())
        .unwrap();
    assert_eq!(
        member_names(&library.directory(&summary.id).unwrap()),
        saved_names(false)
    );
    assert_eq!(
        library.load(&summary.id).unwrap().prompt,
        "Book prompt exactly\n"
    );
}

#[test]
fn profile_export_remains_independent_after_removal_and_detects_preview_tampering() {
    let temp = TaskDirectory::create().unwrap();
    let root = temp.path().join("library");
    let export = temp.path().join("captured.scstyle");
    let (id, snapshot, asset) = {
        let library = Library::open(root.clone()).unwrap();
        let summary = library
            .publish(Package::from_draft(draft("Captured")).unwrap())
            .unwrap();
        let profile = library.load(&summary.id).unwrap();
        let preview = profile.directory.join("preview.png");
        fs::write(&preview, png(8)).unwrap();
        assert_eq!(
            profile.asset("preview").unwrap_err(),
            "STYLE_PROFILE_HASH_MISMATCH"
        );
        assert!(library.export(&summary.id, &export).is_err());
        assert!(!export.exists());
        fs::write(preview, png(4)).unwrap();
        let snapshot = library.capture_export(&summary.id, &export).unwrap();
        (
            summary.id,
            snapshot,
            profile.capture_asset("preview").unwrap(),
        )
    };
    Library::open(root).unwrap().remove(&id).unwrap();
    snapshot.write().unwrap();
    assert!(asset.data_url().is_ok());
    assert_eq!(zip_names(&export), saved_names(true));
}

#[test]
fn preset_application_reads_only_the_verified_generated_preview() {
    let temp = TaskDirectory::create().unwrap();
    let root = temp.path().join("library");
    let (prompt, sample, text_only_sample) = {
        let library = Library::open(root.clone()).unwrap();
        let generated = library
            .publish(Package::from_draft(draft("Generated")).unwrap())
            .unwrap();
        let mut text_only = draft("Text only");
        text_only.preview = None;
        text_only.status = "text-only".into();
        let text_only = library
            .publish(Package::from_draft(text_only).unwrap())
            .unwrap();

        let profile = library.load(&generated.id).unwrap();
        let directory = profile.directory.clone();
        let (prompt, sample) = profile.capture_for_apply().unwrap();
        assert!(sample.is_some());
        let (_, no_sample) = library
            .load(&text_only.id)
            .unwrap()
            .capture_for_apply()
            .unwrap();

        fs::write(directory.join("preview.png"), png(8)).unwrap();
        let (_, corrupt) = library
            .load(&generated.id)
            .unwrap()
            .capture_for_apply()
            .unwrap();
        assert_eq!(
            corrupt.unwrap().verified().err().unwrap(),
            "STYLE_PROFILE_HASH_MISMATCH"
        );
        (prompt, sample.unwrap(), no_sample)
    };
    std::fs::remove_dir_all(root).unwrap();
    assert_eq!(prompt, "柔和的粉彩\n保持纸纹。");
    assert!(text_only_sample.is_none());
    assert_eq!(sample.verified().unwrap().into_image().bytes, png(4));
}

#[test]
fn concurrent_imports_preserve_independent_presets_and_recovery_discards_only_staging() {
    let temp = TaskDirectory::create().unwrap();
    let root = temp.path().join("library");
    let source = temp.path().join("shared.scstyle");
    Package::from_draft(draft("Shared"))
        .unwrap()
        .write_archive(&mut File::create(&source).unwrap())
        .unwrap();
    let gate = Arc::new(Barrier::new(4));
    let workers: Vec<_> = (0..3)
        .map(|_| {
            let root = root.clone();
            let source = source.clone();
            let gate = gate.clone();
            thread::spawn(move || {
                gate.wait();
                let package = read_import_package(&source).unwrap();
                Library::open(root).unwrap().publish(package).unwrap().id
            })
        })
        .collect();
    gate.wait();
    let ids: BTreeSet<_> = workers
        .into_iter()
        .map(|worker| worker.join().unwrap())
        .collect();
    assert_eq!(ids.len(), 3);
    let library = Library::open(root.clone()).unwrap();
    let staging = library
        .profiles
        .join(format!(".pending-{}", Uuid::new_v4()));
    fs::create_dir_all(staging.join("references")).unwrap();
    fs::write(staging.join("references/private.png"), png(1)).unwrap();
    drop(library);
    assert_eq!(Library::open(root).unwrap().list().unwrap().len(), 3);
    assert!(!staging.exists());
}

#[test]
fn rejects_unsafe_zip_paths_and_symlinks_without_touching_sources() {
    let temp = TaskDirectory::create().unwrap();
    let id = Uuid::new_v4().to_string();
    let manifest = serde_json::to_vec(&legacy_manifest(&id, "preview.png")).unwrap();
    let source = temp.path().join("unsafe.scstyle");
    write_zip(
        &source,
        &[
            (MANIFEST_FILE, &manifest),
            (PROMPT_FILE, b"Safe"),
            ("../escape.png", &png(1)),
        ],
    );
    let library = Library::open(temp.path().join("library")).unwrap();
    assert!(library.import(&source).is_err());
    assert!(!temp.path().join("escape.png").exists());
    let mut archive = ZipWriter::new(File::create(&source).unwrap());
    archive
        .add_symlink(
            "references/link.png",
            "/private/other.png",
            SimpleFileOptions::default(),
        )
        .unwrap();
    archive.finish().unwrap();
    assert!(library.import(&source).is_err());
    assert!(library.list().unwrap().is_empty());
}

#[test]
#[ignore = "provide one or more .scstyle archives in STORYBOOK_STYLE_ARCHIVE_SMOKE"]
fn external_style_archives_roundtrip() {
    let inputs = std::env::var_os("STORYBOOK_STYLE_ARCHIVE_SMOKE").unwrap();
    let temp = TaskDirectory::create().unwrap();
    let library = Library::open(temp.path().join("library")).unwrap();
    for (index, input) in std::env::split_paths(&inputs).enumerate() {
        let mut original = ZipArchive::new(File::open(&input).unwrap()).unwrap();
        let manifest: Value = serde_json::from_slice(
            &package::read_bounded(original.by_name(MANIFEST_FILE).unwrap(), MAX_METADATA_BYTES)
                .unwrap(),
        )
        .unwrap();
        let raw_prompt =
            package::read_bounded(original.by_name(PROMPT_FILE).unwrap(), MAX_PROMPT_BYTES)
                .unwrap();
        let preview = manifest["preview"].as_str().unwrap();
        let raw_preview =
            package::read_bounded(original.by_name(preview).unwrap(), MAX_FILE_BYTES).unwrap();
        let summary = library.import(&input).unwrap();
        assert_eq!(summary.id, manifest["id"].as_str().unwrap());
        assert_eq!(summary.name, manifest["name"].as_str().unwrap());
        assert_eq!(summary.status, manifest["state"].as_str().unwrap());
        assert_eq!(summary.reference_count, 0);
        let directory = library.directory(&summary.id).unwrap();
        assert_eq!(
            member_names(&directory),
            [MANIFEST_FILE, PROMPT_FILE, preview]
                .map(str::to_owned)
                .into()
        );
        assert_eq!(fs::read(directory.join(PROMPT_FILE)).unwrap(), raw_prompt);
        assert_eq!(fs::read(directory.join(preview)).unwrap(), raw_preview);
        let portable = temp.path().join(format!("style-{index}.scstyle"));
        let markdown = temp.path().join(format!("style-{index}.md"));
        library.export(&summary.id, &portable).unwrap();
        library.export(&summary.id, &markdown).unwrap();
        assert_eq!(zip_names(&portable), member_names(&directory));
        assert_eq!(fs::read(markdown).unwrap(), raw_prompt);
    }
}
