import { createWorkspaceAssets } from '../project/instance';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProjectLanguage } from '../project/languages';
import type { ProjectState } from '../project/model';
import { effectsFromLegacyMode } from '../text-design/effects';
import type { StoryPage } from '../utils/storyPageRenderer';
import type { StudioAction } from './contract';
import { applyStudioBatch } from './operations';
import { prepareStudioStyleActions, STUDIO_STYLE_SAMPLING_TIMEOUT_MS } from './studioStyleActions';

const resolveImageSource = createWorkspaceAssets('http://127.0.0.1:18649', 'style-book').image;
const sample = vi.hoisted(() => vi.fn());
vi.mock('../text-design/backdropTint', () => ({ sampleNaturalBackdropTint: sample }));
vi.mock('../i18n', () => ({ default: { t: (key: string) => key } }));

function book(): ProjectState {
  const en = createProjectLanguage('en-US', '[Cover]\nLantern\n[Author]\nAna\n[Title]\nA new story\n[1]\nEnglish first\n[2]\nEnglish second\n[3]\nWaiting');
  const zh = createProjectLanguage('zh-CN', '[封面]\n灯\n[作者]\n安娜\n[扉页]\n故事\n[1]\n中文第一页\n[2]\n中文第二页\n[3]\n待配图');
  return {
    project_name: 'Lantern', last_modified: 'revision-1', canvas_width: 800, canvas_height: 600,
    visible_images: ['cover.png', 'title.png', 'first page.png', 'second.png', 'blank://story-waiting'],
    trashed_images: [], default_language: 'en-US', languages: { 'en-US': en, 'zh-CN': zh },
    storyboard: { page_ids: ['cover', 'title', 'first', 'second', 'waiting'], scenes: {}, source: '', style: '', references: [] },
  };
}

beforeEach(() => { sample.mockReset(); });
afterEach(() => { vi.useRealTimers(); });

describe('Studio natural backdrop preparation', () => {
  it('keeps ordinary, explicitly tinted and legacy-strength-only edits synchronous', () => {
    const project = book();
    project.languages!['en-US'].inner_text_settings = { text_effects: effectsFromLegacyMode('wash', 45) };
    const actions: StudioAction[] = [
      { type: 'edit', pageId: 'first', strength: 60, backdropFeather: 40 },
      { type: 'edit', pageId: 'second', readability: 'wash', backdropTint: '#223344' },
      { type: 'edit', pageId: 'cover', color: '#aabbcc', fontSize: 35 },
      { type: 'select', pageId: 'first' },
    ];
    expect(prepareStudioStyleActions(project, 'en-US', actions, resolveImageSource)).toBe(actions);
    expect(sample).not.toHaveBeenCalled();
  });

  it('samples the final selected edition after later typography, caption and illustration adjustments', async () => {
    const project = book();
    const before = structuredClone(project);
    const actions: StudioAction[] = [
      { type: 'edit', pageId: 'first', readability: 'wash', strength: 65 },
      { type: 'edit', pageId: 'second', typographyScope: 'bodyDefault', fontFamily: 'Local System Font', fontWeight: 400, fontSize: 32, lineHeight: 1.8 },
      { type: 'edit', pageId: 'first', text: '最终中文配文', alignment: 'right', color: '#223344', offsetX: 35, offsetY: -20, maxWidth: 72 },
      { type: 'edit', pageId: 'first', brightness: 12, temperature: 25, contrast: 10, tint: -5, scale: 1.2, imageOffsetX: 6, canvasColor: '#ffeecc' },
    ];
    sample.mockResolvedValueOnce('#abc123');
    const prepared = await prepareStudioStyleActions(project, 'zh-CN', actions, resolveImageSource, { systemFonts: ['Local System Font'] });
    expect(sample).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      image: expect.objectContaining({ source: 'http://127.0.0.1:18649/workspaces/style-book/images/first%20page.png', scale: 1.2, offsetX: 6,
        backgroundColor: '#ffeecc', adjustments: expect.objectContaining({ brightness: 12, temperature: 25, contrast: 10, tint: -5 }) }),
      textLayers: [expect.objectContaining({ id: 'main', text: '最终中文配文', fontFamily: 'Local System Font', fontWeight: 400,
        fontSize: 32, lineHeightFactor: 1.8, alignment: 'right', color: '#223344', offsetX: 35, offsetY: -20, maxWidthPercent: 72 })],
    }), 'main', expect.any(AbortSignal));
    expect(prepared).toEqual([{ ...actions[0], backdropTint: '#abc123' }, ...actions.slice(1)]);
    const edited = applyStudioBatch(project, 'zh-CN', prepared, false, ['Local System Font']).state;
    expect(edited.languages!['zh-CN'].page_text_overrides?.['2'].text_effects).toMatchObject({ wash_style: 'soft', color: '#abc123' });
    expect(edited.languages!['en-US']).toEqual(before.languages!['en-US']);
    expect(project).toEqual(before);
    expect(actions[0]).not.toHaveProperty('backdropTint');
  });

  it('samples only the last surviving untinted wash per page and text layer', async () => {
    const actions: StudioAction[] = [
      { type: 'edit', pageId: 'first', readability: 'wash', strength: 30 },
      { type: 'edit', pageId: 'first', readability: 'wash', strength: 55 },
      { type: 'edit', pageId: 'first', strength: 70, backdropFeather: 40 },
      { type: 'edit', pageId: 'second', readability: 'wash' },
      { type: 'edit', pageId: 'second', backdropTint: '#334455' },
      { type: 'edit', pageId: 'cover', readability: 'wash' },
      { type: 'edit', pageId: 'cover', textLayer: 'author', readability: 'wash', color: '#ffffff', fontSize: 23 },
      { type: 'edit', pageId: 'cover', readability: 'outline' },
      { type: 'edit', pageId: 'waiting', readability: 'wash' },
    ];
    sample.mockImplementation(async (_page: StoryPage, layerId: string) => layerId === 'author' ? '#654321' : '#112233');
    const prepared = await prepareStudioStyleActions(book(), 'en-US', actions, resolveImageSource);
    expect(sample).toHaveBeenCalledTimes(2);
    expect(sample).toHaveBeenNthCalledWith(1, expect.objectContaining({ index: 2, textLayers: [expect.objectContaining({
      effects: expect.objectContaining({ strength: 70, feather: 40 }) })] }), 'main', expect.any(AbortSignal));
    expect(sample).toHaveBeenNthCalledWith(2, expect.objectContaining({ index: 0, textLayers: expect.arrayContaining([
      expect.objectContaining({ id: 'author', fontSize: 23, text: 'Ana' })]) }), 'author', expect.any(AbortSignal));
    expect(prepared).toEqual(actions.map((action, index) => index === 1 ? { ...action, backdropTint: '#112233' }
      : index === 6 ? { ...action, backdropTint: '#654321' } : action));
  });

  it('skips the final hidden wash, missing caption, replaced treatment and placeholders', () => {
    const actions: StudioAction[] = [
      { type: 'edit', pageId: 'first', readability: 'wash' }, { type: 'edit', pageId: 'first', strength: 0 },
      { type: 'edit', pageId: 'second', readability: 'wash' }, { type: 'edit', pageId: 'second', text: '' },
      { type: 'edit', pageId: 'title', readability: 'wash' }, { type: 'edit', pageId: 'title', readability: 'none' },
      { type: 'edit', pageId: 'waiting', readability: 'wash' },
    ];
    expect(prepareStudioStyleActions(book(), 'en-US', actions, resolveImageSource)).toBe(actions);
    expect(sample).not.toHaveBeenCalled();
  });

  it('falls back to the untouched action when local sampling fails', async () => {
    const actions: StudioAction[] = [{ type: 'edit', pageId: 'first', readability: 'wash' }];
    sample.mockRejectedValueOnce(new Error('image failed'));
    expect(await prepareStudioStyleActions(book(), 'en-US', actions, resolveImageSource)).toBe(actions);
    sample.mockResolvedValueOnce('not-a-color');
    expect(await prepareStudioStyleActions(book(), 'en-US', actions, resolveImageSource)).toBe(actions);
  });

  it('bounds concurrent requests and time, retaining completed samples while ignoring late results', async () => {
    vi.useFakeTimers();
    const actions: StudioAction[] = ['cover', 'first', 'second', 'title'].map(pageId => ({ type: 'edit', pageId, readability: 'wash' }));
    const late: ((color: string) => void)[] = [];
    sample.mockResolvedValueOnce('#123abc').mockImplementation(() => new Promise<string>(resolve => { late.push(resolve); }));
    const pending = prepareStudioStyleActions(book(), 'en-US', actions, resolveImageSource);
    expect(sample).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(sample).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(STUDIO_STYLE_SAMPLING_TIMEOUT_MS);
    const prepared = await pending;
    expect(prepared).toEqual([{ ...actions[0], backdropTint: '#123abc' }, ...actions.slice(1)]);
    expect(sample).toHaveBeenCalledTimes(3);
    expect(sample.mock.calls[1][2].aborted).toBe(true);
    for (const resolve of late) resolve('#ffffff');
    await vi.advanceTimersByTimeAsync(0);
    expect(prepared).toEqual([{ ...actions[0], backdropTint: '#123abc' }, ...actions.slice(1)]);
  });

  it('rejects external cancellation without waiting for an unresponsive sampler', async () => {
    const actions: StudioAction[] = [{ type: 'edit', pageId: 'first', readability: 'wash' }];
    const controller = new AbortController();
    const reason = new Error('stopped');
    sample.mockImplementationOnce(() => new Promise(() => {}));
    const pending = prepareStudioStyleActions(book(), 'en-US', actions, resolveImageSource, { signal: controller.signal });
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(sample.mock.calls[0][2].aborted).toBe(true);
    expect(actions[0]).not.toHaveProperty('backdropTint');
  });
});
