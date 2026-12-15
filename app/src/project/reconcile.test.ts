import { describe, expect, it } from 'vitest';
import { movePage } from '../editor/pageCollection';
import { createProjectLanguage } from './languages';
import { migrateProjectState, PROJECT_SCHEMA_VERSION } from './migrate';
import { nextProjectRevision, reconcileExternalProject } from './reconcile';

const base = migrateProjectState({
  schema_version: PROJECT_SCHEMA_VERSION, project_name: 'Book', last_modified: '2026-12-15T00:00:00.000Z',
  visible_images: ['cover.png', 'a.png', 'b.png'], trashed_images: [], canvas_width: 1024, canvas_height: 1024,
  default_language: 'en-US', languages: {
    'en-US': createProjectLanguage('en-US', '[Cover]\nBook\n[1]\nFirst\n[2]\nSecond'),
    'zh-CN': createProjectLanguage('zh-CN', '[封面]\n书\n[1]\n第一段\n[2]\n第二段'),
  },
});

describe('external changes during a local debounce', () => {
  it('keeps a local reorder and applies a native positional edit to the same stable page', () => {
    const local = { ...base, ...movePage(base, 1, 2) };
    const external = {
      ...base,
      languages: {
        ...base.languages!,
        'en-US': { ...base.languages!['en-US'], page_text_overrides: { '1': { offset_x: 19, offset_y: 11 } } },
      },
    };
    const { state, conflict } = reconcileExternalProject(base, local, external);
    expect(conflict).toBe(false);
    expect(state.visible_images).toEqual(['cover.png', 'b.png', 'a.png']);
    expect(state.storyboard?.page_ids[2]).toBe(base.storyboard?.page_ids[1]);
    expect(state.languages?.['en-US'].page_text_overrides).toEqual({ '2': { offset_x: 19, offset_y: 11 } });
    expect(state.languages?.['zh-CN'].script).toBe(local.languages?.['zh-CN'].script);
  });

  it('retains overlapping local text and reports that it conflicted with a native edit', () => {
    const editScript = (script: string) => ({ ...base, languages: {
      ...base.languages!, 'en-US': { ...base.languages!['en-US'], script },
    } });
    const local = editScript('[Cover]\nLocal title');
    const external = { ...editScript('[Cover]\nExternal title'), canvas_width: 1200 };
    const { state, conflict } = reconcileExternalProject(base, local, external);
    expect(conflict).toBe(true);
    expect(state.languages?.['en-US'].script).toBe('[Cover]\nLocal title');
    expect(state.canvas_width).toBe(1200);
  });

  it('preserves locally edited characters alongside unrelated external artwork changes', () => {
    const characters = [{ id: 'fox', name: 'Fox', description: 'With a green coat', reference: `style-ref-${'2'.repeat(64)}.png` }];
    const local = { ...base, storyboard: { ...base.storyboard!, characters } };
    const external = { ...base, visible_images: ['cover.png', 'new-a.png', 'b.png'] };
    const { state, conflict } = reconcileExternalProject(base, local, external);
    expect(conflict).toBe(false);
    expect(state.storyboard?.characters).toEqual(characters);
    expect(state.visible_images).toEqual(external.visible_images);
  });

  it('advances the revision when edits share a clock tick or a previous revision is ahead', () => {
    expect(Date.parse(nextProjectRevision('2070-01-01T00:00:00.000Z'))).toBe(Date.parse('2070-01-01T00:00:00.001Z'));
  });
});
