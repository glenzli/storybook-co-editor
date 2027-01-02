import { invoke } from '@tauri-apps/api/core';
import i18n, { localizeAppError } from '../i18n';

export interface PublicationWatermarkOptions {
  enabled: boolean;
  fixedCode: string;
  note: string;
}

export type PublicationWatermarkFormat = 'pdf' | 'web' | 'image' | 'zip' | 'folder';
export type PublicationImageFormat = 'png' | 'jpeg' | 'webp';

interface PublicationWatermarkRecord {
  note: string;
  projectTitle: string;
  format: PublicationWatermarkFormat;
}

export interface PublicationWatermarkMatch {
  code: string;
  page: number | null;
  records: (PublicationWatermarkRecord & { exportedAt: number })[] | null;
}

export const PUBLICATION_WATERMARK_PDF_PASSWORD = 'PUBLICATION_WATERMARK_PDF_PASSWORD';

export function newPublicationWatermarkCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(5));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase();
}

export function isPublicationWatermarkCode(code: string): boolean {
  return /^[0-9A-F]{10}$/i.test(code);
}

export function checkPublicationWatermark(): Promise<void> {
  return invoke('check_publication_watermark');
}

export async function getPublicationWatermarkCode(options: PublicationWatermarkOptions): Promise<string | undefined> {
  if (!options.enabled) return undefined;
  await checkPublicationWatermark();
  return options.fixedCode || newPublicationWatermarkCode();
}

export function rememberPublicationWatermark(code: string, record: PublicationWatermarkRecord): Promise<void> {
  return invoke('remember_publication_watermark', { code, ...record });
}

export async function encodeWatermarkedPublicationPage(
  canvas: HTMLCanvasElement,
  code: string,
  format: PublicationImageFormat,
  isCover: boolean,
  page: number,
): Promise<string> {
  try {
    const png = canvas.toDataURL('image/png');
    const prefix = 'data:image/png;base64,';
    if (!png.startsWith(prefix)) throw new Error('PUBLICATION_WATERMARK_ENCODE_FAILED');
    return await invoke('encode_watermarked_publication_image', {
      pngBase64: png.slice(prefix.length), code, format, isCover,
    });
  } catch (error) {
    throw Object.assign(new Error(i18n.t('watermark.pageFailure', { page, error: localizeAppError(error) })), { cause: error });
  }
}

export function verifyPublicationWatermark(path: string, password?: string): Promise<PublicationWatermarkMatch | null> {
  return invoke('verify_publication_watermark', { path, password });
}
