import type { TFunction } from 'i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectState } from '../../project/model';
import type { StudioContext, StudioDockProps } from '../../storyboard/contract';
import { resolveStudioModel } from './studioModels';
import {
  buildManualPagination, buildPaginationIntent, captureStudioChatPreview, sameStudioRevision,
  storyIllustrationReferences, STUDIO_CHAT_PREVIEW_TIMEOUT_MS, studioChatPreviewPage,
} from './studioRequests';

describe('manual storyboard pagination', () => {
  it('uses the existing script grammar for bilingual tags and preserves the caption order', () => {
    expect(buildManualPagination('[封面]\nRiver story\n[作者]\nLian\n[Title]\nA River Journey\n[1]\n一盏灯。\n[2]\n一座桥。')).toEqual({
      type: 'paginate', cover: 'River story', author: 'Lian', title: 'A River Journey',
      pages: [{ text: '一盏灯。', scene: '' }, { text: '一座桥。', scene: '' }],
    });
  });

  it.for([
    '[Cover]\nA\n[封面]\nB\n[1]\nStory',
    '[Title]\nA\n[扉页]\nB\n[1]\nStory',
    '[作者]\nA\n[Author]\nB\n[1]\nStory',
    '[1]\nA\n[1]\nB',
    '[1]\nA\n[3]\nB',
    'Unstructured source before the tagged pages\n[1]\nStory',
  ])('rejects scripts that would silently lose material: %s', (script) => {
    expect(buildManualPagination(script)).toBeNull();
  });
});

it('pairs revision instructions with the original manuscript and reviewed draft', () => {
  const t = ((key: string) => key) as TFunction;
  const source = '小鹞在树上等到黄昏。';
  const proposal = buildManualPagination('[Cover]\n小鹞\n[1]\n小鹞等到黄昏。')!;
  expect(buildPaginationIntent(t, source, '')).toEqual({
    message: 'studio.paginatePrompt', source, proposal: undefined, userLabel: 'studio.paginate',
  });
  expect(buildPaginationIntent(t, source, '  保留原文，分成 8 页。  ', proposal)).toEqual({
    message: 'studio.revisePrompt\n\n保留原文，分成 8 页。', source, proposal, userLabel: '保留原文，分成 8 页。',
  });
});

describe('optional chat preview', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('skips visual capture for unillustrated pages and manuscript requests', () => {
    expect(studioChatPreviewPage(undefined, {})).toBeUndefined();
    expect(studioChatPreviewPage({ id: 'placeholder', hasImage: false }, {})).toBeUndefined();
    const page = { id: 'illustrated', hasImage: true };
    expect(studioChatPreviewPage(page, { source: 'Original text' })).toBeUndefined();
    expect(studioChatPreviewPage(page, {})).toBe(page.id);
  });

  it('falls back when visual capture never resolves and allows a later preview', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const preview = vi.fn<StudioDockProps['preview']>(() => new Promise(() => {}));
    const done = vi.fn();
    const pending = captureStudioChatPreview(preview, 'illustrated', controller).then(done);
    await vi.advanceTimersByTimeAsync(STUDIO_CHAT_PREVIEW_TIMEOUT_MS - 1);
    expect(preview).toHaveBeenCalledWith('illustrated', controller.signal);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(controller.signal.aborted).toBe(true);
    expect(done).toHaveBeenCalledExactlyOnceWith(undefined);

    preview.mockResolvedValueOnce('preview-image');
    const nextController = new AbortController();
    await expect(captureStudioChatPreview(preview, 'illustrated', nextController)).resolves.toBe('preview-image');
    expect(nextController.signal.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('settles an aborted capture immediately and ignores a late image', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    let complete: (image: string) => void = () => {};
    const preview = () => new Promise<string>(resolve => { complete = resolve; });
    const pending = captureStudioChatPreview(preview, 'illustrated', controller);
    await Promise.resolve();
    controller.abort();
    await expect(pending).resolves.toBeUndefined();
    complete('late-image');
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('passes up to six distinct style images and an approved continuity image with or without character cards', () => {
  const styles = Array.from({ length: 6 }, (_, index) => `style-ref-${String(index).repeat(64)}.png`);
  const project: ProjectState = {
    project_name: 'Book', last_modified: 'initial', canvas_width: 320, canvas_height: 240,
    visible_images: ['previous.png', 'blank://story-planned', 'current.png'], trashed_images: [],
    storyboard: { page_ids: [], scenes: {}, source: '', style: '', references: ['current.png', styles[0], ...styles] },
  };
  expect(storyIllustrationReferences(project, 2, 'current.png')).toEqual({ references: [...styles, 'previous.png'], characters: [] });
  const character = { id: 'fox', name: 'Fox', description: 'A red scarf', reference: `style-ref-${'a'.repeat(64)}.png` };
  const withCharacters = { ...project, storyboard: { ...project.storyboard!, characters: [character] } };
  expect(storyIllustrationReferences(withCharacters, 2, 'current.png')).toEqual({
    references: [...styles, 'previous.png'], characters: [character],
  });
});

describe('studio model selection', () => {
  const models = [
    { model: 'ink', displayName: 'Ink', description: '', isDefault: true, defaultReasoningEffort: 'high', supportedReasoningEfforts: ['high', 'xhigh', 'max'] },
    { model: 'wash', displayName: 'Wash', description: '', isDefault: false, supportedReasoningEfforts: ['ultra'] },
    { model: 'legacy', displayName: 'Legacy', description: '', isDefault: false },
  ];
  const read = (values: Record<string, string>) => ({ getItem: (key: string) => values[key] ?? null });

  it('recovers obsolete model and effort preferences from the current catalog', () => {
    expect(resolveStudioModel(models, read({ 'storybook-studio-model': 'removed', 'storybook-studio-model.effort.ink': 'old' })))
      .toEqual({ selection: { model: 'ink', effort: 'high' }, efforts: ['high', 'xhigh', 'max'] });
  });

  it('uses an advertised custom effort and omits effort for models without a catalog', () => {
    expect(resolveStudioModel(models, read({ 'storybook-studio-model': 'wash', 'storybook-studio-model.effort.wash': 'ultra' })).selection)
      .toEqual({ model: 'wash', effort: 'ultra' });
    expect(resolveStudioModel(models, read({ 'storybook-studio-model': 'legacy', 'storybook-studio-model.effort.legacy': 'high' })))
      .toEqual({ selection: { model: 'legacy', effort: undefined }, efforts: [] });
  });

  it('defaults to 6.2 Sol and High when the catalog offers them', () => {
    const sol = { model: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol', description: '', isDefault: false,
      defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['medium', 'high', 'max'] };
    const catalog = [...models, sol];
    expect(resolveStudioModel(catalog, read({})).selection).toEqual({ model: sol.model, effort: 'high' });
    expect(resolveStudioModel(catalog, read({ 'storybook-studio-model.effort.gpt-6.2-sol': 'max' })).selection)
      .toEqual({ model: sol.model, effort: 'max' });
    expect(resolveStudioModel(catalog, read({ 'storybook-studio-model': 'ink', 'storybook-studio-model.effort.ink': 'xhigh' })).selection)
      .toEqual({ model: 'ink', effort: 'xhigh' });
    expect(resolveStudioModel([{ ...sol, supportedReasoningEfforts: ['medium'] }], read({})).selection)
      .toEqual({ model: sol.model, effort: 'medium' });
  });
});

it('binds a response to its project, revision, and language while allowing page selection to change', () => {
  const start: StudioContext = {
    workspaceId: 'book-a', lastModified: 'initial', language: 'en-US', selectedPageId: 'page-a', canvasWidth: 320,
    canvasHeight: 240, style: '', author: '', referenceCount: 0, characters: [], pages: [],
  };
  expect(sameStudioRevision(start, { ...start, selectedPageId: 'page-b' })).toBe(true);
  expect(sameStudioRevision(start, { ...start, workspaceId: 'book-b' })).toBe(false);
  expect(sameStudioRevision(start, { ...start, language: 'zh-CN' })).toBe(false);
  expect(sameStudioRevision(start, { ...start, lastModified: 'edited' })).toBe(false);
});
