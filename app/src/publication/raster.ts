import { invoke } from '@tauri-apps/api/core';

export function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (!blob || blob.type !== type) {
        reject(new Error('PUBLICATION_CANVAS_UNAVAILABLE'));
        return;
      }
      resolve(blob);
    }, type, quality);
  });
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

export function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

export async function canvasToWebpBytes(canvas: HTMLCanvasElement, lossless = false): Promise<Uint8Array> {
  const pngBlob = await canvasToBlob(canvas, 'image/png');
  const pngBytes = new Uint8Array(await pngBlob.arrayBuffer());
  const webpBase64 = await invoke<string>('encode_publication_webp', {
    pngBase64: bytesToBase64(pngBytes),
    ...(lossless && { lossless }),
  });
  return base64ToBytes(webpBase64);
}
