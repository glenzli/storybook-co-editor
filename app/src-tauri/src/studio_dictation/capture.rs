use super::{DictationUpdate, MAX_PCM_BYTES};
use std::ffi::{c_char, c_void, CStr, CString};
use tauri::ipc::Channel;
use tokio::sync::oneshot;

type Recording = Result<Option<Vec<u8>>, &'static str>;
type Update = unsafe extern "C" fn(*mut c_void, u8, *const u8, usize, *const c_char);

struct CaptureContext {
    updates: Channel<DictationUpdate>,
    audio: oneshot::Sender<Recording>,
}

extern "C" {
    fn storybook_dictation_start(id: *const c_char, context: *mut c_void, update: Update);
    fn storybook_dictation_stop(id: *const c_char, discard: bool);
}

unsafe extern "C" fn publish(
    context: *mut c_void,
    kind: u8,
    pcm: *const u8,
    length: usize,
    error: *const c_char,
) {
    let context = context.cast::<CaptureContext>();
    if kind == 0 {
        // The recorder owns the box and publishes on the main queue until its terminal event.
        let _ = unsafe { &*context }
            .updates
            .send(DictationUpdate::Listening);
        return;
    }
    let context = unsafe { Box::from_raw(context) };
    let result = match kind {
        1 if !pcm.is_null() && length <= MAX_PCM_BYTES => {
            // The recorder keeps this buffer valid until the callback returns.
            Ok(Some(
                unsafe { std::slice::from_raw_parts(pcm, length) }.to_vec(),
            ))
        }
        2 => Ok(None),
        3 if !error.is_null() => Err(match unsafe { CStr::from_ptr(error) }.to_bytes() {
            b"DICTATION_MIC_PERMISSION" => "DICTATION_MIC_PERMISSION",
            b"DICTATION_MIC_UNAVAILABLE" => "DICTATION_MIC_UNAVAILABLE",
            b"DICTATION_NO_SPEECH" => "DICTATION_NO_SPEECH",
            b"DICTATION_BUSY" => "DICTATION_BUSY",
            b"DICTATION_UNAVAILABLE" => "DICTATION_UNAVAILABLE",
            _ => "DICTATION_FAILED",
        }),
        _ => Err("DICTATION_FAILED"),
    };
    let _ = context.audio.send(result);
}

pub(super) fn start(
    id: &str,
    updates: Channel<DictationUpdate>,
) -> Result<oneshot::Receiver<Recording>, &'static str> {
    let id = CString::new(id).map_err(|_| "DICTATION_INVALID_REQUEST")?;
    let (audio, receiver) = oneshot::channel();
    let context = Box::into_raw(Box::new(CaptureContext { updates, audio }));
    // The recorder copies the ID before dispatching and returns ownership at completion.
    unsafe { storybook_dictation_start(id.as_ptr(), context.cast(), publish) };
    Ok(receiver)
}

pub(super) fn stop(id: &str, discard: bool) -> Result<(), &'static str> {
    let id = CString::new(id).map_err(|_| "DICTATION_INVALID_REQUEST")?;
    unsafe { storybook_dictation_stop(id.as_ptr(), discard) };
    Ok(())
}
