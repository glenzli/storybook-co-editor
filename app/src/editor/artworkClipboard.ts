import { useCallback, useEffect, useRef, useState } from 'react';

export type ArtworkClipboardFocus = { kind: 'canvas' } | { kind: 'thumbnail'; pageId: string };

export function artworkClipboardFocus(target: EventTarget | null): ArtworkClipboardFocus | undefined {
  if (!(target instanceof Element) || target.closest(
    'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="menu"], [role="dialog"], [data-storybook-studio], [data-canvas-tools], [data-region-kind="text"], [data-region-kind="decoration"]',
  )) return;
  const thumbnail = target.closest<HTMLElement>('[data-page-thumbnail-id]');
  if (thumbnail?.dataset.pageThumbnailId) return { kind: 'thumbnail', pageId: thumbnail.dataset.pageThumbnailId };
  if (target.closest('[data-canvas-workspace]')) return { kind: 'canvas' };
}

export function artworkClipboardAction(event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'isComposing' | 'defaultPrevented'>) {
  if (event.defaultPrevented || event.isComposing || !(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
  const key = event.key.toLowerCase();
  return key === 'c' ? 'copy' : key === 'v' ? 'paste' : undefined;
}

/** Clipboard writes/reads in this window follow the order of user actions. */
export class ArtworkClipboardQueue {
  private tail = Promise.resolve();
  private writing: Promise<unknown> | null = null;

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  write<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.enqueue(operation);
    this.writing = result;
    const clear = () => { if (this.writing === result) this.writing = null; };
    void result.then(clear, clear);
    return result;
  }

  read<T>(operation: () => Promise<T>): Promise<T> {
    const pendingWrite = this.writing;
    return this.enqueue(async () => {
      // If the preceding copy failed, a queued paste must not read an older unrelated image.
      if (pendingWrite) await pendingWrite;
      return operation();
    });
  }
}

type CopyKind = 'artwork' | 'page' | 'trash';
export interface ClipboardCopyNotice {
  kind: CopyKind;
  state: 'copying' | 'copied' | 'error';
  error?: string;
  filename?: string;
}

export function useArtworkClipboard() {
  const [queue] = useState(() => new ArtworkClipboardQueue());
  const copyingRef = useRef(false);
  const [notice, setNotice] = useState<ClipboardCopyNotice | null>(null);

  const copy = useCallback(async (kind: CopyKind, operation: () => Promise<void>, filename?: string) => {
    if (copyingRef.current) return;
    copyingRef.current = true;
    setNotice({ kind, state: 'copying', filename });
    try {
      await queue.write(operation);
      setNotice({ kind, state: 'copied', filename });
    } catch (error) {
      setNotice({ kind, state: 'error', filename, error: error instanceof Error ? error.message : String(error) });
    } finally {
      copyingRef.current = false;
    }
  }, [queue]);

  const read = useCallback(<T,>(operation: () => Promise<T>) => queue.read(operation), [queue]);
  const fail = useCallback((error: string) => {
    if (!copyingRef.current) setNotice({ kind: 'artwork', state: 'error', error });
  }, []);
  useEffect(() => {
    if (!notice || notice.state === 'copying') return;
    const timer = window.setTimeout(() => setNotice(current => current === notice ? null : current), notice.state === 'copied' ? 3000 : 6000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  return { notice, copying: notice?.state === 'copying', copy, read, fail };
}
