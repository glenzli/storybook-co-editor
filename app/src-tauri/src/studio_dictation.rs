use crate::codex_app_server::validate_model_choice;
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::{ipc::Channel, AppHandle, Manager};
use tokio::sync::oneshot;
use uuid::Uuid;

#[cfg(target_os = "macos")]
mod capture;
mod codex;
mod infer;

const SAMPLE_RATE: u32 = 24_000;
const MAX_PCM_BYTES: usize = SAMPLE_RATE as usize * 2 * 55;
const MAX_TRANSCRIPT_BYTES: usize = 24_000;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DictationProvider {
    Codex,
    Agy,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DictationSource {
    Codex,
    Agy,
    InferRuntime,
}

#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DictationUpdate {
    Listening,
    Transcribing {
        source: DictationSource,
    },
    CodexAudio {
        answer: String,
        wav: String,
    },
    Partial {
        text: String,
    },
    Finished {
        text: String,
        source: DictationSource,
    },
    Cancelled,
    Error {
        code: String,
    },
}

struct ActiveDictation {
    id: String,
    cancel: oneshot::Sender<()>,
    playback: Option<oneshot::Sender<()>>,
}

#[derive(Default)]
pub struct StudioDictation(Mutex<Option<ActiveDictation>>);

impl StudioDictation {
    fn clear(&self, id: &str) {
        if let Ok(mut active) = self.0.lock() {
            if active.as_ref().is_some_and(|request| request.id == id) {
                active.take();
            }
        }
    }
}

#[tauri::command]
pub fn start_studio_dictation(
    app: AppHandle,
    id: String,
    provider: DictationProvider,
    model: String,
    offer: Option<String>,
    updates: Channel<DictationUpdate>,
) -> Result<(), &'static str> {
    if Uuid::parse_str(&id).is_err()
        || validate_model_choice(&model, None).is_err()
        || matches!(provider, DictationProvider::Codex)
            && !offer
                .as_ref()
                .is_some_and(|sdp| sdp.lines().next() == Some("v=0") && sdp.len() <= 48_000)
        || matches!(provider, DictationProvider::Agy) && offer.is_some()
    {
        return Err("DICTATION_INVALID_REQUEST");
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, updates);
        Err("DICTATION_UNAVAILABLE")
    }
    #[cfg(target_os = "macos")]
    {
        let manager = app.state::<StudioDictation>();
        let mut active = manager.0.lock().map_err(|_| "DICTATION_FAILED")?;
        if active.is_some() {
            return Err("DICTATION_BUSY");
        }
        let (cancel, cancelled) = oneshot::channel();
        let (playback_tx, playback) = oneshot::channel();
        let recording = capture::start(&id, updates.clone())?;
        *active = Some(ActiveDictation {
            id: id.clone(),
            cancel,
            playback: Some(playback_tx),
        });
        drop(active);
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let update = tokio::select! {
                biased;
                _ = cancelled => DictationUpdate::Cancelled,
                result = async {
                    let pcm = recording.await.map_err(|_| "DICTATION_FAILED")??;
                    let Some(pcm) = pcm else { return Ok::<_, &'static str>(None); };
                    let wav = encode_wav(&pcm)?;
                    match provider {
                        DictationProvider::Codex => {
                            let _ = updates.send(DictationUpdate::Transcribing { source: DictationSource::Codex });
                            let text = codex::transcribe(&model, offer.unwrap_or_default(), wav, playback, &updates).await?;
                            Ok(Some((text, DictationSource::Codex)))
                        }
                        DictationProvider::Agy => {
                            let _ = updates.send(DictationUpdate::Transcribing { source: DictationSource::Agy });
                            match crate::agy_chat::transcribe_audio(&model, &wav).await {
                                Ok(text) => Ok(Some((text, DictationSource::Agy))),
                                Err(_) => {
                                    let _ = updates.send(DictationUpdate::Transcribing { source: DictationSource::InferRuntime });
                                    let text = infer::transcribe(wav).await?;
                                    Ok(Some((text, DictationSource::InferRuntime)))
                                }
                            }
                        }
                    }
                } => match result {
                    Ok(Some((text, source))) => match checked_transcript(text) {
                        Ok(text) => DictationUpdate::Finished { text, source },
                        Err(code) => DictationUpdate::Error { code: code.into() },
                    },
                    Ok(None) => DictationUpdate::Cancelled,
                    Err(code) => DictationUpdate::Error { code: code.into() },
                },
            };
            app.state::<StudioDictation>().clear(&id);
            let _ = updates.send(update);
        });
        Ok(())
    }
}

#[tauri::command]
pub fn stop_studio_dictation(
    app: AppHandle,
    id: String,
    discard: bool,
) -> Result<(), &'static str> {
    if Uuid::parse_str(&id).is_err() {
        return Err("DICTATION_INVALID_REQUEST");
    }
    let manager = app.state::<StudioDictation>();
    let mut active = manager.0.lock().map_err(|_| "DICTATION_FAILED")?;
    if active.as_ref().is_none_or(|request| request.id != id) {
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    capture::stop(&id, discard)?;
    if discard {
        if let Some(request) = active.take() {
            let _ = request.cancel.send(());
        }
    }
    Ok(())
}

#[tauri::command]
pub fn studio_dictation_audio_played(app: AppHandle, id: String) {
    let manager = app.state::<StudioDictation>();
    let Ok(mut active) = manager.0.lock() else {
        return;
    };
    if let Some(request) = active.as_mut().filter(|request| request.id == id) {
        if let Some(playback) = request.playback.take() {
            let _ = playback.send(());
        }
    }
}

fn encode_wav(pcm: &[u8]) -> Result<Vec<u8>, &'static str> {
    if pcm.is_empty() || pcm.len() > MAX_PCM_BYTES || pcm.len() % 2 != 0 {
        return Err("DICTATION_FAILED");
    }
    let size = pcm.len() as u32;
    let mut wav = Vec::with_capacity(44 + pcm.len());
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + size).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
    wav.extend_from_slice(&1u16.to_le_bytes()); // mono
    wav.extend_from_slice(&SAMPLE_RATE.to_le_bytes());
    wav.extend_from_slice(&(SAMPLE_RATE * 2).to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&size.to_le_bytes());
    wav.extend_from_slice(pcm);
    Ok(wav)
}

fn checked_transcript(text: String) -> Result<String, &'static str> {
    let text = text.trim();
    if text.is_empty() {
        return Err("DICTATION_NO_SPEECH");
    }
    if text.len() > MAX_TRANSCRIPT_BYTES
        || text
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\t' | '\n' | '\r'))
    {
        return Err("DICTATION_FAILED");
    }
    Ok(text.to_owned())
}
