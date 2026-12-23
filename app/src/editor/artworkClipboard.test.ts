import { describe, expect, it, vi } from 'vitest';
import { ArtworkClipboardQueue, artworkClipboardAction, artworkClipboardFocus } from './artworkClipboard';

describe('artwork clipboard transfers', () => {
  it('reads after a pending copy and serializes a subsequent copy', async () => {
    const queue = new ArtworkClipboardQueue();
    const order: string[] = [];
    let finish!: () => void;
    const first = queue.write(async () => {
      order.push('copy');
      await new Promise<void>(resolve => { finish = resolve; });
      order.push('copied');
    });
    const paste = queue.read(async () => { order.push('paste'); return 'new image'; });
    const second = queue.write(async () => { order.push('second copy'); });
    await Promise.resolve();
    expect(order).toEqual(['copy']);
    finish();
    await expect(paste).resolves.toBe('new image');
    await Promise.all([first, second]);
    expect(order).toEqual(['copy', 'copied', 'paste', 'second copy']);
  });

  it('does not paste an older clipboard image after a failed pending copy', async () => {
    const queue = new ArtworkClipboardQueue();
    const copy = queue.write(async () => { throw new Error('IMAGE_COPY_FAILED'); });
    const read = vi.fn(async () => 'image');
    const paste = queue.read(read);
    await expect(copy).rejects.toThrow('IMAGE_COPY_FAILED');
    await expect(paste).rejects.toThrow('IMAGE_COPY_FAILED');
    expect(read).not.toHaveBeenCalled();
    await expect(queue.read(read)).resolves.toBe('image');
  });

  it('accepts standard artwork shortcuts only for unmodified primary copy or paste', () => {
    const key = { key: 'c', metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, defaultPrevented: false, isComposing: false };
    expect(artworkClipboardAction(key)).toBe('copy');
    expect(artworkClipboardAction({ ...key, key: 'V', metaKey: false, ctrlKey: true })).toBe('paste');
    for (const flags of [{ shiftKey: true }, { altKey: true }, { isComposing: true }, { defaultPrevented: true }]) {
      expect(artworkClipboardAction({ ...key, ...flags })).toBeUndefined();
    }
    expect(artworkClipboardAction({ ...key, metaKey: false })).toBeUndefined();
  });

  it('resolves only canvas and stable thumbnail focus, excluding ordinary text and studio targets', () => {
    class FocusElement {
      constructor(private readonly kind: 'canvas' | 'thumbnail' | 'blocked' | 'other') {}
      closest(selector: string) {
        if (this.kind === 'blocked' && selector.includes('textarea')) return this;
        if (this.kind === 'thumbnail' && selector === '[data-page-thumbnail-id]') return { dataset: { pageThumbnailId: 'p-2' } };
        if (this.kind === 'canvas' && selector === '[data-canvas-workspace]') return this;
        return null;
      }
    }
    vi.stubGlobal('Element', FocusElement);
    const focus = (kind: ConstructorParameters<typeof FocusElement>[0]) => artworkClipboardFocus(new FocusElement(kind) as unknown as Element);
    try {
      expect(focus('canvas')).toEqual({ kind: 'canvas' });
      expect(focus('thumbnail')).toEqual({ kind: 'thumbnail', pageId: 'p-2' });
      expect(focus('blocked')).toBeUndefined();
      expect(focus('other')).toBeUndefined();
    } finally { vi.unstubAllGlobals(); }
  });
});
