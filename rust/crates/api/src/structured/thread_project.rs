//! Reads and moves the project a thread is listed under, for Orchestra workers whose folder is a
//! private worktree. Moving a thread keeps its folder, its update time and its activity time, so
//! the thread list does not reorder.
use super::{snapshot_from_state, StructuredSessionManager};

impl StructuredSessionManager {
    /// The project a thread is listed under: its saved project, else its folder.
    pub(crate) async fn thread_project(
        &self,
        user_id: &str,
        id: &str,
    ) -> Result<Option<String>, String> {
        let Some(session) = self.owned_session(user_id, id).await? else {
            return Ok(None);
        };
        let state = session.state.lock().await;
        Ok(Some(
            state
                .thread
                .as_ref()
                .and_then(|thread| thread.project_path.clone())
                .unwrap_or_else(|| state.cwd.clone()),
        ))
    }

    /// Lists a thread under another project. Returns false when the thread is not there.
    pub(crate) async fn set_thread_project(
        &self,
        user_id: &str,
        id: &str,
        project: &str,
    ) -> Result<bool, String> {
        let Some(session) = self.owned_session(user_id, id).await? else {
            return Ok(false);
        };
        let _control = session.lifecycle.lock().await;
        let mut state = session.state.lock().await;
        if state.deleting || state.retiring {
            return Err("Session is being retired".into());
        }
        let mut snapshot = snapshot_from_state(&state);
        let mut thread = snapshot.thread.take().unwrap_or_else(|| {
            super::default_structured_thread(Some(state.cwd.clone()), &state.updated_at)
        });
        if thread.project_path.as_deref() == Some(project) {
            return Ok(true);
        }
        thread.project_path = Some(project.to_owned());
        snapshot.thread = Some(thread.clone());
        self.persist_snapshot(user_id, &snapshot, state.session_incarnation)?;
        state.thread = Some(thread);
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use terminal_v4_core::AppConfig;

    const OWNER: &str = "owner";

    fn manager_in(data: &std::path::Path) -> StructuredSessionManager {
        StructuredSessionManager::new(AppConfig {
            data_dir: data.into(),
            ..Default::default()
        })
    }

    #[tokio::test]
    async fn moving_a_thread_keeps_its_folder_and_its_times() {
        let data = tempfile::tempdir().unwrap();
        let worktree = tempfile::tempdir().unwrap();
        let manager = manager_in(data.path());
        let created = manager
            .create_session(
                OWNER,
                worktree.path().to_str().unwrap(),
                Some("claude"),
                None,
                Some("Worker"),
            )
            .await
            .unwrap();
        let before = manager
            .get_session(OWNER, &created.id)
            .await
            .unwrap()
            .unwrap();

        let moved = manager
            .set_thread_project(OWNER, &created.id, "/projects/terminal-v4")
            .await
            .unwrap();

        let after = manager
            .get_session(OWNER, &created.id)
            .await
            .unwrap()
            .unwrap();
        let reloaded = manager_in(data.path())
            .get_session(OWNER, &created.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            (
                moved,
                after.cwd.clone(),
                after.updated_at.clone(),
                after.thread.as_ref().map(|t| t.last_activity_at.clone()),
                after.thread.as_ref().and_then(|t| t.project_path.clone()),
                reloaded
                    .thread
                    .as_ref()
                    .and_then(|t| t.project_path.clone()),
            ),
            (
                true,
                before.cwd.clone(),
                before.updated_at.clone(),
                before.thread.as_ref().map(|t| t.last_activity_at.clone()),
                Some("/projects/terminal-v4".to_owned()),
                Some("/projects/terminal-v4".to_owned()),
            )
        );
    }

    #[tokio::test]
    async fn a_thread_without_a_saved_project_reads_as_its_folder() {
        let data = tempfile::tempdir().unwrap();
        let folder = tempfile::tempdir().unwrap();
        let manager = manager_in(data.path());
        let created = manager
            .create_session(
                OWNER,
                folder.path().to_str().unwrap(),
                Some("claude"),
                None,
                None,
            )
            .await
            .unwrap();

        let project = manager.thread_project(OWNER, &created.id).await.unwrap();
        let missing = manager.thread_project(OWNER, "ss-missing").await.unwrap();

        assert_eq!(
            (project, missing),
            (Some(created.cwd.clone()), None::<String>)
        );
    }
    #[tokio::test]
    async fn a_thread_whose_folder_was_deleted_still_moves_and_stays_moved_after_a_reload() {
        let data = tempfile::tempdir().unwrap();
        let checkouts = tempfile::tempdir().unwrap();
        let worktree = checkouts
            .path()
            .join("workspace-git/ab/cd/checkouts/8f6f641a-d852-49ef-909b-7662db8924e9");
        std::fs::create_dir_all(&worktree).unwrap();
        let created = manager_in(data.path())
            .create_session(
                OWNER,
                worktree.to_str().unwrap(),
                Some("claude"),
                None,
                None,
            )
            .await
            .unwrap();
        std::fs::remove_dir_all(&worktree).unwrap();

        let fresh = manager_in(data.path());
        let before = fresh.thread_project(OWNER, &created.id).await.unwrap();
        let moved = fresh
            .set_thread_project(OWNER, &created.id, "/projects/terminal-v4")
            .await
            .unwrap();
        let again = manager_in(data.path());
        let after = again
            .get_session(OWNER, &created.id)
            .await
            .unwrap()
            .unwrap();

        assert_eq!(
            (
                before,
                moved,
                after.cwd,
                after.thread.and_then(|thread| thread.project_path),
            ),
            (
                Some(created.cwd.clone()),
                true,
                created.cwd,
                Some("/projects/terminal-v4".to_owned()),
            )
        );
    }
}
