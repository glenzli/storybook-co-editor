import { describe, expect, it } from 'vitest';
import type { ProjectState } from '../project/model';
import { PROJECT_SCHEMA_VERSION } from '../project/migrate';
import { ProjectHistory, sameProjectContent } from '../project/history';
import { isStoryDraftPlaceholder, isPagePrintOnly } from '../project/pageSettings';
import { getStoryboard, storyPlaceholder } from '../project/storyboard';
import { parseStoryScript } from '../story/script';
import {
  createMoveMapping,
  getPageInsertionIndex,
  getPageInsertionRange,
  insertBlankPage,
  insertStoryPage,
  movePage,
  remapMovedIndex,
  remapPageIndexedState,
  setStoryPageBlank,
} from './pageCollection';

const projectState: ProjectState = {
  schema_version: PROJECT_SCHEMA_VERSION,
  project_name: 'Pages',
  last_modified: '2026-07-31T00:00:00Z',
  visible_images: ['a.png', 'b.png', 'c.png'],
  trashed_images: [],
  default_language: 'zh-CN',
  languages: {
    'zh-CN': {
      script: '',
      page_text_overrides: {
        '0': { offset_x: 1, offset_y: 1 },
        '2': { offset_x: 3, offset_y: 3 },
      },
    },
    'en-US': {
      script: '',
      page_text_overrides: {
        '1': { offset_x: 2, offset_y: 2 },
      },
    },
  },
  canvas_width: 1024,
  canvas_height: 1024,
  image_adjustments: {
    '0': { brightness: 1 },
    '1': { brightness: 2 },
    '2': { brightness: 3 },
  },
  page_settings: {
    '1': { print_only: true },
  },
};

function plannedBook(): ProjectState {
  return {
    ...projectState,
    visible_images: ['cover.png', 'blank://legacy-title', 'first.png', storyPlaceholder('draft-second'), 'back.png'],
    storyboard: {
      page_ids: ['cover', 'title', 'first', 'draft-second', 'back'],
      scenes: { first: 'First scene', 'draft-second': 'Second scene', back: 'Back scene' },
      source: 'Manuscript', style: 'Watercolour', references: ['style.png'],
    },
    languages: {
      'zh-CN': {
        script: '[封面]\n书名\n[作者]\n署名\n[扉页]\n扉页文字\n[1]\n正文一\n[2]\n正文二\n[3]\n封底文字',
        page_text_overrides: { '2': { offset_y: 12 }, '3': { font_size: 25 } },
      },
      'en-US': {
        script: '[Cover]\nTitle\n[Author]\nCredit\n[Title]\nHalf title\n[1]\nFirst\n[2]\nSecond\n[3]\nBack',
        page_text_overrides: { '3': { offset_x: 7 }, '4': { font_weight: 700 } },
      },
    },
    global_script: '[Cover]\nLegacy\n[Title]\nLegacy title\n[1]\nLegacy first\n[2]\nLegacy second\n[3]\nLegacy back',
    page_text_overrides: { '3': { offset_y: 8 } },
    image_adjustments: { '2': { brightness: 12 }, '3': { scale: 2 }, '4': { offset_x: 5 } },
    page_settings: { '3': { print_only: true }, '4': { print_only: true } },
    print_settings: {
      has_back_cover: true, paper_size: 'A4', paper_orientation: 'portrait', book_size: 'A5', layout_mode: '2-up',
      binding_method: 'saddle', spine_mm: 5, binding_margin_mm: 10, hardware_margin_mm: 0, crop_marks: true,
      offset_x: 0, offset_y: 0, paper_alignment: 'left', auto_snap_content: true, double_sided: true,
    },
  };
}

describe('page collection indexing', () => {
  it('uses one mapping for selection and page-owned dictionaries', () => {
    const mapping = createMoveMapping(2, 0);
    expect([0, 1, 2].map(mapping)).toEqual([1, 2, 0]);
    expect(remapMovedIndex(1, 2, 0)).toBe(2);
    expect(remapPageIndexedState(projectState, 3, mapping)).toEqual({
      image_adjustments: {
        '0': { brightness: 3 },
        '1': { brightness: 1 },
        '2': { brightness: 2 },
      },
      languages: {
        'zh-CN': {
          script: '',
          page_text_overrides: {
            '0': { offset_x: 3, offset_y: 3 },
            '1': { offset_x: 1, offset_y: 1 },
          },
        },
        'en-US': {
          script: '',
          page_text_overrides: {
            '2': { offset_x: 2, offset_y: 2 },
          },
        },
      },
      page_settings: {
        '2': { print_only: true },
      },
    });
  });

  it('drops page-owned data when a page is removed', () => {
    const result = remapPageIndexedState(projectState, 3, index => {
      if (index === 1) return null;
      return index > 1 ? index - 1 : index;
    });
    expect(result.image_adjustments).toEqual({
      '0': { brightness: 1 },
      '1': { brightness: 3 },
    });
    expect(result.page_settings).toEqual({});
    expect(result.languages?.['zh-CN'].page_text_overrides).toEqual({
      '0': { offset_x: 1, offset_y: 1 },
      '1': { offset_x: 3, offset_y: 3 },
    });
    expect(result.languages?.['en-US'].page_text_overrides).toEqual({});
  });
});

describe('manual page insertion', () => {
  it('preserves existing front matter and an independent configured back cover', () => {
    const state = plannedBook();
    expect(getPageInsertionRange(state)).toEqual({ first: 2, last: 4 });
    expect([0, 1, 2, 3, 4, null].map(index => getPageInsertionIndex(state, index))).toEqual([2, 2, 3, 4, 4, 4]);
    expect([0, 1, 2, 3, 4].map(index => getPageInsertionIndex(state, index, 'before'))).toEqual([2, 2, 2, 3, 4]);
    const shortBook = { ...state, visible_images: state.visible_images.slice(0, 2) };
    expect(getPageInsertionRange(shortBook)).toEqual({ first: 2, last: 2 });
    expect(getPageInsertionRange({ ...state, visible_images: [] })).toEqual({ first: 0, last: 0 });
  });

  it('inserts a pending page after the selected page and remaps all page-owned content atomically', () => {
    const original = plannedBook();
    const history = new ProjectHistory<ProjectState>(structuredClone, 50, sameProjectContent);
    history.reset(original);
    const insertion = insertStoryPage(original, 2, 'en-US');
    const next = { ...original, ...insertion.updates };
    history.push(next);
    expect(next.visible_images).toEqual([
      'cover.png', 'blank://legacy-title', 'first.png', storyPlaceholder(insertion.id), storyPlaceholder('draft-second'), 'back.png',
    ]);
    expect(getStoryboard(next).page_ids).toEqual(['cover', 'title', 'first', insertion.id, 'draft-second', 'back']);
    expect(next.storyboard?.scenes).toEqual(original.storyboard?.scenes);
    expect(next.storyboard?.references).toEqual(original.storyboard?.references);
    expect(parseStoryScript(next.languages!['en-US'].script).pageText).toEqual(new Map([
      [0, 'Title'], [1, 'Half title'], [2, 'First'], [3, ''], [4, 'Second'], [5, 'Back'],
    ]));
    expect(parseStoryScript(next.languages!['zh-CN'].script).pageText).toEqual(new Map([
      [0, '书名'], [1, '扉页文字'], [2, '正文一'], [4, '正文二'], [5, '封底文字'],
    ]));
    expect(parseStoryScript(next.global_script!).pageText.get(5)).toBe('Legacy back');
    expect(next.languages!['zh-CN'].page_text_overrides).toEqual({ '2': { offset_y: 12 }, '4': { font_size: 25 } });
    expect(next.languages!['en-US'].page_text_overrides).toEqual({ '4': { offset_x: 7 }, '5': { font_weight: 700 } });
    expect(next.page_text_overrides).toEqual({ '4': { offset_y: 8 } });
    expect(next.image_adjustments).toEqual({ '2': { brightness: 12 }, '4': { scale: 2 }, '5': { offset_x: 5 } });
    expect(next.page_settings).toEqual({ '4': { print_only: true }, '5': { print_only: true } });
    expect(history.undo()).toEqual(original);
    expect(history.redo()).toEqual(next);

    const moved = { ...next, ...movePage(next, 4, 2) };
    expect(getStoryboard(moved).page_ids[2]).toBe('draft-second');
    expect(parseStoryScript(moved.languages!['en-US'].script).pageText.get(2)).toBe('Second');
    expect(moved.image_adjustments?.['2']).toEqual({ scale: 2 });
  });

  it('inserts an ordinary print-only blank directly before the targeted page', () => {
    const original = plannedBook();
    const history = new ProjectHistory<ProjectState>(structuredClone, 50, sameProjectContent);
    history.reset(original);
    const insertion = insertBlankPage(original, 3, 'before');
    const next = { ...original, ...insertion.updates };
    history.push(next);
    expect(next.visible_images[3]).toBe(`blank://empty-${insertion.id}`);
    expect(getStoryboard(next).page_ids).toEqual(['cover', 'title', 'first', insertion.id, 'draft-second', 'back']);
    expect(next.page_settings).toEqual({ '3': { print_only: true }, '4': { print_only: true }, '5': { print_only: true } });
    expect(parseStoryScript(next.languages!['en-US'].script).pageText.get(3)).toBeUndefined();
    expect(parseStoryScript(next.languages!['en-US'].script).pageText.get(4)).toBe('Second');
    expect(isStoryDraftPlaceholder(next.visible_images[3], 'body')).toBe(false);
    expect(history.undo()).toEqual(original);
    expect(history.redo()).toEqual(next);
  });

  it('keeps the configured back cover last when adding at the end', () => {
    const original = plannedBook();
    const story = insertStoryPage(original, 4, 'en-US');
    const blank = insertBlankPage(original, null);
    for (const created of [story, blank]) {
      const next = { ...original, ...created.updates };
      expect(getStoryboard(next).page_ids.slice(-2)).toEqual([created.id, 'back']);
      expect(next.visible_images.slice(-1)).toEqual(['back.png']);
      expect(next.page_settings?.['5']).toEqual({ print_only: true });
    }
  });

  it('creates missing front matter once and shifts unplaced body captions in all scripts', () => {
    const original = { ...plannedBook(), visible_images: [], storyboard: undefined, image_adjustments: {}, page_settings: {}, print_settings: undefined };
    const created = insertStoryPage(original, null, 'en-US');
    const next = { ...original, ...created.updates };
    expect(next.visible_images).toHaveLength(3);
    expect(next.visible_images[2]).toBe(storyPlaceholder(created.id));
    expect(parseStoryScript(next.languages!['en-US'].script).pageText.get(1)).toBe('Half title');
    expect(parseStoryScript(next.languages!['en-US'].script).pageText.get(2)).toBe('');
    expect(parseStoryScript(next.languages!['en-US'].script).pageText.get(3)).toBe('First');
    expect(parseStoryScript(next.languages!['zh-CN'].script).pageText.get(3)).toBe('正文一');
    expect(parseStoryScript(next.global_script!).pageText.get(3)).toBe('Legacy first');
    const blank = insertBlankPage(next, null);
    const extended = { ...next, ...blank.updates };
    expect(extended.visible_images[2]).toBe(storyPlaceholder(created.id));
    expect(extended.visible_images[3]).toBe(`blank://empty-${blank.id}`);
  });

  it('reserves a new trailing body slot even when the manuscript already has unplaced captions', () => {
    const original = { ...plannedBook(), visible_images: ['cover.png', 'blank://legacy-title'],
      print_settings: undefined, storyboard: undefined };
    const created = insertBlankPage(original, null);
    const next = { ...original, ...created.updates };
    expect(next.visible_images.slice(-1)).toEqual([`blank://empty-${created.id}`]);
    for (const content of Object.values(next.languages!)) {
      const parsed = parseStoryScript(content.script);
      expect(parsed.pageText.get(2)).toBeUndefined();
      expect(parsed.pageText.get(3)).toBeTruthy();
    }
    expect(parseStoryScript(next.global_script!).pageText.get(3)).toBe('Legacy first');
  });
});

describe('setting a draft page blank', () => {
  it('clears every edition and the page scene while preserving identity and output settings', () => {
    const base = plannedBook();
    const original: ProjectState = { ...base, languages: {
      ...base.languages!, 'en-US': {
        ...base.languages!['en-US'],
        script: '[Cover]\nTitle\n[Title]\nHalf title\n[1]\nFirst\n[2]\nOld copy\n[3]\nBack\n[2]\nNew copy',
      },
    } };
    const history = new ProjectHistory<ProjectState>(structuredClone, 50, sameProjectContent);
    history.reset(original);
    const converted = { ...original, ...setStoryPageBlank(original, 3) };
    history.push(converted);
    expect(converted.visible_images).toEqual(['cover.png', 'blank://legacy-title', 'first.png', 'blank://empty-draft-second', 'back.png']);
    expect(getStoryboard(converted).page_ids).toEqual(getStoryboard(original).page_ids);
    expect(converted.storyboard?.scenes).toEqual({ first: 'First scene', back: 'Back scene' });
    expect(converted.storyboard?.source).toBe('Manuscript');
    expect(converted.languages!['en-US'].script).not.toMatch(/Old copy|New copy/);
    expect(parseStoryScript(converted.languages!['en-US'].script).pageText.get(4)).toBe('Back');
    expect(parseStoryScript(converted.languages!['zh-CN'].script).pageText.get(3)).toBe('');
    expect(parseStoryScript(converted.global_script!).pageText.get(3)).toBe('');
    expect(converted.languages!['en-US'].page_text_overrides).toEqual(original.languages!['en-US'].page_text_overrides);
    expect(converted.image_adjustments).toEqual(original.image_adjustments);
    expect(converted.page_settings).toEqual(original.page_settings);
    expect(isPagePrintOnly(converted, 3)).toBe(true);
    expect(isStoryDraftPlaceholder(converted.visible_images[3], 'body')).toBe(false);
    expect(setStoryPageBlank(converted, 3)).toEqual({});
    expect(history.undo()).toEqual(original);
    expect(history.redo()).toEqual(converted);
  });

  it('makes a legacy title an ordinary electronic blank while keeping each title tag and the existing cover', () => {
    const original = plannedBook();
    const next = { ...original, ...setStoryPageBlank(original, 1) };
    expect(next.visible_images[1]).toBe('blank://empty-title');
    expect(isStoryDraftPlaceholder(next.visible_images[1], 'title')).toBe(false);
    expect(isPagePrintOnly(next, 1)).toBe(false);
    expect(next.storyboard?.page_ids[1]).toBe('title');
    for (const content of Object.values(next.languages!)) {
      expect(parseStoryScript(content.script)).toMatchObject({ hasTitle: true });
      expect(parseStoryScript(content.script).pageText.get(1)).toBe('');
      expect(parseStoryScript(content.script).pageText.get(0)).toBeTruthy();
    }
  });

  it('clears a draft cover’s captions and author bylines, including an old legacy byline', () => {
    const base = plannedBook();
    const original = { ...base, visible_images: [storyPlaceholder('cover'), ...base.visible_images.slice(1)], author_name: 'Legacy credit' };
    const next = { ...original, ...setStoryPageBlank(original, 0) };
    expect(next.visible_images[0]).toBe('blank://empty-cover');
    expect(next.author_name).toBe('');
    for (const content of Object.values(next.languages!)) {
      const parsed = parseStoryScript(content.script);
      expect(parsed.pageText.get(0)).toBe('');
      expect(parsed.author).toBe('');
      expect(parsed.pageText.get(1)).toBeTruthy();
    }
  });
});
