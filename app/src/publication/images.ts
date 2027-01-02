import { invoke } from '@tauri-apps/api/core';
import type { ProjectState } from '../project/model';
import { renderExportPageToCanvas, type ExportPage } from '../utils/exportPages';
import { waitForProjectFonts } from '../utils/fonts';
import { base64ToBytes, canvasToBlob, canvasToWebpBytes } from './raster';
import {
  encodeWatermarkedPublicationPage, getPublicationWatermarkCode,
  type PublicationImageFormat, type PublicationWatermarkOptions,
} from './watermark';

export type ImageDestination = { kind: 'image' | 'zip'; path: string } | { kind: 'folder'; parent: string; name: string };
export type ImageExportProgress = { current: number; total: number; finalizing: boolean };

export const imageExtension = (format: PublicationImageFormat) => format === 'jpeg' ? 'jpg' : format;

interface ImageExportOptions {
  workspaceId: string;
  project: ProjectState;
  destination: ImageDestination;
  format: PublicationImageFormat;
  pages: ExportPage[];
  watermark: PublicationWatermarkOptions;
  signal: AbortSignal;
  onProgress: (progress: ImageExportProgress) => void;
}

async function encodePage(canvas: HTMLCanvasElement, page: ExportPage, format: PublicationImageFormat, watermarkCode?: string) {
  if (watermarkCode && page.kind === 'story') {
    return base64ToBytes(await encodeWatermarkedPublicationPage(
      canvas, watermarkCode, format, page.story.role === 'cover', page.exportIndex + 1,
    ));
  }
  if (format === 'webp') return canvasToWebpBytes(canvas);
  const blob = await canvasToBlob(canvas, `image/${format}`, format === 'jpeg' ? 0.92 : undefined);
  return new Uint8Array(await blob.arrayBuffer());
}

export async function exportPublicationImages({
  workspaceId, project, destination, format, pages, watermark, signal, onProgress,
}: ImageExportOptions): Promise<{ path: string; watermarkCode?: string }> {
  const total = pages.length;
  onProgress({ current: 0, total, finalizing: false });
  if (watermark.enabled && !pages.some(page => page.kind === 'story')) {
    throw new Error('PUBLICATION_WATERMARK_NO_STORY_PAGES');
  }
  const watermarkCode = await getPublicationWatermarkCode(watermark);
  await waitForProjectFonts(project);
  signal.throwIfAborted();
  const resource = await invoke<number>('begin_publication_images', {
    workspaceId, destination, format, pages: pages.map(page => page.exportIndex + 1),
  });
  try {
    let current = 0;
    for (const page of pages) {
      signal.throwIfAborted();
      const canvas = await renderExportPageToCanvas(page, signal);
      try {
        signal.throwIfAborted();
        const bytes = await encodePage(canvas, page, format, watermarkCode);
        signal.throwIfAborted();
        await invoke('append_publication_image', bytes, { headers: {
          'X-Storybook-Export': String(resource), 'X-Storybook-Page': String(page.exportIndex + 1),
        } });
      } finally {
        canvas.width = canvas.height = 0;
      }
      onProgress({ current: ++current, total, finalizing: false });
    }
    signal.throwIfAborted();
    onProgress({ current: total, total, finalizing: true });
    const path = await invoke<string>('finish_publication_images', { resource });
    return { path, watermarkCode };
  } catch (error) {
    await invoke('abort_publication_images', { resource });
    throw error;
  }
}
