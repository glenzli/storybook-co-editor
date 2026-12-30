import { describe, expect, it, vi } from 'vitest';
import { applyScriptStructure } from '../editor/scriptStructure';
import { planScriptPages } from '../editor/scriptPages';
import { parseStoryScript } from '../story/script';
import { createProjectLanguage, getProjectLanguage } from './languages';
import { getStoryboard } from './storyboard';
import { ProjectHistory, sameProjectContent } from './history';
import type { ProjectState } from './model';
import { migrateProjectState } from './migrate';
import { restoreVersionFrame, restoreVersionPage, suggestRestoreSlot } from './versionHistory';

vi.mock('../i18n', () => ({ getPublicationLanguage: () => 'en-US' }));

function book(): ProjectState {
  return migrateProjectState({
    project_name: 'Version history fixture', last_modified: '2026-12-15T00:00:00Z',
    visible_images: ['cover.png', 'one.png', 'two.png', 'three.png'], trashed_images: [],
    default_language: 'en', canvas_width: 1024, canvas_height: 1024,
    languages: {
      en: createProjectLanguage('en', '[Cover]\nThe book\n\n[1]\nOne\n\n[2]\nTwo\n\n[2.2]\nAnd more\n\n[3]\nThree'),
      'zh-CN': createProjectLanguage('zh-CN', '[Cover]\n绘本\n\n[1]\n第一段\n\n[2]\n第二段\n\n[2.2]\n还有一段\n\n[3]\n第三段'),
    },
    storyboard: { page_ids: ['cover', 'one', 'two', 'three'], source: '', style: '', references: [], scenes: { two: 'Old scene' } },
    page_compositions: {
      two: {
        preset: 'columns',
        image_regions: [
          { id: 'image-1', name: 'Left', source: 'two.png', scene: 'Old left', rect: { x: 0, y: 0, width: .5, height: 1 }, fit: 'contain' },
          { id: 'image-2', name: 'Right', source: 'right.png', scene: 'Old right', rect: { x: .5, y: 0, width: .5, height: 1 }, fit: 'cover' },
        ],
        text_regions: [
          { id: 'text-1', name: '', slot: 1, rect: { x: .1, y: .1, width: .4, height: .2 } },
          { id: 'text-2', name: '', slot: 2, rect: { x: .1, y: .7, width: .4, height: .2 } },
        ],
      },
    },
  });
}

const caption = (book: ProjectState, lang: string, physical: number, slot = 1) =>
  parseStoryScript(getProjectLanguage(book, lang).script).pageRegions.get(physical)?.get(slot);
const order = (state: ProjectState) => getStoryboard(state).page_ids;

describe('version restoration', () => {
  it('restores a moved page by ID at its current position and can undo it', () => {
    const original = book();
    const moved = applyScriptStructure(original, 'en', [{ action: 'move', pageId: 'two', at: { pageId: 'three', side: 'after' } }]).state;
    const live = structuredClone(moved);
    live.languages!.en.script = live.languages!.en.script.replace('And more', 'A new line');
    live.page_compositions!.two.image_regions[0].source = 'different.png';
    const restored = restoreVersionPage(live, original, 'two');
    expect(order(restored)).toEqual(['cover', 'one', 'three', 'two']);
    expect(caption(restored, 'en', 2)).toBe('Three');
    expect(caption(restored, 'en', 3, 2)).toBe('And more');
    expect(caption(restored, 'zh-CN', 3, 2)).toBe('还有一段');
    expect(restored.page_compositions!.two).toEqual(original.page_compositions!.two);

    const undo = new ProjectHistory<ProjectState>(structuredClone, 50, sameProjectContent);
    undo.reset(live);
    undo.push(restored);
    expect(undo.undo()).toEqual(live);
    expect(undo.redo()).toEqual(restored);
  });

  it('inserts a deleted page with its original ID, caption slots, and translations', () => {
    const original = book();
    const deleted = applyScriptStructure(original, 'en', [{ action: 'delete', pageId: 'two' }]).state;
    expect(suggestRestoreSlot(deleted, original, 'two')).toBe(2);
    const restored = restoreVersionPage(deleted, original, 'two', 1);
    expect(order(restored)).toEqual(['cover', 'two', 'one', 'three']);
    expect(caption(restored, 'en', 1, 2)).toBe('And more');
    expect(caption(restored, 'zh-CN', 1, 2)).toBe('还有一段');
    expect(caption(restored, 'zh-CN', 2)).toBe('第一段');
    expect(restored.page_compositions!.two).toEqual(original.page_compositions!.two);
    expect(restored.trashed_images).not.toContain('right.png');
  });

  it('restores a deleted title using the script structure and keeps following identities', () => {
    const original = book();
    const titlePlan = planScriptPages(original, 'en', getProjectLanguage(original, 'en').script.replace('[1]', '[Title]\nAn opening\n\n[1]'));
    if (!titlePlan.ok) throw new Error('Title fixture should paginate');
    const titled = { ...original, ...titlePlan.updates };
    const titleId = order(titled)[1];
    const restored = restoreVersionPage(original, titled, titleId);
    expect(order(restored)).toEqual(['cover', titleId, 'one', 'two', 'three']);
    expect(caption(restored, 'en', 1)).toBe('An opening');
    expect(caption(restored, 'zh-CN', 3, 2)).toBe('还有一段');
  });

  it('restores a single frame without changing the neighboring frame, script, or current position', () => {
    const original = book();
    const live = structuredClone(original);
    const [left, right] = live.page_compositions!.two.image_regions;
    left.source = 'new-left.png'; left.scene = 'New left'; left.rect.width = .42;
    right.source = 'new-right.png'; right.scene = 'New right';
    const restored = restoreVersionFrame(live, original, 'two', 'image-1');
    const frames = restored.page_compositions!.two.image_regions;
    expect(frames[0]).toMatchObject({ source: 'two.png', scene: 'Old left', rect: { width: .42 }, fit: 'contain' });
    expect(frames[1]).toEqual(right);
    expect(restored.languages).toEqual(live.languages);
    expect(restored.trashed_images).toContain('new-left.png');
    expect(restored.trashed_images).not.toContain('new-right.png');
  });

  it('reinstates a removed frame without rolling back the remaining frame', () => {
    const original = book();
    const live = structuredClone(original);
    const composition = live.page_compositions!.two;
    composition.image_regions[0].source = 'kept.png';
    composition.image_regions.pop();
    composition.retired_region_ids = ['image-2'];
    const restored = restoreVersionFrame(live, original, 'two', 'image-2');
    expect(restored.page_compositions!.two).toMatchObject({
      preset: 'free', retired_region_ids: [],
      image_regions: [{ source: 'kept.png' }, { source: 'right.png', id: 'image-2' }],
    });
  });
});
