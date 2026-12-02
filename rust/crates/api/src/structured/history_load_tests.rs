use super::*;
use serde_json::json;

fn manager(data: &Path) -> StructuredSessionManager {
    StructuredSessionManager::new(AppConfig {
        data_dir: data.into(),
        ..Default::default()
    })
}

fn sid(number: u128) -> String {
    format!("ss-{}", Uuid::from_u128(number))
}

fn user_dir(data: &Path) -> PathBuf {
    structured_user_dir(
        &AppConfig {
            data_dir: data.into(),
            ..Default::default()
        },
        "owner",
    )
}

async fn chat(manager: &StructuredSessionManager, workspace: &Path) -> StructuredSessionSnapshot {
    manager
        .create_session(
            "owner",
            workspace.to_str().unwrap(),
            Some("claude"),
            None,
            None,
        )
        .await
        .unwrap()
}

fn message(seq: i64, role: &str, content: &str) -> StructuredSessionEvent {
    StructuredSessionEvent::MessageCompleted {
        ts: seq,
        seq,
        turn_id: None,
        message_id: None,
        role: role.into(),
        content: content.into(),
    }
}

fn quarantined_names(data: &Path) -> Vec<String> {
    let folder = user_dir(data).join("quarantine");
    let mut names: Vec<_> = fs::read_dir(folder)
        .map(|entries| {
            entries
                .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default();
    names.sort();
    names
}

async fn notice(manager: &StructuredSessionManager) -> serde_json::Value {
    let rows = manager.list_inventory("owner").await.unwrap();
    serde_json::to_value(rows).unwrap()
}

#[cfg(unix)]
fn private_file(path: &Path, bytes: &[u8]) {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .unwrap();
    file.write_all(bytes).unwrap();
}

/// A snapshot that needs no recovery, so loading it should leave its file alone.
fn quiet_snapshot(id: &str, events: Vec<StructuredSessionEvent>) -> StructuredSessionSnapshot {
    StructuredSessionSnapshot {
        extra_folders: Vec::new(),
        id: id.into(),
        title: "Saved".into(),
        cwd: "/tmp".into(),
        provider: "claude".into(),
        runtime: None,
        reasoning: None,
        service_tier: None,
        access_mode: None,
        model: None,
        status: Some("idle".into()),
        created_at: "2026-01-01T00:00:00Z".into(),
        updated_at: "2026-01-01T00:00:00Z".into(),
        thread: Some(default_structured_thread(
            Some("/tmp".into()),
            "2026-01-01T00:00:00Z",
        )),
        events,
    }
}

#[cfg(unix)]
fn write_quiet(data: &Path, id: &str, events: Vec<StructuredSessionEvent>, age_seconds: u64) {
    let directory = user_dir(data);
    fs::create_dir_all(&directory).unwrap();
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).unwrap();
    let bytes = storage::encode_checkpoint("owner", &quiet_snapshot(id, events), None).unwrap();
    let path = directory.join(format!("{id}.json"));
    private_file(&path, &bytes);
    let when = std::time::SystemTime::UNIX_EPOCH
        + std::time::Duration::from_secs(1_700_000_000 + age_seconds);
    fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(when)
        .unwrap();
}

#[tokio::test]
async fn an_invalid_file_is_set_aside_and_the_other_conversations_still_load() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let first = manager(data.path());
    let good = chat(&first, workspace.path()).await;
    let garbage = chat(&first, workspace.path()).await;
    let directory = user_dir(data.path());
    fs::write(directory.join(format!("{}.json", garbage.id)), b"garbage").unwrap();

    let second = manager(data.path());
    let inventory = notice(&second).await;
    assert_eq!(
        (
            inventory
                .as_array()
                .unwrap()
                .iter()
                .map(|row| row["id"].clone())
                .collect::<Vec<_>>(),
            inventory[0]["historyNotice"].clone(),
            directory.join(format!("{}.json", garbage.id)).exists(),
            quarantined_names(data.path())
                .iter()
                .map(|name| name.starts_with(&format!("{}.json.", garbage.id)))
                .collect::<Vec<_>>(),
        ),
        (
            vec![json!(good.id)],
            json!({"quarantined": 1, "archived": 0, "unreadable": 0}),
            false,
            vec![true],
        )
    );
}

#[tokio::test]
async fn every_kind_of_unreadable_file_is_quarantined_without_touching_what_a_symlink_points_at() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let first = manager(data.path());
    let good = chat(&first, workspace.path()).await;
    let other = chat(&first, workspace.path()).await;
    let directory = user_dir(data.path());

    fs::write(directory.join("ss-empty.json"), b"").unwrap();
    let wrong_name = directory.join("ss-renamed.json");
    fs::copy(directory.join(format!("{}.json", other.id)), &wrong_name).unwrap();
    fs::remove_file(directory.join(format!("{}.json", other.id))).unwrap();
    let oversized = directory.join("ss-oversized.json");
    fs::write(&oversized, vec![b'x'; MAX_STRUCTURED_FILE_BYTES + 1]).unwrap();
    let secret = outside.path().join("secret.txt");
    fs::write(&secret, b"secret").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&secret, directory.join("ss-link.json")).unwrap();

    let second = manager(data.path());
    let inventory = notice(&second).await;
    let expected = if cfg!(unix) { 4 } else { 3 };
    assert_eq!(
        (
            inventory
                .as_array()
                .unwrap()
                .iter()
                .map(|row| row["id"].clone())
                .collect::<Vec<_>>(),
            inventory[0]["historyNotice"]["quarantined"].clone(),
            quarantined_names(data.path()).len(),
            fs::read(&secret).unwrap(),
        ),
        (
            vec![json!(good.id)],
            json!(expected),
            expected,
            b"secret".to_vec()
        )
    );
}

#[tokio::test]
async fn a_set_aside_conversation_does_not_make_every_later_request_rescan() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let first = manager(data.path());
    chat(&first, workspace.path()).await;
    fs::write(user_dir(data.path()).join("ss-bad.json"), b"{").unwrap();

    let second = manager(data.path());
    notice(&second).await;
    fs::write(user_dir(data.path()).join("ss-later-bad.json"), b"{").unwrap();
    notice(&second).await;
    assert_eq!(
        (
            second.inner.loaded_owners.lock().await.contains("owner"),
            quarantined_names(data.path()).len(),
            user_dir(data.path()).join("ss-later-bad.json").exists(),
        ),
        (true, 1, true)
    );
}

#[tokio::test]
async fn a_symlinked_history_folder_still_fails_the_whole_load() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let elsewhere = tempfile::tempdir().unwrap();
    let first = manager(data.path());
    chat(&first, workspace.path()).await;
    let directory = user_dir(data.path());
    fs::rename(&directory, elsewhere.path().join("moved")).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(elsewhere.path().join("moved"), &directory).unwrap();
    #[cfg(unix)]
    assert!(manager(data.path()).list_sessions("owner").await.is_err());
}

#[cfg(unix)]
#[tokio::test]
async fn only_the_newest_files_load_and_older_ones_stay_on_disk_untouched() {
    let data = tempfile::tempdir().unwrap();
    let total = history_load::MAX_LOADED_SESSION_FILES + 3;
    for index in 0..total {
        write_quiet(data.path(), &sid(index as u128), vec![], index as u64);
    }
    let directory = user_dir(data.path());
    let archived: Vec<_> = (0..3)
        .map(|index| {
            let path = directory.join(format!("{}.json", sid(index as u128)));
            (
                fs::read(&path).unwrap(),
                fs::metadata(&path).unwrap().modified().unwrap(),
            )
        })
        .collect();

    let loaded = manager(data.path());
    let inventory = notice(&loaded).await;
    let after: Vec<_> = (0..3)
        .map(|index| {
            let path = directory.join(format!("{}.json", sid(index as u128)));
            (
                fs::read(&path).unwrap(),
                fs::metadata(&path).unwrap().modified().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        (
            inventory.as_array().unwrap().len(),
            inventory[0]["historyNotice"].clone(),
            after == archived,
            directory.join("quarantine").exists(),
        ),
        (
            history_load::MAX_LOADED_SESSION_FILES,
            json!({"quarantined": 0, "archived": 3, "unreadable": 0}),
            true,
            false,
        )
    );
}

#[cfg(unix)]
#[tokio::test]
async fn a_file_that_needs_no_recovery_is_not_rewritten_and_still_takes_appends() {
    use std::os::unix::fs::MetadataExt;
    let data = tempfile::tempdir().unwrap();
    let quiet = sid(1001);
    write_quiet(
        data.path(),
        &quiet,
        vec![message(1, "user", "Hello"), message(2, "assistant", "Hi")],
        0,
    );
    let path = user_dir(data.path()).join(format!("{quiet}.json"));
    let before = (
        fs::read(&path).unwrap(),
        fs::metadata(&path).unwrap().ino(),
        fs::metadata(&path).unwrap().modified().unwrap(),
    );

    let second = manager(data.path());
    assert_eq!(second.list_sessions("owner").await.unwrap().len(), 1);
    let unchanged = (
        fs::read(&path).unwrap(),
        fs::metadata(&path).unwrap().ino(),
        fs::metadata(&path).unwrap().modified().unwrap(),
    );
    second
        .record_event("owner", &quiet, message(3, "user", "More"))
        .await
        .unwrap();

    let third = manager(data.path());
    let events = third
        .get_session("owner", &quiet)
        .await
        .unwrap()
        .unwrap()
        .events;
    assert_eq!(
        (unchanged == before, events.len(), events.last().cloned()),
        (true, 3, Some(message(3, "user", "More")))
    );
}

#[cfg(unix)]
#[tokio::test]
async fn a_file_with_an_open_turn_is_rewritten_with_its_recovery() {
    let data = tempfile::tempdir().unwrap();
    let open = sid(1002);
    write_quiet(
        data.path(),
        &open,
        vec![
            message(1, "user", "Hello"),
            StructuredSessionEvent::SessionStarted {
                ts: 2,
                seq: 2,
                session_id: "cli-1".into(),
                provider: "claude".into(),
            },
        ],
        0,
    );
    let path = user_dir(data.path()).join(format!("{open}.json"));
    let before = fs::read(&path).unwrap();

    let events = manager(data.path())
        .get_session("owner", &open)
        .await
        .unwrap()
        .unwrap()
        .events;
    let stored = storage::decode(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(
        (
            events.len(),
            stored.snapshot.events.len(),
            fs::read(&path).unwrap() != before
        ),
        (3, 3, true)
    );
}

#[cfg(unix)]
#[tokio::test]
async fn a_world_readable_file_is_rewritten_so_it_can_take_appends() {
    use std::os::unix::fs::PermissionsExt;
    let data = tempfile::tempdir().unwrap();
    let mode = sid(1003);
    write_quiet(data.path(), &mode, vec![message(1, "user", "Hello")], 0);
    let path = user_dir(data.path()).join(format!("{mode}.json"));
    fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();

    let second = manager(data.path());
    second.list_sessions("owner").await.unwrap();
    second
        .record_event("owner", &mode, message(2, "assistant", "Hi"))
        .await
        .unwrap();
    assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o077, 0);
}

#[cfg(unix)]
#[tokio::test]
async fn a_file_from_a_newer_version_is_left_in_place_not_set_aside() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let first = manager(data.path());
    let good = chat(&first, workspace.path()).await;
    let future = user_dir(data.path()).join("ss-future.json");
    fs::write(
        &future,
        format!(
            "{}\n",
            json!({"version": 3, "ownerId": "owner", "snapshot": {}})
        ),
    )
    .unwrap();

    let inventory = notice(&manager(data.path())).await;
    assert_eq!(
        (
            inventory[0]["id"].clone(),
            inventory[0]["historyNotice"].clone(),
            future.exists(),
            quarantined_names(data.path()),
        ),
        (
            json!(good.id),
            json!({"quarantined": 0, "archived": 0, "unreadable": 1}),
            true,
            Vec::<String>::new(),
        )
    );
}

fn old_snapshot(id: &str, events: serde_json::Value) -> serde_json::Value {
    json!({
        "id": id, "title": "Old chat", "cwd": "/tmp", "provider": "claude", "status": "idle",
        "createdAt": "2025-01-01T00:00:00Z", "updatedAt": "2025-01-01T00:00:00Z",
        "thread": {"topicAutoGenerated": false, "pinned": false, "archived": false,
                   "projectPath": "/tmp", "lastActivityAt": "2025-01-01T00:00:00Z"},
        "events": events,
    })
}

fn old_delta(seq: i64, text: &str) -> serde_json::Value {
    json!({"type": "message_delta", "ts": seq, "seq": seq, "role": "assistant", "content": text})
}

#[cfg(unix)]
#[tokio::test]
async fn old_version_1_version_2_and_journal_files_load_exactly_as_written() {
    use std::os::unix::fs::PermissionsExt;
    let data = tempfile::tempdir().unwrap();
    let directory = user_dir(data.path());
    fs::create_dir_all(&directory).unwrap();
    fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).unwrap();
    let hello =
        json!({"type": "message_completed", "ts": 1, "seq": 1, "role": "user", "content": "Hello"});
    let (first, second, third) = (sid(2001), sid(2002), sid(2003));

    // Version 1: one pretty-printed document.
    let v1 = json!({"version": 1, "ownerId": "owner", "snapshot": old_snapshot(&first, json!([hello.clone()]))});
    private_file(
        &directory.join(format!("{first}.json")),
        &serde_json::to_vec_pretty(&v1).unwrap(),
    );

    // Version 2 as the previous release wrote it: a checkpoint, then one record per streamed token.
    let journal = |id: &str| {
        let mut bytes = serde_json::to_vec(&json!({"version": 2, "ownerId": "owner",
            "snapshot": old_snapshot(id, json!([hello.clone()]))}))
        .unwrap();
        bytes.push(b'\n');
        for (index, token) in ["Hel", "lo ", "the", "re"].iter().enumerate() {
            let record = json!({"updatedAt": "2025-01-01T00:00:01Z", "event": old_delta(index as i64 + 2, token)});
            bytes.extend(serde_json::to_vec(&record).unwrap());
            bytes.push(b'\n');
        }
        bytes
    };
    let clean = journal(&second);
    private_file(&directory.join(format!("{second}.json")), &clean);

    // The same, cut off in the middle of its last record by a crash.
    let mut cut = journal(&third);
    cut.extend_from_slice(b"{\"updatedAt\":\"2025-01-01T00:00:02Z\",\"event\":{\"type\":\"mess");
    private_file(&directory.join(format!("{third}.json")), &cut);

    let loaded = manager(data.path());
    let text = |events: Vec<StructuredSessionEvent>| -> Vec<String> {
        events
            .iter()
            .map(|event| match event {
                StructuredSessionEvent::MessageCompleted { content, .. }
                | StructuredSessionEvent::MessageDelta { content, .. } => content.clone(),
                other => format!("{other:?}"),
            })
            .collect()
    };
    let mut seen = Vec::new();
    for id in [&first, &second, &third] {
        seen.push(text(
            loaded
                .get_session("owner", id)
                .await
                .unwrap()
                .unwrap()
                .events,
        ));
    }
    let tokens: Vec<String> = ["Hello", "Hel", "lo ", "the", "re"]
        .iter()
        .map(ToString::to_string)
        .collect();
    assert_eq!(
        (
            seen,
            fs::read(directory.join(format!("{second}.json"))).unwrap() == clean,
            storage::decode(&fs::read(directory.join(format!("{first}.json"))).unwrap())
                .unwrap()
                .version,
            fs::read(directory.join(format!("{third}.json")))
                .unwrap()
                .ends_with(b"\n"),
        ),
        (
            vec![vec!["Hello".to_string()], tokens.clone(), tokens],
            true,
            2,
            true,
        )
    );
}

#[cfg(unix)]
#[tokio::test]
async fn a_legacy_folder_file_never_replaces_a_current_file_that_was_not_loaded() {
    use std::os::unix::fs::PermissionsExt;
    let data = tempfile::tempdir().unwrap();
    let total = history_load::MAX_LOADED_SESSION_FILES + 1;
    for index in 0..total {
        write_quiet(
            data.path(),
            &sid(index as u128),
            vec![message(1, "user", "current")],
            100 + index as u64,
        );
    }
    let config = AppConfig {
        data_dir: data.path().into(),
        ..Default::default()
    };
    let oldest = sid(0);
    let current = user_dir(data.path()).join(format!("{oldest}.json"));
    let kept = fs::read(&current).unwrap();
    let legacy_folder = legacy_structured_user_dir(&config, "owner");
    fs::create_dir_all(&legacy_folder).unwrap();
    fs::set_permissions(&legacy_folder, fs::Permissions::from_mode(0o700)).unwrap();
    let legacy_file = legacy_folder.join(format!("{oldest}.json"));
    fs::write(
        &legacy_file,
        serde_json::to_vec(&old_snapshot(&oldest, json!([]))).unwrap(),
    )
    .unwrap();
    let connection = rusqlite::Connection::open(data.path().join("terminal.db")).unwrap();
    connection
        .execute("CREATE TABLE users(id TEXT PRIMARY KEY)", [])
        .unwrap();
    connection
        .execute("INSERT INTO users(id) VALUES('owner')", [])
        .unwrap();

    let inventory = notice(&manager(data.path())).await;
    assert_eq!(
        (
            fs::read(&current).unwrap() == kept,
            legacy_file.exists(),
            inventory[0]["historyNotice"]["archived"].clone(),
        ),
        (true, true, json!(3))
    );
}

#[cfg(unix)]
#[tokio::test]
async fn a_turn_the_running_server_saved_loads_without_being_rewritten() {
    use std::os::unix::fs::MetadataExt;
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let running = manager(data.path());
    running.set_stream_flush_window_ms(0);
    let id = chat(&running, workspace.path()).await.id;
    for event in [
        message(0, "user", "Please look"),
        StructuredSessionEvent::SessionStarted {
            ts: 1,
            seq: 0,
            session_id: "cli-1".into(),
            provider: "claude".into(),
        },
        StructuredSessionEvent::MessageDelta {
            ts: 1,
            seq: 0,
            message_id: None,
            turn_id: None,
            role: "assistant".into(),
            content: "Looking".into(),
        },
        message(0, "assistant", "Looking"),
        StructuredSessionEvent::SessionEnded {
            ts: 2,
            seq: 0,
            session_id: "cli-1".into(),
            reason: "completed".into(),
        },
    ] {
        running.record_event("owner", &id, event).await.unwrap();
    }
    let path = user_dir(data.path()).join(format!("{id}.json"));
    let written = (fs::read(&path).unwrap(), fs::metadata(&path).unwrap().ino());

    let restarted = manager(data.path());
    let loaded = restarted.get_session("owner", &id).await.unwrap().unwrap();
    assert_eq!(
        (
            loaded.events.len(),
            (fs::read(&path).unwrap(), fs::metadata(&path).unwrap().ino()) == written,
        ),
        (5, true)
    );
}
