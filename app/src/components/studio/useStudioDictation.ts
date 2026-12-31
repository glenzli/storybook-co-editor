import { Channel, invoke } from '@tauri-apps/api/core';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { createCodexDictationPeer } from './codexDictationPeer';
import type { StudioModelSelection } from './studioModels';

type VoiceSource = 'codex' | 'agy' | 'inferRuntime';
type DictationUpdate =
  | { kind: 'listening' | 'cancelled' }
  | { kind: 'transcribing'; source: VoiceSource }
  | { kind: 'codexAudio'; answer: string; wav: string }
  | { kind: 'partial' | 'finished'; text: string }
  | { kind: 'error'; code: string };

type DictationState = { phase: 'opening' | 'listening' | 'transcribing'; preview: string; source: VoiceSource };
type ActiveDictation = { id: string; dispatched: boolean; peer?: ReturnType<typeof createCodexDictationPeer> };

export function useStudioDictation(
  scope: string | null,
  selection: StudioModelSelection,
  onTranscript: (text: string) => void,
  onError: (error: unknown) => void,
) {
  const [state, setState] = useState<DictationState | null>(null);
  const active = useRef<ActiveDictation | null>(null);
  const callbacks = useRef({ onTranscript, onError });
  useLayoutEffect(() => { callbacks.current = { onTranscript, onError }; }, [onTranscript, onError]);

  const discard = useCallback(() => {
    const request = active.current;
    if (!request) return;
    active.current = null;
    request.peer?.close();
    if (request.dispatched) void invoke('stop_studio_dictation', { id: request.id, discard: true }).catch(() => {});
  }, []);

  useLayoutEffect(() => {
    setState(null);
    return discard;
  }, [scope, discard]);

  const start = async () => {
    if (!scope || active.current) return;
    const provider = selection.provider ?? 'codex';
    const request: ActiveDictation = { id: crypto.randomUUID(), dispatched: false };
    active.current = request;
    setState({ phase: 'opening', preview: '', source: provider });

    const fail = (error: unknown) => {
      if (active.current !== request) return;
      discard();
      setState(null);
      callbacks.current.onError(error);
    };
    try {
      request.peer = provider === 'codex' ? createCodexDictationPeer() : undefined;
      const offer = await request.peer?.offer();
      if (active.current !== request) return;
      const updates = new Channel<DictationUpdate>(event => {
        if (active.current !== request) return;
        switch (event.kind) {
          case 'listening':
            setState({ phase: 'listening', source: provider, preview: '' });
            break;
          case 'transcribing':
            setState({ phase: 'transcribing', source: event.source, preview: '' });
            break;
          case 'codexAudio':
            if (!request.peer) { fail('DICTATION_CODEX_UNAVAILABLE'); break; }
            void request.peer.play(event.answer, event.wav).then(() => {
              if (active.current === request) return invoke('studio_dictation_audio_played', { id: request.id });
            }).catch(() => fail('DICTATION_CODEX_UNAVAILABLE'));
            break;
          case 'partial':
            setState(current => current && { ...current, preview: event.text });
            break;
          case 'finished':
          case 'cancelled':
          case 'error':
            active.current = null;
            request.peer?.close();
            setState(null);
            if (event.kind === 'finished') callbacks.current.onTranscript(event.text);
            if (event.kind === 'error') callbacks.current.onError(event.code);
            break;
        }
      });
      request.dispatched = true;
      await invoke('start_studio_dictation', { id: request.id, provider, model: selection.model, offer, updates });
    } catch (error) {
      fail(request.dispatched ? error : 'DICTATION_CODEX_UNAVAILABLE');
    }
  };

  const stop = () => {
    const request = active.current;
    if (!request) return;
    setState(current => current && { ...current, phase: 'transcribing' });
    void invoke('stop_studio_dictation', { id: request.id, discard: false }).catch(error => {
      if (active.current !== request) return;
      discard();
      setState(null);
      callbacks.current.onError(error);
    });
  };

  const cancel = () => {
    discard();
    setState(null);
  };

  return { state, start, stop, cancel };
}
