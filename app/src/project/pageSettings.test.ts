import { describe, expect, it } from 'vitest';
import type { PrintSettings, ProjectState } from './model';
import {
  blankPageSource,
  canRepaginatePlaceholder,
  getElectronicStoryPageCount,
  isBackCoverPage,
  isPagePrintOnly,
  isPageTextHidden,
  isStoryDraftPlaceholder,
  setPagePrintOnly,
  setPageTextHidden,
} from './pageSettings';

function project(pageSettings?: ProjectState['page_settings']): ProjectState {
  return {
    schema_version: 2,
    project_name: 'Pages',
    last_modified: '2026-09-05T00:00:00Z',
    visible_images: ['cover.png', 'blank://old', 'blank://new'],
    trashed_images: [],
    global_script: '',
    canvas_width: 1024,
    canvas_height: 1024,
    page_settings: pageSettings,
  };
}

describe('page output settings', () => {
  it('distinguishes intentionally blank pages from old title and story placeholders', () => {
    const blank = blankPageSource('story-title-id');
    expect(blank).toBe('blank://empty-story-title-id');
    expect(isStoryDraftPlaceholder(blank, 'title')).toBe(false);
    expect(isStoryDraftPlaceholder(blank, 'body')).toBe(false);
    expect(canRepaginatePlaceholder(blank, 'title', false)).toBe(false);
    expect(canRepaginatePlaceholder(blank, 'title', true)).toBe(false);
    expect(isStoryDraftPlaceholder('blank://legacy-title', 'title')).toBe(true);
    expect(canRepaginatePlaceholder('blank://legacy-title', 'title', true)).toBe(true);
    expect(isStoryDraftPlaceholder('blank://story-body', 'body')).toBe(true);
  });

  it('labels only an explicitly configured non-first final page as the back cover without altering export flags', () => {
    const settings: PrintSettings = { has_back_cover: true, paper_size: 'A4', paper_orientation: 'portrait', book_size: 'A5', layout_mode: '2-up',
      binding_method: 'saddle', spine_mm: 5, binding_margin_mm: 10, hardware_margin_mm: 0, crop_marks: true, offset_x: 0,
      offset_y: 0, paper_alignment: 'left', auto_snap_content: true, double_sided: true };
    const original = project({ '2': { print_only: true } });
    expect(isBackCoverPage(original, 2)).toBe(false);
    const configured = { ...original, print_settings: settings };
    expect([0, 1, 2].map(index => isBackCoverPage(configured, index))).toEqual([false, false, true]);
    expect(isBackCoverPage({ ...configured, visible_images: ['cover.png'] }, 0)).toBe(false);
    expect(isBackCoverPage({ ...configured, print_settings: { ...settings, has_back_cover: false } }, 2)).toBe(false);
    expect(getElectronicStoryPageCount(configured)).toBe(getElectronicStoryPageCount(original));
  });

  it('keeps pages from old projects in electronic output by default', () => {
    const state = project();

    expect(isPagePrintOnly(state, 1)).toBe(false);
    expect(getElectronicStoryPageCount(state)).toBe(3);
  });

  it('adds and removes the print-only property without leaving an empty entry', () => {
    const enabled = setPagePrintOnly(undefined, 2, true);
    const state = project(enabled);

    expect(isPagePrintOnly(state, 2)).toBe(true);
    expect(getElectronicStoryPageCount(state)).toBe(2);
    expect(setPagePrintOnly(enabled, 2, false)).toEqual({});
  });

  it('toggles text visibility independently of print-only and old projects remain visible', () => {
    const old = project({ '1': { print_only: true } });
    expect(isPageTextHidden(old, 1)).toBe(false);
    const both = setPageTextHidden(old.page_settings, 1, true);
    expect(both).toEqual({ '1': { print_only: true, hide_text: true } });
    expect(isPageTextHidden(project(both), 1)).toBe(true);
    expect(setPagePrintOnly(both, 1, false)).toEqual({ '1': { hide_text: true } });
    expect(setPageTextHidden(both, 1, false)).toEqual(old.page_settings);
    expect(setPageTextHidden({ '1': { hide_text: true } }, 1, false)).toEqual({});
    expect(old.page_settings).toEqual({ '1': { print_only: true } });
  });
});
