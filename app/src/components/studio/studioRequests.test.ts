import { describe, expect, it } from 'vitest';
import type { StudioContext } from '../../storyboard/contract';
import { resolveStudioModel } from './studioModels';
import { buildManualPagination, sameStudioRevision } from './studioRequests';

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
    canvasHeight: 240, style: '', author: '', referenceCount: 0, pages: [],
  };
  expect(sameStudioRevision(start, { ...start, selectedPageId: 'page-b' })).toBe(true);
  expect(sameStudioRevision(start, { ...start, workspaceId: 'book-b' })).toBe(false);
  expect(sameStudioRevision(start, { ...start, language: 'zh-CN' })).toBe(false);
  expect(sameStudioRevision(start, { ...start, lastModified: 'edited' })).toBe(false);
});
