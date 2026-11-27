//! Finished task history is trimmed so a recurring schedule cannot fill the task store.
//!
//! Only finished tasks are ever removed. A task stays when something still points at it: a
//! child task or schedule that names it as parent, a schedule whose last run it was, a
//! delegated task, or a result that has not been delivered yet.
use super::*;

/// Finished runs kept for each schedule.
pub(super) const KEEP_PER_SCHEDULE: usize = 25;
/// Finished one-off runs kept per account.
pub(super) const KEEP_ONE_OFF: usize = 100;
/// Above this many tasks the oldest removable ones go too, so queuing never hits `TASK_LIMIT`.
pub(super) const SOFT_TOTAL: usize = TASK_LIMIT * 3 / 4;

fn finished_at(task: &TaskRecord) -> u64 {
    task.completed_at.unwrap_or(task.updated_at)
}

fn removable(store: &TaskStore, task: &TaskRecord) -> bool {
    task.status.terminal()
        && task.child_session_id.is_none()
        && task.delivery.delivery_status != Some(DeliveryStatus::Pending)
        && !store
            .tasks
            .iter()
            .any(|other| other.input.parent_task_id == Some(task.id))
        && !store.schedules.iter().any(|schedule| {
            schedule.input.parent_task_id == Some(task.id) || schedule.last_task_id == Some(task.id)
        })
}

/// Removes old finished tasks and returns how many were dropped.
pub(super) fn prune_finished(store: &mut TaskStore) -> usize {
    let mut candidates: Vec<(Option<Uuid>, u64, Uuid)> = store
        .tasks
        .iter()
        .filter(|task| removable(store, task))
        .map(|task| (task.schedule_id, finished_at(task), task.id))
        .collect();
    candidates.sort_by_key(|(_, finished, id)| (std::cmp::Reverse(*finished), *id));

    let mut seen: std::collections::HashMap<Option<Uuid>, usize> = Default::default();
    let mut drop: std::collections::HashSet<Uuid> = Default::default();
    for (schedule, _, id) in &candidates {
        let count = seen.entry(*schedule).or_default();
        *count += 1;
        let keep = if schedule.is_some() {
            KEEP_PER_SCHEDULE
        } else {
            KEEP_ONE_OFF
        };
        if *count > keep {
            drop.insert(*id);
        }
    }
    let mut remaining = store.tasks.len() - drop.len();
    for (_, _, id) in candidates.iter().rev() {
        if remaining <= SOFT_TOTAL {
            break;
        }
        if drop.insert(*id) {
            remaining -= 1;
        }
    }
    let before = store.tasks.len();
    store.tasks.retain(|task| !drop.contains(&task.id));
    before - store.tasks.len()
}

/// Trims the finished history of every account. Returns the number of tasks removed.
pub(crate) async fn prune_history(data_dir: PathBuf) -> Result<usize, ApiError> {
    let directory = data_dir.clone();
    let owners: Vec<String> = tokio::task::spawn_blocking(move || load_owner_stores(&directory))
        .await
        .map_err(|_| ApiError::internal("Task storage unavailable"))??
        .into_iter()
        .map(|store| store.owner_id)
        .collect();
    let mut removed = 0;
    for owner in owners {
        removed += edit_store(data_dir.clone(), owner, |store| Ok(prune_finished(store))).await?;
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input() -> TaskInput {
        TaskInput {
            workspace_path: "/".into(),
            provider: "claude".into(),
            prompt: "run".into(),
            model: None,
            parent_session_id: None,
            parent_task_id: None,
        }
    }

    fn finished(store: &mut TaskStore, schedule: Option<Uuid>, at: u64) -> Uuid {
        let id = enqueue(store, input(), schedule, at).unwrap().id;
        let task = store.tasks.iter_mut().find(|task| task.id == id).unwrap();
        transition(task, TaskStatus::Completed, "done", at);
        task.output = "x".repeat(1024);
        id
    }

    fn store() -> TaskStore {
        TaskStore {
            owner_id: "owner".into(),
            ..Default::default()
        }
    }

    #[test]
    fn keeps_only_the_newest_runs_of_each_schedule() {
        let mut store = store();
        let busy = Uuid::new_v4();
        let quiet = Uuid::new_v4();
        let mut busy_ids = Vec::new();
        for at in 1..=(KEEP_PER_SCHEDULE as u64 + 5) {
            busy_ids.push(finished(&mut store, Some(busy), at));
        }
        let quiet_id = finished(&mut store, Some(quiet), 1);

        assert_eq!(prune_finished(&mut store), 5);

        let kept: Vec<Uuid> = store.tasks.iter().map(|task| task.id).collect();
        assert_eq!(
            (
                kept.len(),
                busy_ids[..5].iter().any(|id| kept.contains(id)),
                busy_ids[5..].iter().all(|id| kept.contains(id)),
                kept.contains(&quiet_id),
            ),
            (KEEP_PER_SCHEDULE + 1, false, true, true)
        );
    }

    #[test]
    fn keeps_the_newest_one_off_runs_and_drops_older_ones() {
        let mut store = store();
        let ids: Vec<Uuid> = (1..=KEEP_ONE_OFF as u64 + 3)
            .map(|at| finished(&mut store, None, at))
            .collect();

        assert_eq!(prune_finished(&mut store), 3);

        assert_eq!(
            store.tasks.iter().map(|task| task.id).collect::<Vec<_>>(),
            ids[3..].to_vec()
        );
    }

    #[test]
    fn never_removes_running_queued_or_cancelling_tasks() {
        let mut store = store();
        for at in 1..=(SOFT_TOTAL as u64 + 20) {
            finished(&mut store, None, at);
        }
        let running = enqueue(&mut store, input(), None, 0).unwrap().id;
        store.tasks.last_mut().unwrap().status = TaskStatus::Running;
        let queued = enqueue(&mut store, input(), None, 0).unwrap().id;
        let cancelling = enqueue(&mut store, input(), None, 0).unwrap().id;
        store.tasks.last_mut().unwrap().status = TaskStatus::Cancelling;

        prune_finished(&mut store);

        let kept: Vec<Uuid> = store.tasks.iter().map(|task| task.id).collect();
        assert_eq!(
            [running, queued, cancelling].map(|id| kept.contains(&id)),
            [true; 3]
        );
    }

    #[test]
    fn keeps_parents_delegations_last_runs_and_undelivered_results() {
        let mut store = store();
        let parent = finished(&mut store, None, 1);
        let mut child_input = input();
        child_input.parent_task_id = Some(parent);
        enqueue(&mut store, child_input, None, 2).unwrap();
        let delegated = finished(&mut store, None, 3);
        store
            .tasks
            .iter_mut()
            .find(|task| task.id == delegated)
            .unwrap()
            .child_session_id = Some(Uuid::new_v4());
        let undelivered = finished(&mut store, None, 4);
        store
            .tasks
            .iter_mut()
            .find(|task| task.id == undelivered)
            .unwrap()
            .delivery
            .delivery_status = Some(DeliveryStatus::Pending);
        let schedule = Uuid::new_v4();
        let last = finished(&mut store, Some(schedule), 5);
        let value = serde_json::json!({
            "id": schedule, "name": "nightly", "workspacePath": "/", "provider": "claude",
            "prompt": "run", "model": null, "parentSessionId": null, "parentTaskId": null,
            "intervalSeconds": 60, "enabled": true, "nextRunAt": null, "lastRunAt": null,
            "lastTaskId": last, "createdAt": 0
        });
        store.schedules.push(serde_json::from_value(value).unwrap());
        for at in 6..=(KEEP_ONE_OFF as u64 + 10) {
            finished(&mut store, None, at);
        }
        for _ in 0..KEEP_PER_SCHEDULE {
            finished(&mut store, Some(schedule), 6);
        }

        prune_finished(&mut store);

        let kept: Vec<Uuid> = store.tasks.iter().map(|task| task.id).collect();
        assert_eq!(
            [parent, delegated, undelivered, last].map(|id| kept.contains(&id)),
            [true; 4]
        );
    }

    #[test]
    fn a_full_store_has_room_to_queue_again() {
        let mut store = store();
        for at in 0..TASK_LIMIT as u64 {
            finished(&mut store, Some(Uuid::new_v4()), at);
        }
        assert!(enqueue(&mut store, input(), None, 0).is_err());

        prune_finished(&mut store);

        assert_eq!(
            (
                store.tasks.len(),
                enqueue(&mut store, input(), None, 0).is_ok()
            ),
            (SOFT_TOTAL, true)
        );
    }

    #[tokio::test]
    async fn pruning_through_storage_removes_stale_receipts_and_keeps_other_accounts_alone() {
        let data = tempfile::tempdir().unwrap();
        let mut first = store();
        let mut second = TaskStore {
            owner_id: "other".into(),
            ..Default::default()
        };
        for at in 1..=KEEP_ONE_OFF as u64 + 2 {
            finished(&mut first, None, at);
            finished(&mut second, None, at);
        }
        let dropped = first.tasks[0].id;
        retain_completion(data.path(), "owner", first.tasks[0].clone()).unwrap();
        write_store(data.path(), &first).unwrap();
        write_store(data.path(), &second).unwrap();
        // write_store clears the receipt of a finished task it still holds, so put it back.
        retain_completion(data.path(), "owner", first.tasks[0].clone()).unwrap();

        assert_eq!(prune_history(data.path().to_path_buf()).await.unwrap(), 4);

        assert_eq!(
            (
                read_store(data.path(), "owner").unwrap().tasks.len(),
                read_store(data.path(), "other").unwrap().tasks.len(),
                receipt_path(data.path(), "owner", dropped).exists(),
            ),
            (KEEP_ONE_OFF, KEEP_ONE_OFF, false)
        );
    }
}
