import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { EditorMenuStore } from '../editor/editorMenus';
import type { PageComposition, ProjectState } from '../project/model';
import type { StoryPage } from '../utils/storyPageRenderer';
import { CompositionCanvas } from './CompositionCanvas';
import { LayoutInspector, RegionGeometryControls } from './canvas-tools/CompositionInspector';
import { canClearRegionSelectionOnEscape, compositionRegions, dragRegionRect, editRegionRectField, regionForCanvasTool,
  sameRegionRect, selectedFullPageArtwork, type CompositionRegion } from './canvas-tools/compositionGeometry';
import { effectiveRegionRect, storyPageWithTextRect, textRegionHeightEdit } from './canvas-tools/storyRegionRects';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../i18n', () => ({ default: { t: (key: string) => key }, localizeAppError: String }));
vi.mock('./StoryTextOverlay', () => ({ StoryTextOverlay: () => null }));

describe('composition canvas geometry', () => {
  const region = { x: .2, y: .3, width: .4, height: .5 };
  it('moves the entire selected region without moving any corner outside the page', () => {
    expect(dragRegionRect(region, 'move', -2, 2)).toEqual({ x: 0, y: .5, width: .4, height: .5 });
    expect(dragRegionRect(region, 'move', .086, -.096)).toEqual({ x: .285, y: .205, width: .4, height: .5 });
  });
  it('resizes from either corner with a fixed opposite corner and minimum extent', () => {
    const resized = dragRegionRect(region, 'nw', .1, -.1);
    expect(resized.x).toBeCloseTo(.3);
    expect(resized.y).toBeCloseTo(.2);
    expect(resized.x + resized.width).toBeCloseTo(.6);
    expect(resized.y + resized.height).toBeCloseTo(.8);
    const tiny = dragRegionRect(region, 'se', -2, -2);
    expect(tiny.width).toBeCloseTo(.01);
    expect(tiny.height).toBeCloseTo(.01);
    expect(tiny.x).toBe(.2);
    expect(tiny.y).toBe(.3);
  });
  it('constrains manual percentage fields and recognizes an unchanged rect', () => {
    expect(editRegionRectField(region, 'x', .95).x).toBe(.6);
    expect(editRegionRectField(region, 'height', 2).height).toBe(.7);
    expect(editRegionRectField(region, 'width', -.2).width).toBe(.01);
    expect(sameRegionRect(region, dragRegionRect(region, 'move', 0, 0))).toBe(true);
  });
  it('resizes automatic text from its horizontal sides without changing vertical geometry', () => {
    const east = dragRegionRect(region, 'e', .1, -.4);
    expect(east.x).toBeCloseTo(region.x);
    expect(east.width).toBeCloseTo(.5);
    expect(east.y).toBe(region.y);
    expect(east.height).toBeCloseTo(region.height);
    const west = dragRegionRect(region, 'w', .1, .4);
    expect(west.x).toBeCloseTo(.3);
    expect(west.width).toBeCloseTo(.3);
    expect(west.y).toBe(region.y);
    expect(west.height).toBeCloseTo(region.height);
  });
});

const storedRect = { x: .2, y: .25, width: .6, height: .09 };
const measuredRect = { ...storedRect, height: .235 };
const autoRegion: Extract<CompositionRegion, { kind: 'text' }> = {
  id: 'text-1', kind: 'text', name: 'Caption', rect: storedRect, slot: 1, auto_height: true,
};
const fixedRegion = { ...autoRegion, auto_height: undefined };
const project: ProjectState = {
  project_name: 'Book', last_modified: '1', visible_images: ['page.png'], trashed_images: [], canvas_width: 1000, canvas_height: 800,
};
const composition: PageComposition = {
  image_regions: [{ id: 'image-1', name: 'Image 1', rect: { x: 0, y: 0, width: 1, height: 1 }, scene: '', fit: 'contain' }],
  text_regions: [autoRegion],
};

describe('layout selection and automatic height', () => {
  it('passes a populated selected artwork to full-page layout and leaves other choices to the domain', () => {
    const first = { ...composition.image_regions[0], source: 'first.png' };
    const second = { ...first, id: 'image-2', source: 'second.png' };
    const empty = { ...first, id: 'image-3', source: undefined };
    const split = { ...composition, image_regions: [first, second, empty] };
    expect(selectedFullPageArtwork(split, 'image-2')).toBe('image-2');
    expect(selectedFullPageArtwork(split, 'image-1')).toBe('image-1');
    expect(selectedFullPageArtwork(split, 'image-3')).toBeUndefined();
    expect(selectedFullPageArtwork(split, 'text-1')).toBeUndefined();
    expect(selectedFullPageArtwork(split, null)).toBeUndefined();
  });

  it('keeps a cleared selection empty and chooses a first region only on explicit tool activation', () => {
    const regions = compositionRegions(composition);
    expect(regionForCanvasTool('layout', regions, null)).toBeNull();
    expect(regionForCanvasTool('layout', regions, 'text-1')).toBe('text-1');
    expect(regionForCanvasTool('layout', regions, 'deleted')).toBeNull();
    expect(regionForCanvasTool('image', regions, null)).toBeNull();
    expect(regionForCanvasTool('text', regions, 'image-1')).toBeNull();
    expect(regionForCanvasTool('image', regions, null, true)).toBe('image-1');
    expect(regionForCanvasTool('text', regions, 'image-1', true)).toBe('text-1');

    const inspect = (selectedRegionId: string | null) => renderToStaticMarkup(<LayoutInspector composition={composition}
      pageRole="body" selectedRegionId={selectedRegionId} onSelect={() => {}} onClearSelection={() => {}}
      onPreset={() => {}} onAdd={() => {}} onEdit={() => true} onOpenTool={() => {}} onRemoveRegion={() => {}} />);
    const markup = inspect(null);
    expect(markup).toContain('data-layout-region-id="image-1"');
    expect(markup).toContain('data-layout-region-id="text-1"');
    expect(markup).not.toContain('data-remove-region');
    expect(markup).not.toContain('data-region-geometry');
    expect(inspect('text-1')).toContain('layout.editTextAndPosition');
    expect(inspect('text-1')).not.toContain('data-region-geometry');
    expect(inspect('image-1')).toContain('data-edit-region="image"');
    expect(inspect('image-1')).not.toContain('data-region-geometry');
  });

  it('gives an open menu, prevented Escape, edits and modals priority over region cancellation', () => {
    const menus = new EditorMenuStore();
    const menu = { id: 'canvas', area: 'editor' } as const;
    const escape = { key: 'Escape', defaultPrevented: false, isComposing: false };
    const context = { editingText: false, modal: false };
    menus.update(menu, true);
    expect(canClearRegionSelectionOnEscape(escape, context, menus.hasActive())).toBe(false);
    menus.update(menu, null);
    expect(canClearRegionSelectionOnEscape({ ...escape, defaultPrevented: true }, context, menus.hasActive())).toBe(false);
    expect(canClearRegionSelectionOnEscape(escape, { ...context, editingText: true }, false)).toBe(false);
    expect(canClearRegionSelectionOnEscape(escape, { ...context, modal: true }, false)).toBe(false);
    expect(canClearRegionSelectionOnEscape({ ...escape, isComposing: true }, context, false)).toBe(false);
    expect(canClearRegionSelectionOnEscape(escape, context, menus.hasActive())).toBe(true);
  });

  it('uses measured automatic geometry and freezes it when switching to fixed height', () => {
    expect(effectiveRegionRect(autoRegion, { 'text-1': measuredRect })).toEqual(measuredRect);
    expect(effectiveRegionRect(fixedRegion, { 'text-1': measuredRect })).toEqual(storedRect);
    expect(textRegionHeightEdit(autoRegion, measuredRect, false, false)).toEqual({
      id: 'text-1', kind: 'text', action: 'update', auto_height: false, rect: measuredRect,
    });
    expect(textRegionHeightEdit(autoRegion, measuredRect, true, false)).toEqual({
      id: 'text-1', kind: 'text', action: 'update', auto_height: false, language_rect: measuredRect,
    });
    expect(textRegionHeightEdit(fixedRegion, storedRect, false, true)).toEqual({
      id: 'text-1', kind: 'text', action: 'update', auto_height: true,
    });

    const inspect = (region: typeof autoRegion) => renderToStaticMarkup(<RegionGeometryControls region={region} project={project}
      pageId="page" textRegionRects={{ 'text-1': measuredRect }} onEdit={() => true} onRectCommit={() => {}} />);
    const auto = inspect(autoRegion);
    const fixed = inspect(fixedRegion);
    const heightField = (markup: string) => /<input[^>]*data-region-geometry="height"[^>]*>/.exec(markup)?.[0] ?? '';
    expect(auto).toContain('data-region-auto-height');
    expect(auto).toContain('data-region-geometry="width"');
    expect(heightField(auto)).toBe('');
    expect(heightField(fixed)).not.toMatch(/readonly/i);
    expect(heightField(fixed)).toContain('value="9"');
  });

  it('exposes an implicit caption at its measured coordinates and leaves no selection overlay while reading', () => {
    const legacy: PageComposition = { ...composition, text_regions: [{ ...fixedRegion, legacy_layout: true }] };
    const page: StoryPage = {
      index: 1, role: 'body', width: 1000, height: 800,
      image: { source: 'blank://body', scale: 1, offsetX: 0, offsetY: 0, backgroundColor: 'transparent',
        adjustments: { brightness: 0, exposure: 0, highlights: 0, shadows: 0, contrast: 0, saturate: 0, temperature: 0, tint: 0 } },
      textLayers: [{ id: 'main', text: 'Caption', fontFamily: 'Arial', fontWeight: 400, fontSize: 30, color: '#000000',
        readabilityMode: 'none', readabilityStrength: 100, maxWidthPercent: 60, offsetX: 0, offsetY: 0 }],
    };
    const markup = renderToStaticMarkup(<CompositionCanvas page={page} composition={legacy} scale={0.5} tool={null} selectedRegionId="text-1"
      textRegionRects={{ 'text-1': { ...measuredRect, y: .1 } }} onSelect={() => {}} onOpenTool={() => {}}
      onRemoveRegion={() => {}} onRectCommit={() => {}} onRotationCommit={() => {}} />);
    const caption = /<button[^>]*data-composition-region="text-1"[^>]*>/.exec(markup)?.[0];
    expect(caption).toContain('top:10%');
    expect(caption).toContain('aria-label="layout.openRegionInspector"');
    expect(caption).toContain('data-guides="false"');
    expect(markup).not.toContain('composition-region-label');
  });

  it('previews width changes for hidden text without making the text visible or mutating the original', () => {
    const layer = {
      id: 'text-1', slot: 1, text: 'Hidden caption', rect: storedRect, autoHeight: true,
      fontFamily: 'Arial', fontWeight: 400, fontSize: 30, color: '#000000', readabilityMode: 'none' as const,
      readabilityStrength: 100, maxWidthPercent: 100, offsetX: 0, offsetY: 0,
    };
    const page: StoryPage = {
      index: 0, role: 'body', width: 1000, height: 800,
      image: { source: 'page.png', scale: 1, offsetX: 0, offsetY: 0, backgroundColor: '#ffffff',
        adjustments: { brightness: 0, exposure: 0, highlights: 0, shadows: 0, contrast: 0, saturate: 0, temperature: 0, tint: 0 } },
      textLayers: [], hiddenTextLayers: [layer],
    };
    const wider = { ...storedRect, width: .75 };
    const preview = storyPageWithTextRect(page, autoRegion, wider);
    expect(preview.textLayers).toEqual([]);
    expect(preview.hiddenTextLayers?.[0]).toMatchObject({ id: autoRegion.id, rect: wider, text: layer.text, autoHeight: true });
    expect(page.hiddenTextLayers?.[0].rect).toEqual(storedRect);
  });
});
