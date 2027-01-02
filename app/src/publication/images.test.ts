import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectState } from '../project/model';
import type { ExportPage } from '../utils/exportPages';
import { exportPublicationImages } from './images';

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), render: vi.fn(), fonts: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
vi.mock('../i18n', () => ({ default: { t: (key: string) => key }, localizeAppError: String }));
vi.mock('../utils/exportPages', () => ({ renderExportPageToCanvas: mocks.render }));
vi.mock('../utils/fonts', () => ({ waitForProjectFonts: mocks.fonts }));

const pages = [
  { kind: 'story', exportIndex: 2, story: { role: 'cover' } },
  { kind: 'copyright', exportIndex: 3 },
  { kind: 'story', exportIndex: 4, story: { role: 'body' } },
] as ExportPage[];

const defaults = () => ({
  project: {} as ProjectState, workspaceId: 'book',
  destination: { kind: 'zip' as const, path: '/test/pages.zip' },
  format: 'png' as const, pages,
  watermark: { enabled: false, fixedCode: '012345ABCD', note: '' },
  signal: new AbortController().signal, onProgress: vi.fn(),
});

const commands = () => mocks.invoke.mock.calls.map(([command]) => command);

describe('publication image pipeline', () => {
  beforeEach(() => {
    mocks.invoke.mockReset().mockImplementation(async command => {
      if (command === 'begin_publication_images') return 42;
      if (command === 'finish_publication_images') return '/test/pages.zip';
      if (command === 'encode_watermarked_publication_image') return 'bWFya2Vk';
      return null;
    });
    mocks.render.mockReset().mockImplementation(async () => ({
      width: 640, height: 640,
      toBlob: (callback: (blob: Blob) => void, type: string) => callback(new Blob(['plain'], { type })),
      toDataURL: () => 'data:image/png;base64,cGxhaW4=',
    }));
  });

  it('streams a plain export without contacting the watermark runtime', async () => {
    const result = await exportPublicationImages(defaults());
    expect(result).toEqual({ path: '/test/pages.zip', watermarkCode: undefined });
    expect(commands()).toEqual([
      'begin_publication_images',
      'append_publication_image', 'append_publication_image', 'append_publication_image',
      'finish_publication_images',
    ]);
    expect(mocks.invoke).toHaveBeenNthCalledWith(1, 'begin_publication_images',
      expect.objectContaining({ pages: [3, 4, 5] }));
    expect(mocks.invoke).toHaveBeenNthCalledWith(4, 'append_publication_image', new TextEncoder().encode('plain'),
      { headers: { 'X-Storybook-Export': '42', 'X-Storybook-Page': '5' } });
  });

  it('uses the same code for story pages and preserves the automatic copyright page', async () => {
    const options = defaults();
    options.watermark.enabled = true;
    expect((await exportPublicationImages(options)).watermarkCode).toBe('012345ABCD');
    const embeds = mocks.invoke.mock.calls.filter(([command]) => command === 'encode_watermarked_publication_image');
    expect(embeds.map(([, args]) => ({ code: args.code, isCover: args.isCover }))).toEqual([
      { code: '012345ABCD', isCover: true }, { code: '012345ABCD', isCover: false },
    ]);
    expect(mocks.invoke.mock.calls.filter(([command]) => command === 'append_publication_image').map(([, bytes]) =>
      new TextDecoder().decode(bytes))).toEqual(['marked', 'plain', 'marked']);
  });

  it('abandons the whole export if marking a later page fails', async () => {
    const options = defaults();
    options.watermark.enabled = true;
    const original = mocks.invoke.getMockImplementation();
    mocks.invoke.mockImplementation(async (command, args) => {
      if (command === 'encode_watermarked_publication_image' && !args.isCover) {
        throw 'PUBLICATION_WATERMARK_TEXTURE_INSUFFICIENT';
      }
      return original?.(command, args);
    });
    await expect(exportPublicationImages(options)).rejects.toThrow();
    expect(commands()).not.toContain('finish_publication_images');
    expect(mocks.invoke).toHaveBeenLastCalledWith('abort_publication_images', { resource: 42 });
  });

  it('does not open a staging session if the local runtime is unavailable', async () => {
    const options = defaults();
    options.watermark.enabled = true;
    mocks.invoke.mockRejectedValueOnce('PUBLICATION_WATERMARK_MODEL_UNAVAILABLE');
    await expect(exportPublicationImages(options)).rejects.toBe('PUBLICATION_WATERMARK_MODEL_UNAVAILABLE');
    expect(commands()).toEqual(['check_publication_watermark']);
  });

  it('discards a late page result after cancellation', async () => {
    const controller = new AbortController();
    const render = mocks.render.getMockImplementation();
    mocks.render.mockImplementationOnce(() => {
      controller.abort();
      return render?.();
    });
    await expect(exportPublicationImages({ ...defaults(), signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(commands()).toEqual(['begin_publication_images', 'abort_publication_images']);
  });
});
