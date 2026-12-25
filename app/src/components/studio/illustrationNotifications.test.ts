import { createInstance } from 'i18next';
import { describe, expect, it, vi } from 'vitest';
import { enUS } from '../../i18n/locales/en-US';
import { zhCN } from '../../i18n/locales/zh-CN';
import type { StudioImageRegionContext, StudioPageContext } from '../../storyboard/contract';
import { isIllustrationNotificationTarget, notifyIllustrationReady } from './illustrationNotifications';

const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => native);
vi.mock('../../i18n', () => ({ default: { t: (key: string) => key }, localizeAppError: String }));

const page: StudioPageContext = {
  id: 'page-private', role: 'body', index: 4, number: 3, hasImage: true, text: 'Private caption', scene: 'Private image prompt',
  printOnly: false, editable: true, isBackCover: false,
  imageAdjustments: { backgroundColor: 'transparent', scale: 1, offsetX: 0, offsetY: 0,
    adjustments: { brightness: 0, exposure: 0, highlights: 0, shadows: 0, contrast: 0, saturate: 0, temperature: 0, tint: 0 } },
};
const region: StudioImageRegionContext = {
  kind: 'image', id: 'image-2', name: 'Image 2', rect: { x: 0, y: 0, width: 1, height: 1 }, fit: 'contain',
  scene: 'Private region prompt', source: 'private-filename.png', hasImage: true,
};

async function language(lng: string) {
  const instance = createInstance();
  await instance.init({ lng, resources: { 'en-US': { translation: enUS }, 'zh-CN': { translation: zhCN } }, interpolation: { escapeValue: false } });
  return instance.t.bind(instance);
}

describe('native illustration notification', () => {
  it.each([
    ['en-US', 'Illustration candidate ready for review', 'Lantern Book · Page 3 · Image 2'],
    ['zh-CN', '有插图候选可查看', 'Lantern Book · 第 3 页 · 图像 2'],
  ] as const)('sends only the localized result and target in %s', async (lng, title, body) => {
    native.invoke.mockReset().mockResolvedValue(true);
    const t = await language(lng);
    await expect(notifyIllustrationReady(t, { workspaceId: 'workspace', jobId: 'job', language: lng, bookName: ' Lantern\nBook ',
      page, region, status: 'review' })).resolves.toBe(true);
    expect(native.invoke).toHaveBeenCalledExactlyOnceWith('notify_illustration_ready', {
      notification: { workspaceId: 'workspace', jobId: 'job', pageId: page.id, regionId: region.id, language: lng, title, body },
    });
  });

  it('reports native rejection without retrying or blocking the queue', async () => {
    native.invoke.mockReset().mockRejectedValue(new Error('NOTIFICATION_ERROR'));
    const t = await language('en-US');
    await expect(notifyIllustrationReady(t, { workspaceId: 'workspace', jobId: 'job', language: 'en-US', bookName: 'Lantern Book',
      page, status: 'applied' })).resolves.toBe(false);
    expect(native.invoke).toHaveBeenCalledExactlyOnceWith('notify_illustration_ready', {
      notification: { workspaceId: 'workspace', jobId: 'job', pageId: page.id, language: 'en-US',
        title: 'Illustration added', body: 'Lantern Book · Page 3' },
    });
  });

  it('validates the scoped click target and rejects malformed IDs', () => {
    const target = { workspaceId: 'book-window', jobId: 'job-uuid', pageId: 'draft-1', language: 'zh-CN' };
    expect(isIllustrationNotificationTarget(target)).toBe(true);
    expect(isIllustrationNotificationTarget({ ...target, regionId: 'image-1' })).toBe(true);
    expect(isIllustrationNotificationTarget({ ...target, jobId: '' })).toBe(false);
    expect(isIllustrationNotificationTarget({ ...target, pageId: '../other' })).toBe(false);
    expect(isIllustrationNotificationTarget({ ...target, regionId: null })).toBe(false);
    expect(isIllustrationNotificationTarget({ ...target, language: ['en-US'] })).toBe(false);
  });
});
