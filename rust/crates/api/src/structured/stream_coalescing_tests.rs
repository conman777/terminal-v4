use super::*;
use std::time::Duration;

const WINDOW_MS: u64 = 60;
const LONG_WINDOW_MS: u64 = 400;

fn manager(data: &Path) -> StructuredSessionManager {
    let manager = StructuredSessionManager::new(AppConfig {
        data_dir: data.into(),
        ..Default::default()
    });
    manager.set_stream_flush_window_ms(WINDOW_MS);
    manager
}

async fn chat(manager: &StructuredSessionManager, workspace: &Path) -> String {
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
        .id
}

fn delta(message: &str, content: &str) -> StructuredSessionEvent {
    StructuredSessionEvent::MessageDelta {
        ts: 1,
        seq: 0,
        message_id: Some(message.into()),
        turn_id: None,
        role: "assistant".into(),
        content: content.into(),
    }
}

fn completed(message: &str, content: &str) -> StructuredSessionEvent {
    StructuredSessionEvent::MessageCompleted {
        ts: 1,
        seq: 0,
        message_id: Some(message.into()),
        turn_id: None,
        role: "assistant".into(),
        content: content.into(),
    }
}

fn tool(started: bool) -> StructuredSessionEvent {
    if started {
        StructuredSessionEvent::ToolStarted {
            ts: 1,
            seq: 0,
            turn_id: None,
            tool_name: "Read".into(),
            tool_input: serde_json::json!({}),
            tool_call_id: Some("call-1".into()),
        }
    } else {
        StructuredSessionEvent::ToolCompleted {
            ts: 1,
            seq: 0,
            turn_id: None,
            tool_name: "Read".into(),
            result: "ok".into(),
            is_error: false,
            tool_call_id: Some("call-1".into()),
            content: None,
        }
    }
}

async fn events(manager: &StructuredSessionManager, id: &str) -> Vec<StructuredSessionEvent> {
    manager
        .get_session("owner", id)
        .await
        .unwrap()
        .unwrap()
        .events
}

/// What a client shows: deltas append to their message, a completion replaces it.
fn rendered(events: &[StructuredSessionEvent]) -> Vec<(String, String)> {
    let mut messages: Vec<(String, String)> = Vec::new();
    for event in events {
        match event {
            StructuredSessionEvent::MessageDelta {
                message_id,
                content,
                ..
            } => {
                let id = message_id.clone().unwrap_or_default();
                match messages.iter_mut().find(|(known, _)| known == &id) {
                    Some((_, text)) => text.push_str(content),
                    None => messages.push((id, content.clone())),
                }
            }
            StructuredSessionEvent::MessageCompleted {
                message_id,
                content,
                ..
            } => {
                let id = message_id.clone().unwrap_or_default();
                match messages.iter_mut().find(|(known, _)| known == &id) {
                    Some((_, text)) => *text = content.clone(),
                    None => messages.push((id, content.clone())),
                }
            }
            _ => {}
        }
    }
    messages
}

fn shape(events: &[StructuredSessionEvent]) -> Vec<String> {
    events
        .iter()
        .map(|event| match event {
            StructuredSessionEvent::MessageDelta { content, .. } => format!("delta:{content}"),
            StructuredSessionEvent::MessageCompleted { content, .. } => {
                format!("completed:{content}")
            }
            StructuredSessionEvent::ToolStarted { .. } => "tool_started".into(),
            StructuredSessionEvent::ToolCompleted { .. } => "tool_completed".into(),
            other => format!("{other:?}"),
        })
        .collect()
}

fn sequences(events: &[StructuredSessionEvent]) -> Vec<i64> {
    events.iter().map(StructuredSessionEvent::seq).collect()
}

#[tokio::test]
async fn a_thousand_tokens_are_saved_as_a_few_events_with_the_same_text() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let manager = manager(data.path());
    let id = chat(&manager, workspace.path()).await;
    let tokens: Vec<String> = (0..1000).map(|index| format!("w{index} ")).collect();
    for token in &tokens {
        manager
            .record_event("owner", &id, delta("m1", token))
            .await
            .unwrap();
    }
    let full = tokens.concat();
    manager
        .record_event("owner", &id, completed("m1", &full))
        .await
        .unwrap();

    let saved = events(&manager, &id).await;
    let deltas = saved
        .iter()
        .filter(|event| matches!(event, StructuredSessionEvent::MessageDelta { .. }))
        .count();
    assert_eq!(
        (
            deltas <= 10,
            rendered(&saved),
            sequences(&saved),
            matches!(saved.last(), Some(StructuredSessionEvent::MessageCompleted { content, .. }) if content == &full),
        ),
        (
            true,
            vec![("m1".to_owned(), full)],
            (1..=saved.len() as i64).collect::<Vec<_>>(),
            true
        )
    );
}

#[tokio::test]
async fn streamed_text_is_written_before_the_tool_event_that_follows_it() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let manager = manager(data.path());
    let id = chat(&manager, workspace.path()).await;
    for event in [
        delta("m1", "Let me "),
        delta("m1", "look."),
        tool(true),
        tool(false),
        delta("m1", " Done"),
        delta("m1", "."),
    ] {
        manager.record_event("owner", &id, event).await.unwrap();
    }
    manager
        .record_event("owner", &id, completed("m1", "Let me look. Done."))
        .await
        .unwrap();

    let reloaded = self::manager(data.path());
    let from_disk = events(&reloaded, &id).await;
    assert_eq!(
        (shape(&from_disk), sequences(&from_disk)),
        (
            vec![
                "delta:Let me look.".to_owned(),
                "tool_started".into(),
                "tool_completed".into(),
                "delta: Done.".into(),
                "completed:Let me look. Done.".into(),
            ],
            vec![1, 2, 3, 4, 5]
        )
    );
}

#[tokio::test]
async fn text_from_different_messages_is_never_merged() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let manager = manager(data.path());
    let id = chat(&manager, workspace.path()).await;
    for event in [delta("m1", "A"), delta("m2", "B"), delta("m2", "C")] {
        manager.record_event("owner", &id, event).await.unwrap();
    }
    manager
        .record_event("owner", &id, completed("m2", "BC"))
        .await
        .unwrap();
    assert_eq!(
        shape(&events(&manager, &id).await),
        vec!["delta:A", "delta:BC", "completed:BC"]
    );
}

#[tokio::test]
async fn a_pause_flushes_the_text_once_and_leaves_no_timer_behind() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let manager = manager(data.path());
    manager.set_stream_flush_window_ms(LONG_WINDOW_MS);
    let id = chat(&manager, workspace.path()).await;
    let (_, mut live) = manager.subscribe("owner", &id).await.unwrap();

    manager
        .record_event("owner", &id, delta("m1", "Hel"))
        .await
        .unwrap();
    manager
        .record_event("owner", &id, delta("m1", "lo"))
        .await
        .unwrap();
    let held = events(&manager, &id).await;
    tokio::time::sleep(Duration::from_millis(LONG_WINDOW_MS * 4)).await;
    let flushed = events(&manager, &id).await;
    let broadcast = live.try_recv().unwrap();
    let session = manager.owned_session("owner", &id).await.unwrap().unwrap();
    let waiting = session.state.lock().await.streaming.pending.is_some();

    assert_eq!(
        (
            held.len(),
            shape(&flushed),
            sequences(&flushed),
            shape(&[broadcast]),
            live.try_recv().is_err(),
            waiting,
        ),
        (
            0,
            vec!["delta:Hello".to_owned()],
            vec![1],
            vec!["delta:Hello".to_owned()],
            true,
            false,
        )
    );
}

#[tokio::test]
async fn every_broadcast_event_carries_the_sequence_number_it_was_saved_under() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let manager = manager(data.path());
    let id = chat(&manager, workspace.path()).await;
    let (_, mut live) = manager.subscribe("owner", &id).await.unwrap();
    for event in [
        delta("m1", "a"),
        delta("m1", "b"),
        tool(true),
        delta("m2", "c"),
        tool(false),
    ] {
        manager.record_event("owner", &id, event).await.unwrap();
    }
    manager
        .record_event("owner", &id, completed("m2", "c"))
        .await
        .unwrap();

    let mut seen = Vec::new();
    while let Ok(event) = live.try_recv() {
        seen.push(event);
    }
    assert_eq!(seen, events(&manager, &id).await);
}

#[tokio::test]
async fn reconnecting_in_the_middle_of_a_message_replays_exactly_what_was_missed() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let manager = manager(data.path());
    let id = chat(&manager, workspace.path()).await;

    manager
        .record_event("owner", &id, delta("m1", "Hello "))
        .await
        .unwrap();
    manager
        .record_event("owner", &id, tool(true))
        .await
        .unwrap();
    let (history, _) = manager.subscribe("owner", &id).await.unwrap();
    let last_seen = history.last().unwrap().seq();
    let mut client = history.clone();

    manager
        .record_event("owner", &id, delta("m1", "wor"))
        .await
        .unwrap();
    // The connection drops here; more text arrives while nothing is listening.
    manager
        .record_event("owner", &id, delta("m1", "ld"))
        .await
        .unwrap();
    let (replay, mut live) = manager.subscribe("owner", &id).await.unwrap();
    client.extend(replay.into_iter().filter(|event| event.seq() > last_seen));
    manager
        .record_event("owner", &id, delta("m1", "!"))
        .await
        .unwrap();
    manager
        .record_event("owner", &id, completed("m1", "Hello world!"))
        .await
        .unwrap();
    while let Ok(event) = live.try_recv() {
        client.push(event);
    }
    tokio::time::sleep(Duration::from_millis(WINDOW_MS * 4)).await;
    while let Ok(event) = live.try_recv() {
        client.push(event);
    }

    let saved = events(&manager, &id).await;
    assert_eq!(
        (&client, rendered(&client)),
        (&saved, vec![("m1".to_owned(), "Hello world!".to_owned())])
    );
}

#[tokio::test]
async fn a_crash_loses_at_most_the_text_still_waiting_for_its_window() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let first = manager(data.path());
    first.set_stream_flush_window_ms(LONG_WINDOW_MS);
    let id = chat(&first, workspace.path()).await;

    first
        .record_event("owner", &id, delta("m1", "Saved text. "))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(LONG_WINDOW_MS * 4)).await;
    first
        .record_event("owner", &id, delta("m1", "Not yet written."))
        .await
        .unwrap();
    // Nothing flushes this before the process dies.
    let after_crash = self::manager(data.path());
    let recovered = events(&after_crash, &id).await;
    assert_eq!(
        (rendered(&recovered), sequences(&recovered)),
        (vec![("m1".to_owned(), "Saved text. ".to_owned())], vec![1])
    );
}

#[tokio::test]
async fn the_end_of_a_message_is_never_lost_to_a_crash() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let first = manager(data.path());
    let id = chat(&first, workspace.path()).await;
    first
        .record_event("owner", &id, delta("m1", "All of it"))
        .await
        .unwrap();
    first
        .record_event("owner", &id, completed("m1", "All of it"))
        .await
        .unwrap();

    let recovered = events(&self::manager(data.path()), &id).await;
    assert_eq!(
        shape(&recovered),
        vec!["delta:All of it", "completed:All of it"]
    );
}

#[tokio::test]
async fn a_large_chunk_is_written_at_once_without_waiting_for_the_window() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let manager = manager(data.path());
    let id = chat(&manager, workspace.path()).await;
    let big = "x".repeat(STREAM_FLUSH_BYTES + 1);
    manager
        .record_event("owner", &id, delta("m1", &big))
        .await
        .unwrap();
    assert_eq!(
        shape(&events(&manager, &id).await),
        vec![format!("delta:{big}")]
    );
}

#[tokio::test]
async fn stopping_a_chat_writes_the_waiting_text_before_anything_after_it() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let manager = manager(data.path());
    let id = chat(&manager, workspace.path()).await;
    manager
        .record_event("owner", &id, delta("m1", "Half a sent"))
        .await
        .unwrap();
    manager.interrupt("owner", &id).await.unwrap();
    manager
        .record_event("owner", &id, tool(true))
        .await
        .unwrap();

    let saved = events(&manager, &id).await;
    let reloaded = events(&self::manager(data.path()), &id).await;
    assert_eq!(
        (
            shape(&saved)[..2].to_vec(),
            sequences(&saved),
            saved == reloaded
        ),
        (
            vec!["delta:Half a sent".to_owned(), "tool_started".into()],
            vec![1, 2],
            true
        )
    );
}

#[tokio::test]
async fn a_failed_background_flush_is_reported_on_the_next_event() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let manager = manager(data.path());
    let id = chat(&manager, workspace.path()).await;
    manager
        .record_event("owner", &id, delta("m1", "text"))
        .await
        .unwrap();
    fs::remove_file(structured_session_path(&manager.inner.config, "owner", &id)).unwrap();
    tokio::time::sleep(Duration::from_millis(WINDOW_MS * 6)).await;

    assert_eq!(
        (
            manager
                .record_event("owner", &id, delta("m1", "more"))
                .await
                .is_err(),
            events(&manager, &id).await.len(),
        ),
        (true, 0)
    );
}

#[tokio::test]
async fn with_the_window_off_every_token_is_saved_as_before() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let manager = manager(data.path());
    manager.set_stream_flush_window_ms(0);
    let id = chat(&manager, workspace.path()).await;
    for token in ["a", "b", "c"] {
        manager
            .record_event("owner", &id, delta("m1", token))
            .await
            .unwrap();
    }
    assert_eq!(
        shape(&events(&manager, &id).await),
        vec!["delta:a", "delta:b", "delta:c"]
    );
}

#[tokio::test]
async fn a_provider_that_exits_with_text_waiting_gets_it_saved() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let manager = manager(data.path());
    manager.set_stream_flush_window_ms(LONG_WINDOW_MS);
    let id = chat(&manager, workspace.path()).await;
    manager
        .record_event("owner", &id, delta("m1", "Cut off mid-sen"))
        .await
        .unwrap();
    manager.clear_generation("owner", &id, 0).await.unwrap();

    let saved = events(&manager, &id).await;
    let reloaded = events(&self::manager(data.path()), &id).await;
    assert_eq!(
        (shape(&saved), saved == reloaded),
        (vec!["delta:Cut off mid-sen".to_owned()], true)
    );
}

#[tokio::test]
async fn text_that_cannot_be_saved_near_the_event_limit_never_blocks_the_end_of_a_turn() {
    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let setup = manager(data.path());
    let id = chat(&setup, workspace.path()).await;
    let first = setup.get_session("owner", &id).await.unwrap().unwrap();
    let mut full = first.clone();
    full.events = (1..=(MAX_STRUCTURED_EVENTS - 8) as i64)
        .map(|seq| StructuredSessionEvent::TurnCompleted {
            ts: 1,
            seq,
            turn_id: format!("turn-{seq}"),
            status: "completed".into(),
        })
        .collect();
    let incarnation = storage::decode(
        &fs::read(structured_session_path(&setup.inner.config, "owner", &id)).unwrap(),
    )
    .unwrap()
    .session_incarnation;
    fs::write(
        structured_session_path(&setup.inner.config, "owner", &id),
        storage::encode_checkpoint("owner", &full, incarnation).unwrap(),
    )
    .unwrap();
    drop(setup);

    let manager = self::manager(data.path());
    manager.set_stream_flush_window_ms(LONG_WINDOW_MS);
    manager.get_session("owner", &id).await.unwrap().unwrap();
    manager
        .record_event("owner", &id, delta("m1", "no room for this"))
        .await
        .unwrap();
    let ended = manager.clear_generation("owner", &id, 0).await;
    let session = manager.owned_session("owner", &id).await.unwrap().unwrap();
    let (waiting, failure) = {
        let state = session.state.lock().await;
        (
            state.streaming.pending.is_some(),
            state.streaming.failure.clone(),
        )
    };
    let stopped = manager.interrupt("owner", &id).await;
    assert_eq!(
        (ended.is_ok(), waiting, failure, stopped.is_ok()),
        (true, false, None, true)
    );
}
