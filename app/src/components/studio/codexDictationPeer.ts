const UNAVAILABLE = 'DICTATION_CODEX_UNAVAILABLE';

export function createCodexDictationPeer() {
  const context = new AudioContext({ sampleRate: 24_000 });
  const peer = new RTCPeerConnection({ iceServers: [] });
  const destination = context.createMediaStreamDestination();
  peer.addTrack(destination.stream.getAudioTracks()[0], destination.stream);
  const events = peer.createDataChannel('oai-events');
  let started = false;
  let ready: (() => void) | undefined;
  let rejectReady: ((error: Error) => void) | undefined;
  const checkReady = () => {
    if (started && events.readyState === 'open' && peer.connectionState === 'connected') ready?.();
    if (peer.connectionState === 'failed' || peer.connectionState === 'closed') rejectReady?.(new Error(UNAVAILABLE));
  };
  peer.addEventListener('connectionstatechange', checkReady);
  events.addEventListener('open', checkReady);
  events.addEventListener('message', event => {
    try {
      if (JSON.parse(String(event.data)).type === 'session.started') started = true;
    } catch { return; }
    checkReady();
  });
  // Resuming here keeps the audio source tied to the click that started dictation.
  const resume = context.resume();
  void resume.catch(() => {});

  return {
    async offer() {
      await peer.setLocalDescription(await peer.createOffer());
      const description = peer.localDescription?.sdp;
      if (!description) throw new Error(UNAVAILABLE);
      return description;
    },
    async play(answer: string, wav: string) {
      await peer.setRemoteDescription({ type: 'answer', sdp: answer });
      await resume;
      const buffer = await context.decodeAudioData(Uint8Array.from(atob(wav), value => value.charCodeAt(0)).buffer);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          ready = resolve;
          rejectReady = reject;
          timer = setTimeout(() => reject(new Error(UNAVAILABLE)), 18_000);
          checkReady();
        });
      } finally {
        clearTimeout(timer);
        ready = undefined;
        rejectReady = undefined;
      }

      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(destination);
      await new Promise<void>(resolve => {
        source.onended = () => resolve();
        source.start(context.currentTime + 1);
      });
    },
    close() {
      rejectReady?.(new Error(UNAVAILABLE));
      peer.close();
      destination.stream.getTracks().forEach(track => track.stop());
      void context.close().catch(() => {});
    },
  };
}
