use crate::storyboard_jobs::valid_id;
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) enum IllustrationNotificationPermission {
    Unsupported,
    NotDetermined,
    Denied,
    Granted,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct IllustrationNotification {
    workspace_id: String,
    job_id: String,
    page_id: String,
    region_id: Option<String>,
    language: String,
    title: String,
    body: String,
}

impl IllustrationNotification {
    fn is_valid(&self) -> bool {
        valid_id(&self.workspace_id, 128)
            && valid_id(&self.job_id, 128)
            && valid_id(&self.page_id, 96)
            && self
                .region_id
                .as_deref()
                .is_none_or(crate::project_model::valid_page_region_id)
            && !self.language.trim().is_empty()
            && self.language.len() <= 80
            && !self.language.chars().any(char::is_control)
            && valid_text(&self.title, 128)
            && valid_text(&self.body, 512)
    }

    #[cfg(any(target_os = "macos", test))]
    fn identifier(&self) -> String {
        notification_identifier(&self.workspace_id, &self.job_id)
    }

    #[cfg(target_os = "macos")]
    fn target(&self) -> IllustrationNotificationTarget {
        IllustrationNotificationTarget {
            workspace_id: self.workspace_id.clone(),
            job_id: self.job_id.clone(),
            page_id: self.page_id.clone(),
            region_id: self.region_id.clone(),
            language: self.language.clone(),
        }
    }
}

#[cfg(any(target_os = "macos", test))]
const IDENTIFIER_PREFIX: &str = "storyboard.illustration.";

#[cfg(any(target_os = "macos", test))]
fn notification_identifier(workspace_id: &str, job_id: &str) -> String {
    format!("{IDENTIFIER_PREFIX}{workspace_id}.{job_id}")
}

#[cfg(target_os = "macos")]
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct IllustrationNotificationTarget {
    workspace_id: String,
    job_id: String,
    page_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    region_id: Option<String>,
    language: String,
}

fn valid_text(text: &str, limit: usize) -> bool {
    !text.trim().is_empty()
        && text.encode_utf16().count() <= limit
        && !text.chars().any(char::is_control)
}

#[tauri::command]
pub(crate) async fn get_illustration_notification_permission(
    app: AppHandle,
) -> IllustrationNotificationPermission {
    platform::permission(&app, false).await
}

#[tauri::command]
pub(crate) async fn request_illustration_notification_permission(
    app: AppHandle,
) -> IllustrationNotificationPermission {
    platform::permission(&app, true).await
}

#[tauri::command]
pub(crate) async fn notify_illustration_ready(
    app: AppHandle,
    notification: IllustrationNotification,
) -> bool {
    notification.is_valid() && platform::notify(&app, notification).await
}

#[cfg(target_os = "macos")]
pub(crate) use platform::{
    bind_delegate, install_delegate, receive_peer_open, IllustrationNotificationJobs,
    NOTIFICATION_OPEN_PATH,
};

#[cfg(not(target_os = "macos"))]
mod platform {
    use super::{AppHandle, IllustrationNotification, IllustrationNotificationPermission};

    pub(super) async fn permission(
        _app: &AppHandle,
        _request: bool,
    ) -> IllustrationNotificationPermission {
        IllustrationNotificationPermission::Unsupported
    }

    pub(super) async fn notify(_app: &AppHandle, _notification: IllustrationNotification) -> bool {
        false
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{
        notification_identifier, valid_id, AppHandle, IllustrationNotification,
        IllustrationNotificationPermission as Permission, IllustrationNotificationTarget,
        IDENTIFIER_PREFIX,
    };
    use crate::app_instance::{self, InstanceRecord};
    use crate::{project_manager::ProjectManager, project_operations::require_workspace};
    use block2::{DynBlock, RcBlock};
    use objc2::{
        define_class, msg_send, rc::Retained, runtime::ProtocolObject, sel, AnyThread,
        DefinedClass, MainThreadMarker,
    };
    use objc2_app_kit::{
        NSApplication, NSApplicationActivationOptions, NSRunningApplication, NSWorkspace,
    };
    use objc2_foundation::{NSBundle, NSError, NSObject, NSObjectProtocol, NSString};
    use objc2_user_notifications::{
        UNAuthorizationOptions, UNAuthorizationStatus, UNMutableNotificationContent,
        UNNotificationDefaultActionIdentifier, UNNotificationRequest, UNNotificationResponse,
        UNNotificationSettings, UNUserNotificationCenter, UNUserNotificationCenterDelegate,
    };
    use serde::{Deserialize, Serialize};
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::path::Path;
    use std::ptr::NonNull;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    use tauri::{Emitter, Manager};
    use tokio::sync::oneshot;

    const CALL_TIMEOUT: Duration = Duration::from_secs(8);
    const PROMPT_TIMEOUT: Duration = Duration::from_secs(180);
    const OPEN_EVENT: &str = "storybook-illustration-notification-open";
    pub(crate) const NOTIFICATION_OPEN_PATH: &str = "/peer/illustration-notification/open";

    #[derive(Clone, Default)]
    pub(crate) struct IllustrationNotificationJobs(Arc<Mutex<HashMap<String, PostedNotification>>>);

    struct PostedNotification {
        target: IllustrationNotificationTarget,
        submitted: bool,
    }

    impl IllustrationNotificationJobs {
        fn reserve(&self, identifier: &str, target: IllustrationNotificationTarget) -> bool {
            self.0.lock().is_ok_and(|mut jobs| {
                let std::collections::hash_map::Entry::Vacant(entry) =
                    jobs.entry(identifier.to_owned())
                else {
                    return false;
                };
                entry.insert(PostedNotification {
                    target,
                    submitted: false,
                });
                true
            })
        }

        fn complete(&self, identifier: &str, accepted: bool) {
            if let Ok(mut jobs) = self.0.lock() {
                if accepted {
                    if let Some(job) = jobs.get_mut(identifier) {
                        job.submitted = true;
                    }
                } else {
                    jobs.remove(identifier);
                }
            }
        }

        fn submitted_target(
            &self,
            click: &NotificationClick,
        ) -> Option<IllustrationNotificationTarget> {
            let jobs = self.0.lock().ok()?;
            let entry = jobs.get(&notification_identifier(&click.workspace_id, &click.job_id))?;
            entry.submitted.then(|| entry.target.clone())
        }
    }

    #[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct NotificationClick {
        workspace_id: String,
        job_id: String,
    }

    impl NotificationClick {
        fn from_response(is_default: bool, identifier: &str) -> Option<Self> {
            if !is_default {
                return None;
            }
            let (workspace_id, job_id) = identifier
                .strip_prefix(IDENTIFIER_PREFIX)?
                .split_once('.')?;
            let click = Self {
                workspace_id: workspace_id.into(),
                job_id: job_id.into(),
            };
            click.is_valid().then_some(click)
        }

        fn is_valid(&self) -> bool {
            valid_id(&self.workspace_id, 128) && valid_id(&self.job_id, 128)
        }
    }

    #[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
    #[serde(rename_all = "camelCase")]
    enum PeerPhase {
        Verify,
        Open,
    }

    #[derive(Deserialize, Serialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct PeerNotificationClick {
        click: NotificationClick,
        source_instance_id: String,
        phase: PeerPhase,
    }

    #[derive(Default)]
    struct DelegateState {
        app: Option<AppHandle>,
        early_clicks: Vec<NotificationClick>,
    }

    define_class!(
        // NSObject imposes no special subclassing requirements. The callback state is synchronized.
        #[unsafe(super = NSObject)]
        #[ivars = Mutex<DelegateState>]
        struct StorybookNotificationDelegate;

        unsafe impl NSObjectProtocol for StorybookNotificationDelegate {}

        unsafe impl UNUserNotificationCenterDelegate for StorybookNotificationDelegate {
            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn did_receive_response(
                &self,
                _center: &UNUserNotificationCenter,
                response: &UNNotificationResponse,
                completion: &DynBlock<dyn Fn()>,
            ) {
                // This exported constant is immutable and owned by UserNotifications.
                let is_default = &*response.actionIdentifier() == unsafe { UNNotificationDefaultActionIdentifier };
                let click = if is_default {
                    let identifier = response.notification().request().identifier().to_string();
                    NotificationClick::from_response(true, &identifier)
                } else {
                    None
                };
                completion.call(());
                if let Some(click) = click {
                    self.dispatch(click);
                }
            }
        }
    );

    impl StorybookNotificationDelegate {
        fn new() -> Retained<Self> {
            let delegate = Self::alloc().set_ivars(Mutex::new(DelegateState::default()));
            // The superclass initializer takes no parameters and returns this initialized object.
            unsafe { msg_send![super(delegate), init] }
        }

        fn dispatch(&self, click: NotificationClick) {
            let Ok(mut state) = self.ivars().lock() else {
                return;
            };
            if let Some(app) = state.app.clone() {
                drop(state);
                tauri::async_runtime::spawn(route_click(app, click));
            } else if state.early_clicks.len() < 8 {
                state.early_clicks.push(click);
            }
        }
    }

    thread_local! {
        // UNUserNotificationCenter's delegate property is weak.
        static NOTIFICATION_DELEGATE: RefCell<Option<Retained<StorybookNotificationDelegate>>> = const { RefCell::new(None) };
    }

    pub(crate) fn install_delegate(bundle_identifier: &str) {
        if MainThreadMarker::new().is_none() || is_application_bundle(bundle_identifier).is_none() {
            return;
        }
        NOTIFICATION_DELEGATE.with(|retained| {
            if retained.borrow().is_none() {
                let delegate = StorybookNotificationDelegate::new();
                UNUserNotificationCenter::currentNotificationCenter()
                    .setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
                retained.replace(Some(delegate));
            }
        });
    }

    pub(crate) fn bind_delegate(app: &AppHandle) {
        NOTIFICATION_DELEGATE.with(|retained| {
            let retained = retained.borrow();
            let Some(delegate) = retained.as_ref() else {
                return;
            };
            let pending = {
                let Ok(mut state) = delegate.ivars().lock() else {
                    return;
                };
                state.app = Some(app.clone());
                std::mem::take(&mut state.early_clicks)
            };
            for click in pending {
                tauri::async_runtime::spawn(route_click(app.clone(), click));
            }
        });
    }

    fn unique_workspace<'a>(
        instances: &'a [InstanceRecord],
        workspace_id: &str,
    ) -> Option<&'a InstanceRecord> {
        let mut owners = instances
            .iter()
            .filter(|instance| instance.workspace_id.as_deref() == Some(workspace_id));
        let owner = owners.next()?;
        owners.next().is_none().then_some(owner)
    }

    fn same_instance(left: &InstanceRecord, right: &InstanceRecord) -> bool {
        left.instance_id == right.instance_id
            && left.pid == right.pid
            && left.port == right.port
            && left.peer_token == right.peer_token
    }

    async fn current_instances(app: &AppHandle) -> Option<Vec<InstanceRecord>> {
        let app = app.clone();
        tauri::async_runtime::spawn_blocking(move || app_instance::live_instances(&app))
            .await
            .ok()?
            .ok()
    }

    fn running_instance(
        pid: u32,
        bundle_identifier: &str,
    ) -> Option<Retained<NSRunningApplication>> {
        let application = NSRunningApplication::runningApplicationWithProcessIdentifier(
            i32::try_from(pid).ok()?,
        )?;
        (application.bundleIdentifier()?.to_string() == bundle_identifier).then_some(application)
    }

    async fn yield_activation(app: &AppHandle, target_pid: u32) {
        on_main(app, CALL_TIMEOUT, move |app, reply| {
            if let Some(mtm) = MainThreadMarker::new() {
                let source = NSApplication::sharedApplication(mtm);
                if source.isActive()
                    && source.respondsToSelector(sel!(yieldActivationToApplication:))
                {
                    if let Some(target) = running_instance(target_pid, &app.config().identifier) {
                        source.yieldActivationToApplication(&target);
                    }
                }
            }
            let _ = reply.send(());
        })
        .await;
    }

    async fn post_click(
        client: &reqwest::Client,
        target: &InstanceRecord,
        message: &PeerNotificationClick,
    ) -> bool {
        let Ok(bytes) = serde_json::to_vec(message) else {
            return false;
        };
        client
            .post(format!(
                "http://127.0.0.1:{}{NOTIFICATION_OPEN_PATH}",
                target.port
            ))
            .bearer_auth(&target.peer_token)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(bytes)
            .send()
            .await
            .is_ok_and(|result| result.status() == reqwest::StatusCode::NO_CONTENT)
    }

    async fn route_click(app: AppHandle, click: NotificationClick) {
        let Ok(local) = app_instance::local_record(&app) else {
            return;
        };
        let Some(instances) = current_instances(&app).await else {
            return;
        };
        let Some(target) = unique_workspace(&instances, &click.workspace_id) else {
            return;
        };
        if same_instance(target, &local) {
            open_submitted(&app, click, None).await;
            return;
        }
        if target.pid == local.pid || !instances.iter().any(|entry| same_instance(entry, &local)) {
            return;
        }
        let Ok(client) = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(1))
            .timeout(Duration::from_secs(4))
            .build()
        else {
            return;
        };
        let mut message = PeerNotificationClick {
            click,
            source_instance_id: local.instance_id,
            phase: PeerPhase::Verify,
        };
        if post_click(&client, target, &message).await {
            yield_activation(&app, target.pid).await;
            message.phase = PeerPhase::Open;
            post_click(&client, target, &message).await;
        }
    }

    pub(crate) async fn receive_peer_open(app: &AppHandle, body: &[u8]) -> bool {
        let Ok(message) = serde_json::from_slice::<PeerNotificationClick>(body) else {
            return false;
        };
        if !message.click.is_valid() || !valid_id(&message.source_instance_id, 128) {
            return false;
        }
        let Ok(local) = app_instance::local_record(app) else {
            return false;
        };
        let Some(instances) = current_instances(app).await else {
            return false;
        };
        if !unique_workspace(&instances, &message.click.workspace_id)
            .is_some_and(|owner| same_instance(owner, &local))
        {
            return false;
        }
        let Some(source) = instances.iter().find(|record| {
            record.instance_id == message.source_instance_id && record.pid != local.pid
        }) else {
            return false;
        };
        if message.phase == PeerPhase::Verify {
            return require_workspace(&app.state::<ProjectManager>(), &message.click.workspace_id)
                .is_ok()
                && app
                    .state::<IllustrationNotificationJobs>()
                    .submitted_target(&message.click)
                    .is_some();
        }
        open_submitted(app, message.click, Some(source.pid)).await
    }

    fn activate_window(app: &AppHandle, application: &NSApplication, source_pid: Option<u32>) {
        let current = NSRunningApplication::currentApplication();
        if let Some(source) =
            source_pid.and_then(|pid| running_instance(pid, &app.config().identifier))
        {
            if current.respondsToSelector(sel!(activateFromApplication:options:))
                && current.activateFromApplication_options(
                    &source,
                    NSApplicationActivationOptions::empty(),
                )
            {
                return;
            }
        }
        if application.respondsToSelector(sel!(activate)) {
            application.activate();
        } else {
            #[allow(deprecated)]
            application.activateIgnoringOtherApps(true);
        }
    }

    async fn open_submitted(
        app: &AppHandle,
        click: NotificationClick,
        source_pid: Option<u32>,
    ) -> bool {
        on_main(app, CALL_TIMEOUT, move |app, reply| {
            let manager = app.state::<ProjectManager>();
            let active = manager.active_workspace.borrow();
            let opened = (|| {
                if active.as_deref() != Some(click.workspace_id.as_str()) {
                    return None;
                }
                let target = app
                    .state::<IllustrationNotificationJobs>()
                    .submitted_target(&click)?;
                let window = app.get_webview_window("main")?;
                let application = NSApplication::sharedApplication(MainThreadMarker::new()?);
                application.unhideWithoutActivation();
                window.show().ok()?;
                let _ = window.unminimize();
                activate_window(&app, &application, source_pid);
                let _ = window.set_focus();
                app.emit_to(
                    tauri::EventTarget::webview_window("main"),
                    OPEN_EVENT,
                    target,
                )
                .ok()
            })()
            .is_some();
            let _ = reply.send(opened);
        })
        .await
        .unwrap_or(false)
    }

    fn configured_application_bundle(
        expected: &str,
        actual: &str,
        bundle: &Path,
        executable: &Path,
    ) -> bool {
        !expected.is_empty()
            && expected == actual
            && bundle
                .extension()
                .is_some_and(|extension| extension == "app")
            && executable.parent() == Some(bundle.join("Contents/MacOS").as_path())
    }

    fn is_application_bundle(expected: &str) -> Option<()> {
        let bundle = NSBundle::mainBundle();
        let identifier = bundle.bundleIdentifier()?.to_string();
        let bundle_path = Path::new(&bundle.bundlePath().to_string())
            .canonicalize()
            .ok()?;
        let executable = std::env::current_exe().ok()?.canonicalize().ok()?;
        configured_application_bundle(expected, &identifier, &bundle_path, &executable)
            .then_some(())
    }

    fn other_application_is_frontmost(
        own_id: &str,
        own_pid: u32,
        foreground_id: Option<&str>,
        foreground_pid: i32,
    ) -> bool {
        foreground_pid > 0 && foreground_pid as u32 != own_pid && foreground_id != Some(own_id)
    }

    fn backgrounded(bundle_identifier: &str) -> bool {
        NSWorkspace::sharedWorkspace()
            .frontmostApplication()
            .is_some_and(|active| {
                let identifier = active
                    .bundleIdentifier()
                    .map(|identifier| identifier.to_string());
                other_application_is_frontmost(
                    bundle_identifier,
                    std::process::id(),
                    identifier.as_deref(),
                    active.processIdentifier(),
                )
            })
    }

    async fn on_main<T: Send + 'static>(
        app: &AppHandle,
        deadline: Duration,
        run: impl FnOnce(AppHandle, oneshot::Sender<T>) + Send + 'static,
    ) -> Option<T> {
        let (reply, result) = oneshot::channel();
        let handle = app.clone();
        app.run_on_main_thread(move || {
            if !reply.is_closed() {
                run(handle, reply);
            }
        })
        .ok()?;
        tokio::time::timeout(deadline, result).await.ok()?.ok()
    }

    fn reply_once<T>(reply: &Mutex<Option<oneshot::Sender<T>>>, value: T) {
        if let Some(reply) = reply.lock().ok().and_then(|mut reply| reply.take()) {
            let _ = reply.send(value);
        }
    }

    fn permission_from_status(status: UNAuthorizationStatus) -> Permission {
        match status {
            UNAuthorizationStatus::NotDetermined => Permission::NotDetermined,
            UNAuthorizationStatus::Denied => Permission::Denied,
            UNAuthorizationStatus::Authorized
            | UNAuthorizationStatus::Provisional
            | UNAuthorizationStatus::Ephemeral => Permission::Granted,
            _ => Permission::Unsupported,
        }
    }

    async fn read_permission(app: &AppHandle) -> Permission {
        on_main(app, CALL_TIMEOUT, |app, reply| {
            // Calling UserNotifications from an unbundled binary can raise an Objective-C exception.
            if is_application_bundle(&app.config().identifier).is_none() {
                let _ = reply.send(Permission::Unsupported);
                return;
            }
            let reply = Mutex::new(Some(reply));
            let completion = RcBlock::new(move |settings: NonNull<UNNotificationSettings>| {
                // UserNotifications owns the settings for the duration of this callback.
                let status = unsafe { settings.as_ref() }.authorizationStatus();
                reply_once(&reply, permission_from_status(status));
            });
            UNUserNotificationCenter::currentNotificationCenter()
                .getNotificationSettingsWithCompletionHandler(&completion);
        })
        .await
        .unwrap_or(Permission::Unsupported)
    }

    pub(super) async fn permission(app: &AppHandle, request: bool) -> Permission {
        let current = read_permission(app).await;
        if !request || current != Permission::NotDetermined {
            return current;
        }
        on_main(app, PROMPT_TIMEOUT, |_, reply| {
            let reply = Mutex::new(Some(reply));
            let completion = RcBlock::new(move |_, _| reply_once(&reply, ()));
            UNUserNotificationCenter::currentNotificationCenter()
                .requestAuthorizationWithOptions_completionHandler(
                    UNAuthorizationOptions::Alert,
                    &completion,
                );
        })
        .await;
        read_permission(app).await
    }

    pub(super) async fn notify(app: &AppHandle, notification: IllustrationNotification) -> bool {
        if require_workspace(&app.state::<ProjectManager>(), &notification.workspace_id).is_err()
            || read_permission(app).await != Permission::Granted
        {
            return false;
        }
        on_main(app, CALL_TIMEOUT, move |app, reply| {
            let id = notification.identifier();
            let content = UNMutableNotificationContent::new();
            content.setTitle(&NSString::from_str(notification.title.trim()));
            content.setBody(&NSString::from_str(notification.body.trim()));
            content.setSound(None);
            let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
                &NSString::from_str(&id),
                &content,
                None,
            );

            let jobs = app.state::<IllustrationNotificationJobs>().inner().clone();
            let manager = app.state::<ProjectManager>();
            // Hold the active-workspace read guard through the immediate OS submission.
            let active = manager.active_workspace.borrow();
            if reply.is_closed()
                || active.as_deref() != Some(notification.workspace_id.as_str())
                || !backgrounded(&app.config().identifier)
                || !jobs.reserve(&id, notification.target())
            {
                let _ = reply.send(false);
                return;
            }
            let reply = Mutex::new(Some(reply));
            let completion = RcBlock::new(move |error: *mut NSError| {
                let accepted = error.is_null();
                jobs.complete(&id, accepted);
                reply_once(&reply, accepted);
            });
            UNUserNotificationCenter::currentNotificationCenter()
                .addNotificationRequest_withCompletionHandler(&request, Some(&completion));
        })
        .await
        .unwrap_or(false)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn requires_matching_bundle_identifier_and_packaged_executable() {
            let bundle = Path::new("/tmp/Studio.app");
            let executable = bundle.join("Contents/MacOS/storybook");
            assert!(configured_application_bundle(
                "com.example.studio",
                "com.example.studio",
                bundle,
                &executable
            ));
            assert!(!configured_application_bundle(
                "com.example.studio",
                "com.example.other",
                bundle,
                &executable
            ));
            assert!(!configured_application_bundle(
                "com.example.studio",
                "com.example.studio",
                bundle,
                Path::new("/src/target/debug/storybook")
            ));
        }

        #[test]
        fn suppresses_foreground_storybook_even_from_another_process() {
            let studio = "com.example.studio";
            assert!(!other_application_is_frontmost(
                studio,
                100,
                Some(studio),
                100
            ));
            assert!(!other_application_is_frontmost(
                studio,
                100,
                Some(studio),
                101
            ));
            assert!(!other_application_is_frontmost(studio, 100, None, 100));
            assert!(!other_application_is_frontmost(studio, 100, None, -1));
            assert!(other_application_is_frontmost(
                studio,
                100,
                Some("com.apple.finder"),
                101
            ));
        }

        #[test]
        fn a_job_has_one_reservation_until_submission_fails() {
            let jobs = IllustrationNotificationJobs::default();
            let click =
                NotificationClick::from_response(true, "storyboard.illustration.book.job").unwrap();
            let target = IllustrationNotificationTarget {
                workspace_id: "book".into(),
                job_id: "job".into(),
                page_id: "page-2".into(),
                region_id: Some("image-2".into()),
                language: "zh-CN".into(),
            };
            let key = notification_identifier(&click.workspace_id, &click.job_id);
            assert!(jobs.reserve(&key, target.clone()));
            assert!(!jobs.clone().reserve(&key, target.clone()));
            assert_eq!(jobs.submitted_target(&click), None);
            jobs.complete(&key, false);
            assert!(jobs.reserve(&key, target.clone()));
            jobs.complete(&key, true);
            for _ in 0..2 {
                assert_eq!(jobs.submitted_target(&click), Some(target.clone()));
            }
            let different_book = NotificationClick {
                workspace_id: "other".into(),
                ..click
            };
            assert_eq!(jobs.submitted_target(&different_book), None);
            assert_eq!(
                serde_json::to_value(target).unwrap(),
                serde_json::json!({
                    "workspaceId":"book", "jobId":"job", "pageId":"page-2", "regionId":"image-2", "language":"zh-CN"
                })
            );
        }

        #[test]
        fn only_a_default_click_for_an_exact_storybook_notification_can_route() {
            let delegate = StorybookNotificationDelegate::new();
            assert!(delegate.respondsToSelector(
                sel!(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:)
            ));
            let identifier = "storyboard.illustration.book.job";
            assert!(NotificationClick::from_response(false, identifier).is_none());
            assert!(NotificationClick::from_response(true, identifier).is_some());
            for invalid in [
                "storyboard.illustration.book.job.extra",
                "storyboard.illustration.book",
                "storyboard.illustration../book.job",
                "foreign.book.job",
            ] {
                assert!(NotificationClick::from_response(true, invalid).is_none());
            }
            let mut registry = vec![InstanceRecord {
                instance_id: "original".into(),
                port: 65500,
                peer_token: "synthetic".into(),
                workspace_id: Some("book".into()),
                project_name: None,
                project_path: None,
                pid: 17,
            }];
            assert_eq!(unique_workspace(&registry, "book").unwrap().pid, 17);
            assert!(unique_workspace(&registry, "other").is_none());
            let mut duplicate = registry[0].clone();
            duplicate.pid = 18;
            duplicate.instance_id = "duplicate".into();
            registry.push(duplicate);
            assert!(unique_workspace(&registry, "book").is_none());
        }

        #[test]
        fn maps_mac_notification_status_to_the_wire_contract() {
            assert_eq!(
                permission_from_status(UNAuthorizationStatus::NotDetermined),
                Permission::NotDetermined
            );
            assert_eq!(
                permission_from_status(UNAuthorizationStatus::Denied),
                Permission::Denied
            );
            for status in [
                UNAuthorizationStatus::Authorized,
                UNAuthorizationStatus::Provisional,
                UNAuthorizationStatus::Ephemeral,
            ] {
                assert_eq!(permission_from_status(status), Permission::Granted);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn accepts_only_bounded_content_in_the_exact_notification_shape() {
        let mut notification: IllustrationNotification = serde_json::from_value(json!({
            "workspaceId":"book-1", "jobId":"job-1", "pageId":"cover", "language":"zh-CN",
            "title":"插画已就绪", "body":"可以检查封面。",
        }))
        .unwrap();
        assert!(notification.is_valid());
        assert_eq!(
            notification.identifier(),
            "storyboard.illustration.book-1.job-1"
        );
        notification.title = "🦊".repeat(64);
        assert!(notification.is_valid());
        notification.title.push('x');
        assert!(!notification.is_valid());
        notification.title = "Illustration ready".into();
        notification.body = "Line\0break".into();
        assert!(!notification.is_valid());
        notification.body = "Ready for review".into();
        notification.workspace_id = "../book-1".into();
        assert!(!notification.is_valid());
    }

    #[test]
    fn permission_values_are_camel_case_strings() {
        use IllustrationNotificationPermission::*;
        assert_eq!(serde_json::to_value(Unsupported).unwrap(), "unsupported");
        assert_eq!(
            serde_json::to_value(NotDetermined).unwrap(),
            "notDetermined"
        );
        assert_eq!(serde_json::to_value(Denied).unwrap(), "denied");
        assert_eq!(serde_json::to_value(Granted).unwrap(), "granted");
    }
}
