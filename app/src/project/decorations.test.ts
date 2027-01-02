import { describe, expect, it } from 'vitest';
import type { PageComposition, PageDecoration, ProjectState } from './model';
import { adoptDecorationImage, decorationTargetIsCurrent, newDecoration, pagePaintDecoration, pagePaintRevision,
  restoreDecorationSource, visiblePageDecorations } from './decorations';

const page: ProjectState = { project_name: 'Book', last_modified: '1', visible_images: ['art.png'], trashed_images: [],
  canvas_width: 1000, canvas_height: 800 };

describe('decoration and Paint adoption', () => {
  it('replaces the bitmap preview while keeping its independently editable vector and placement', () => {
    const vector = { ...newDecoration({ shape: 'rays' }), rotation: 24, opacity: .8, stroke_variation: true, brush_texture: true };
    const [painted] = adoptDecorationImage([vector], { pageId: 'body', layer: vector },
      { source: 'rays.png', width: 1000, height: 800 }, { width: 1000, height: 800 }, true);
    expect(painted).toMatchObject({ id: vector.id, shape: 'rays', rect: vector.rect, rotation: 24, opacity: .8, source: 'rays.png' });
    expect(restoreDecorationSource(painted)).toEqual(vector);
  });

  it('allows unrelated page and text edits during a Paint exchange and detects visual conflicts', () => {
    const vector = newDecoration({ shape: 'sparkle' });
    const composition: PageComposition = { image_regions: [], decorations: [vector], text_regions: [] };
    const target = { pageId: 'body', pageRevision: pagePaintRevision(page, composition) };
    expect(decorationTargetIsCurrent({ ...page, global_script: 'different', visible_images: ['art.png', 'new-page.png'] }, composition, target)).toBe(true);
    expect(decorationTargetIsCurrent(page, { ...composition, decorations: [{ ...vector, opacity: .5 }] }, target)).toBe(false);
    const brushed = { ...composition, decorations: [{ ...vector, brush_texture: true }] };
    expect(decorationTargetIsCurrent(page, brushed, target)).toBe(false);
    expect(decorationTargetIsCurrent(page, brushed, { pageId: 'body', layer: vector })).toBe(false);
    const irregular = { ...composition, decorations: [{ ...vector, stroke_variation: true }] };
    expect(decorationTargetIsCurrent(page, irregular, target)).toBe(false);
    expect(decorationTargetIsCurrent(page, irregular, { pageId: 'body', layer: vector })).toBe(false);
    const reordered = Object.fromEntries(Object.entries(vector).reverse()) as unknown as PageDecoration;
    expect(decorationTargetIsCurrent(page, { ...composition, decorations: [reordered] }, { pageId: 'body', layer: vector })).toBe(true);
  });

  it('retains the original visual objects under a reversible page replacement', () => {
    const vector = newDecoration({ shape: 'line' });
    const replacement = pagePaintDecoration('painted.png', true);
    const later = newDecoration({ shape: 'motion' });
    expect(visiblePageDecorations([vector, replacement, later])).toEqual({ replacesArt: true, layers: [replacement, later] });
    expect(visiblePageDecorations([vector, { ...replacement, hidden: true }, later])).toEqual({ replacesArt: false, layers: [vector, later] });
  });
});
