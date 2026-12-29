use crate::project_manager::ProjectManager;
use crate::project_operations::require_workspace;
use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State};
use tokio::sync::oneshot;
use tokio::time::{timeout, Duration};
use uuid::Uuid;

#[derive(Default)]
pub struct StoryboardJobs {
    active: Mutex<HashMap<String, Option<oneshot::Sender<()>>>>,
}

struct Job<'a> {
    jobs: &'a StoryboardJobs,
    request_id: &'a str,
}

impl Drop for Job<'_> {
    fn drop(&mut self) {
        if let Ok(mut active) = self.jobs.active.lock() {
            active.remove(self.request_id);
        }
    }
}

impl StoryboardJobs {
    fn begin<'a>(
        &'a self,
        request_id: &'a str,
    ) -> Result<(Job<'a>, oneshot::Receiver<()>), String> {
        if !valid_id(request_id, 128) {
            return Err("STORYBOARD_REQUEST_INVALID".to_string());
        }
        let mut active = self
            .active
            .lock()
            .map_err(|_| "STORYBOARD_REQUEST_FAILED")?;
        if active.contains_key(request_id) {
            return Err("STORYBOARD_REQUEST_BUSY".to_string());
        }
        let (sender, receiver) = oneshot::channel();
        active.insert(request_id.to_string(), Some(sender));
        Ok((
            Job {
                jobs: self,
                request_id,
            },
            receiver,
        ))
    }

    pub(crate) fn cancel(&self, request_id: &str) {
        if let Ok(mut active) = self.active.lock() {
            // Keep the reservation until the original future has stopped.
            if let Some(sender) = active.get_mut(request_id).and_then(Option::take) {
                let _ = sender.send(());
            }
        }
    }
}

pub(crate) fn valid_id(id: &str, max_length: usize) -> bool {
    !id.is_empty()
        && id.len() <= max_length
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

pub(crate) async fn run_project_job<T>(
    app: &AppHandle,
    workspace_id: &str,
    request_id: &str,
    deadline: Duration,
    task: impl Future<Output = Result<T, String>>,
) -> Result<T, String> {
    let jobs = app.state::<StoryboardJobs>();
    let manager = app.state::<ProjectManager>();
    let workspace = manager.active_workspace.subscribe();
    require_workspace(&manager, workspace_id)?;
    let (_job, cancelled) = jobs.begin(request_id)?;
    let result = run_until_cancelled(workspace, workspace_id, cancelled, deadline, task).await?;
    require_workspace(&manager, workspace_id)?;
    Ok(result)
}

async fn run_until_cancelled<T>(
    mut workspace: tokio::sync::watch::Receiver<Option<String>>,
    workspace_id: &str,
    cancelled: oneshot::Receiver<()>,
    deadline: Duration,
    task: impl Future<Output = Result<T, String>>,
) -> Result<T, String> {
    tokio::select! {
        biased;
        _ = cancelled => Err("CODEX_REQUEST_CANCELLED".to_string()),
        _ = workspace.wait_for(|active| active.as_deref() != Some(workspace_id)) => Err("PROJECT_CHANGED".to_string()),
        outcome = timeout(deadline, task) => outcome.map_err(|_| "CODEX_TIMEOUT".to_string())?,
    }
}

#[tauri::command]
pub fn storyboard_cancel(jobs: State<'_, StoryboardJobs>, request_id: String) {
    jobs.cancel(&request_id);
}

pub(crate) struct TaskDirectory(PathBuf);

impl TaskDirectory {
    pub(crate) fn create() -> Result<Self, String> {
        let path = std::env::temp_dir().join(format!("storybook-task-{}", Uuid::new_v4()));
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&path).map_err(|_| "CODEX_START_FAILED")?;
        let mut directory = Self(path);
        directory.0 = directory
            .0
            .canonicalize()
            .map_err(|_| "CODEX_START_FAILED")?;
        Ok(directory)
    }

    pub(crate) fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TaskDirectory {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::pending;

    #[test]
    fn more_than_eight_requests_can_run_with_independent_cancellation() {
        let jobs = StoryboardJobs::default();
        let ids: Vec<_> = (0..12).map(|index| format!("request-{index}")).collect();
        let mut running: Vec<_> = ids.iter().map(|id| jobs.begin(id).unwrap()).collect();
        let (job, mut cancelled) = running.remove(0);
        jobs.cancel(&ids[0]);
        assert_eq!(cancelled.try_recv(), Ok(()));
        assert!(matches!(jobs.begin(&ids[0]), Err(error) if error == "STORYBOARD_REQUEST_BUSY"));
        for (_, receiver) in &mut running {
            assert_eq!(
                receiver.try_recv(),
                Err(oneshot::error::TryRecvError::Empty)
            );
        }
        drop(job);
        assert!(jobs.begin(&ids[0]).is_ok());
    }

    #[tokio::test]
    async fn cancellation_and_project_switch_end_a_pending_task() {
        let (workspace, watch) = tokio::sync::watch::channel(Some("original".to_string()));
        let jobs = StoryboardJobs::default();
        let (job, receiver) = jobs.begin("request").unwrap();
        jobs.cancel("request");
        assert!(jobs.begin("request").is_err());
        assert_eq!(
            run_until_cancelled::<()>(
                watch.clone(),
                "original",
                receiver,
                Duration::from_secs(1),
                pending()
            )
            .await,
            Err("CODEX_REQUEST_CANCELLED".to_string())
        );
        drop(job);
        let (_job, receiver) = jobs.begin("request").unwrap();
        workspace.send_replace(Some("other".to_string()));
        assert_eq!(
            run_until_cancelled::<()>(
                watch,
                "original",
                receiver,
                Duration::from_secs(1),
                pending()
            )
            .await,
            Err("PROJECT_CHANGED".to_string())
        );
    }
}
