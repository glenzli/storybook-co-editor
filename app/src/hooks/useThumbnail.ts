import { useState, useEffect } from 'react';
import type { ProAdjustments } from '../utils/imageProcessor';
import { loadPreviewImage, renderThumbnail, ThumbnailCache, type ThumbnailRequest } from '../editor/imagePreview';

const cache = new ThumbnailCache();

/** Low-resolution thumbnails follow semantic settings, not recreated adjustment-object identities. */
export function useThumbnail(
  src: string,
  adjustments: ProAdjustments | undefined,
  scale: number,
  offsetX: number,
  offsetY: number,
  bgColor: string,
): string | null {
  const key = JSON.stringify({ src, adjustments, scale, offsetX, offsetY, bgColor });
  const [thumbnail, setThumbnail] = useState(() => ({ key, value: cache.get(key) ?? null }));

  useEffect(() => {
    // Parse the key's immutable snapshot so equivalent settings don't restart pending loads.
    const request: ThumbnailRequest = JSON.parse(key);
    const cached = cache.get(key);
    setThumbnail({ key, value: cached ?? null });
    if (!request.src || cached !== undefined) return;
    return loadPreviewImage(request.src, image => {
      try {
        const value = renderThumbnail(image, request);
        cache.set(key, value);
        setThumbnail({ key, value });
      } catch {
        setThumbnail({ key, value: null });
      }
    }, () => setThumbnail({ key, value: null }));
  }, [key]);

  // Never show a previous page's processed image while the next image is loading.
  return thumbnail.key === key ? thumbnail.value : null;
}
