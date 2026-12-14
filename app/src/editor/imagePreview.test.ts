import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadPreviewImage, renderThumbnail, ThumbnailCache, thumbnailSize } from './imagePreview';
import type { ThumbnailRequest } from './imagePreview';

const request: ThumbnailRequest = { src: 'fixture.png', scale: 1, offsetX: 0, offsetY: 0, bgColor: 'transparent' };
afterEach(() => vi.unstubAllGlobals());

describe('preview image lifecycle', () => {
  it('ignores old load/error callbacks after cancellation, including already queued callbacks', () => {
    const images: { onload: (() => void) | null; onerror: (() => void) | null; crossOrigin?: string }[] = [];
    vi.stubGlobal('Image', class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() { images.push(this); }
    });
    const ready = vi.fn(), failed = vi.fn();
    const cancelOld = loadPreviewImage('old.png', ready, failed);
    const oldLoad = images[0].onload!, oldError = images[0].onerror!;
    cancelOld();
    const cancelNew = loadPreviewImage('new.png', ready, failed);
    images[1].onload!();
    oldLoad(); oldError();
    expect(ready).toHaveBeenCalledExactlyOnceWith(images[1]);
    expect(failed).not.toHaveBeenCalled();
    expect(images[0].onload).toBeNull();
    expect(images[0].onerror).toBeNull();
    expect(images[1].crossOrigin).toBe('anonymous');
    cancelNew();
  });

  it('reports active failures without treating them as ready previews', () => {
    const images: { onerror?: () => void }[] = [];
    vi.stubGlobal('Image', class { constructor() { images.push(this); } });
    const ready = vi.fn(), failed = vi.fn();
    const cancel = loadPreviewImage('missing.png', ready, failed);
    images[0].onerror!();
    expect(failed).toHaveBeenCalledOnce();
    expect(ready).not.toHaveBeenCalled();
    cancel();
  });
});

describe('thumbnail resource bounds', () => {
  it('bounds both axes, keeps tiny images and preserves nonzero extreme aspect ratios', () => {
    expect(thumbnailSize(800, 20000)).toEqual([19, 480]);
    expect(thumbnailSize(20000, 800)).toEqual([480, 19]);
    expect(thumbnailSize(300, 200)).toEqual([300, 200]);
    expect(thumbnailSize(1, 20000)).toEqual([1, 480]);
    expect(() => thumbnailSize(0, 1)).toThrow();
    expect(() => thumbnailSize(Infinity, 1)).toThrow();
    expect(() => thumbnailSize(1, NaN)).toThrow();
  });

  function canvasFixture() {
    const pixels = { data: new Uint8ClampedArray([0, 0, 0, 255]) } as ImageData;
    const context = { save: vi.fn(), restore: vi.fn(), translate: vi.fn(), scale: vi.fn(), drawImage: vi.fn(),
      fillRect: vi.fn(), getImageData: vi.fn(() => pixels), putImageData: vi.fn(), fillStyle: '' };
    const canvas = { width: 0, height: 0, getContext: vi.fn(() => context),
      toDataURL: vi.fn(() => 'data:image/png;fixture') };
    vi.stubGlobal('document', { createElement: vi.fn(() => canvas) });
    return { pixels, context, canvas };
  }

  it('rasterizes the bounded thumbnail, preserves transparency and releases the temporary canvas', () => {
    const { context, canvas } = canvasFixture();
    const image = { naturalWidth: 800, naturalHeight: 20000 } as HTMLImageElement;
    expect(renderThumbnail(image, request)).toBe('data:image/png;fixture');
    expect(context.drawImage).toHaveBeenCalledExactlyOnceWith(image, 0, 0, 19, 480);
    expect(context.getImageData).not.toHaveBeenCalled();
    expect(canvas.toDataURL).toHaveBeenCalledExactlyOnceWith('image/png');
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
  });

  it('keeps the adjustment kernel and transformation policy at thumbnail size', () => {
    const { context, pixels } = canvasFixture();
    renderThumbnail({ width: 1, height: 1 } as HTMLImageElement, {
      ...request, bgColor: '#fff', scale: 2, offsetX: 10, offsetY: -10,
      adjustments: { brightness: 100, exposure: 0, highlights: 0, shadows: 0,
        contrast: 0, saturate: 0, temperature: 0, tint: 0 },
    });
    expect(context.fillRect).toHaveBeenCalledWith(0, 0, 1, 1);
    expect(context.scale).toHaveBeenCalledWith(2, 2);
    expect(context.translate).toHaveBeenLastCalledWith(-0.4, -0.6);
    expect([...pixels.data]).toEqual([255, 255, 255, 255]);
    expect(context.putImageData).toHaveBeenCalledWith(pixels, 0, 0);
  });

  it('releases the raster even if PNG encoding fails', () => {
    const { canvas } = canvasFixture();
    canvas.toDataURL.mockImplementation(() => { throw new Error('tainted canvas'); });
    expect(() => renderThumbnail({ width: 480, height: 480 } as HTMLImageElement, request)).toThrow('tainted canvas');
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
  });
});

describe('bounded thumbnail LRU', () => {
  it('evicts least-recently-used values under the UTF-16 byte budget', () => {
    const cache = new ThumbnailCache(16);
    cache.set('a', '123'); // 8 bytes
    cache.set('b', '456');
    expect(cache.get('a')).toBe('123');
    cache.set('c', '789');
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe('123');
    expect(cache.get('c')).toBe('789');
  });

  it('bounds entry count and accounts for replacement and oversized entries', () => {
    const cache = new ThumbnailCache(20, 2);
    cache.set('a', '12'); cache.set('b', '34'); cache.set('a', '1'); cache.set('c', '5');
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe('1');
    cache.set('a', 'x'.repeat(11));
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('c')).toBe('5');
    cache.set('d', '123456');
    expect(cache.get('c')).toBe('5');
  });
});
