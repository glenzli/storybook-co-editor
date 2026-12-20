import { describe, expect, it } from 'vitest';
import { filterStudioTargets, readStudioTargetMention, studioTargetKey, studioTargetOptions, type StudioTargetOption } from './studioTargetOptions';
import type { StudioContext } from '../../storyboard/contract';
import type { TFunction } from 'i18next';

describe('Studio target mentions', () => {
  it('recognizes an empty trigger and a name after an inline Chinese verb', () => {
    expect(readStudioTargetMention('@', 1, 1)).toEqual({ start: 0, end: 1, query: '' });
    expect(readStudioTargetMention('把＠毛毛的睡衣改成橙色', 4, 4)).toEqual({ start: 1, end: 4, query: '毛毛' });
    expect(readStudioTargetMention('请把@毛毛', 5, 5)).toEqual({ start: 2, end: 5, query: '毛毛' });
  });

  it('keeps normal addresses and noncollapsed selections as text', () => {
    for (const address of ['ana@example.com', 'ana+draft@', 'a.b@school', '联系人 毛毛@example.com']) {
      expect(readStudioTargetMention(address, address.length, address.length)).toBeNull();
    }
    expect(readStudioTargetMention('＠毛毛', 1, 3)).toBeNull();
  });

  it('ignores completed tokens with punctuation or a line break', () => {
    for (const text of ['@毛毛，', '@毛毛\n还有封面', '@ 毛毛']) {
      expect(readStudioTargetMention(text, text.length, text.length)).toBeNull();
    }
  });

  it('matches bilingual aliases and normalizes case, spacing, and fullwidth input', () => {
    const options: StudioTargetOption[] = [
      { target: { kind: 'page', id: 'cover' }, label: 'Cover', kind: 'Page', search: ['封面'] },
      { target: { kind: 'page', id: 'story-page-2' }, label: 'Page 2', kind: 'Page', search: [] },
      { target: { kind: 'character', id: 'little-bear' }, label: 'Little Bear', kind: 'Character', search: [] },
      { target: { kind: 'style' }, label: 'Book style', kind: 'Style', search: ['画风'] },
      { target: { kind: 'script' }, label: 'Book script', kind: 'Script', search: ['剧本', '脚本'] },
    ];
    expect(filterStudioTargets(options, '封面')).toEqual([options[0]]);
    expect(filterStudioTargets(options, 'Page２')).toEqual([options[1]]);
    expect(filterStudioTargets(options, 'little be')).toEqual([options[2]]);
    expect(filterStudioTargets(options, '画风')).toEqual([options[3]]);
    expect(filterStudioTargets(options, '剧本')).toEqual([options[4]]);
    expect(filterStudioTargets(options, 'SCRIPT')).toEqual([options[4]]);
    expect(filterStudioTargets(options, '')).toBe(options);
  });

  it('keeps the script and style target available in a book with no pages or roles', () => {
    const t = ((key: string) => key) as TFunction;
    const context: StudioContext = { workspaceId: 'book', lastModified: '1', language: 'zh-CN', selectedPageId: null,
      canvasWidth: 512, canvasHeight: 512, author: '', style: '', referenceCount: 0, characters: [], pages: [] };
    const options = studioTargetOptions(t, context);
    expect(options.map(option => studioTargetKey(option.target))).toEqual(['script', 'style']);
    expect(filterStudioTargets(options, '脚本')[0]?.target).toEqual({ kind: 'script' });
  });

  it('offers all actual print-only pages and searches a configured back cover by label and original page number', () => {
    const t = ((key: string) => key) as TFunction;
    const context: StudioContext = { workspaceId: 'book', lastModified: '1', language: 'zh-CN', selectedPageId: 'title',
      canvasWidth: 512, canvasHeight: 512, author: '', style: '', referenceCount: 0, characters: [], pages: [
        { id: 'title', index: 1, role: 'title', number: null, text: '', scene: '', hasImage: false, printOnly: true, editable: true, isBackCover: false,
          imageAdjustments: {} as StudioContext['pages'][number]['imageAdjustments'] },
        { id: 'other-title-named-id', index: 2, role: 'body', number: 1, text: '', scene: '', hasImage: false, printOnly: true, editable: true, isBackCover: true,
          imageAdjustments: {} as StudioContext['pages'][number]['imageAdjustments'] },
      ] };
    const options = studioTargetOptions(t, context);
    expect(filterStudioTargets(options, '扉页').map(option => option.target)).toEqual([{ kind: 'page', id: 'title' }]);
    expect(options.map(option => studioTargetKey(option.target))).toEqual(['page/title', 'page/other-title-named-id', 'script', 'style']);
    expect(filterStudioTargets(options, '封底').map(option => option.target)).toEqual([{ kind: 'page', id: 'other-title-named-id' }]);
    expect(filterStudioTargets(options, '第1页').map(option => option.target)).toEqual([{ kind: 'page', id: 'other-title-named-id' }]);
    expect(options[1].label).toBe('studio.backCover');
  });
});
