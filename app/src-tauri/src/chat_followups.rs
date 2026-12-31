use serde_json::{json, Value};
use std::collections::VecDeque;
use std::sync::Mutex;
use tokio::sync::Notify;

struct Pending {
    accepted: Vec<String>,
    queue: VecDeque<String>,
    remaining_units: usize,
    has_message: bool,
    closed: bool,
}

/// One inbox for a Storybook chat request, shared by its physical model turns.
pub(crate) struct ChatFollowups {
    pending: Mutex<Pending>,
    ready: Notify,
}

impl ChatFollowups {
    pub(crate) fn new(remaining_units: usize, has_message: bool) -> Self {
        Self {
            pending: Mutex::new(Pending {
                accepted: Vec::new(),
                queue: VecDeque::new(),
                remaining_units,
                has_message,
                closed: false,
            }),
            ready: Notify::new(),
        }
    }

    pub(crate) fn append(&self, message: String) -> Result<(), String> {
        let mut pending = self.pending.lock().map_err(|_| "CODEX_REQUEST_FAILED")?;
        if pending.closed {
            return Err("STORYBOARD_FOLLOWUP_NOT_ACTIVE".into());
        }
        let separator_units = if pending.has_message { 2 } else { 0 };
        pending.remaining_units = pending
            .remaining_units
            .checked_sub(message.encode_utf16().count() + separator_units)
            .ok_or("STORYBOARD_FOLLOWUP_TOO_LONG")?;
        pending.has_message = true;
        pending.accepted.push(message.clone());
        pending.queue.push_back(message);
        self.ready.notify_one();
        Ok(())
    }

    pub(crate) async fn next(&self) -> Result<String, String> {
        loop {
            {
                let mut pending = self.pending.lock().map_err(|_| "CODEX_REQUEST_FAILED")?;
                if let Some(message) = pending.queue.pop_front() {
                    return Ok(message);
                }
                if pending.closed {
                    return Err("STORYBOARD_FOLLOWUP_NOT_ACTIVE".into());
                }
            }
            self.ready.notified().await;
        }
    }

    pub(crate) fn put_back(&self, message: String) -> Result<(), String> {
        let mut pending = self.pending.lock().map_err(|_| "CODEX_REQUEST_FAILED")?;
        pending.queue.push_front(message);
        self.ready.notify_one();
        Ok(())
    }

    /// Decide under one lock whether to continue or hand the final result to the editor.
    pub(crate) fn take_pending(&self, finishing: bool) -> Result<Vec<String>, String> {
        let mut pending = self.pending.lock().map_err(|_| "CODEX_REQUEST_FAILED")?;
        if finishing && pending.queue.is_empty() {
            pending.closed = true;
        }
        Ok(pending.queue.drain(..).collect())
    }

    pub(crate) fn complete_message(&self, mut original: String) -> Result<String, String> {
        let pending = self.pending.lock().map_err(|_| "CODEX_REQUEST_FAILED")?;
        for message in &pending.accepted {
            if !original.is_empty() {
                original.push_str("\n\n");
            }
            original.push_str(message);
        }
        Ok(original)
    }
}

pub(crate) fn followup_input(messages: &[String]) -> Value {
    let text = json!({
        "additionalUserInstructions": messages,
        "instruction": "Continue the original editing request and incorporate these newer user instructions in order. Resolve conflicts in favor of the latest instruction. Earlier staged changes have not been applied. Stage the complete revised edit with the editor tools if the user still wants changes."
    });
    json!({"type": "text", "text": text.to_string(), "text_elements": []})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn rejected_delivery_keeps_order_and_finishing_closes_admission() {
        let inbox = ChatFollowups::new(24, true);
        inbox.append("first".into()).unwrap();
        inbox.append("second".into()).unwrap();
        let first = inbox.next().await.unwrap();
        inbox.put_back(first).unwrap();
        assert_eq!(inbox.take_pending(true).unwrap(), ["first", "second"]);
        inbox.append("third".into()).unwrap();
        assert_eq!(inbox.take_pending(true).unwrap(), ["third"]);
        assert!(inbox.take_pending(true).unwrap().is_empty());
        assert_eq!(
            inbox.append("late".into()),
            Err("STORYBOARD_FOLLOWUP_NOT_ACTIVE".into())
        );
        assert_eq!(
            inbox.complete_message("start".into()).unwrap(),
            "start\n\nfirst\n\nsecond\n\nthird"
        );
    }
}
