import { afterEach, describe, expect, it, vi } from 'vitest';
import { effectiveRegionRect, regionGeometryEdit, storyPageWithTextRect } from '../components/canvas-tools/storyRegionRects';
import { applyPageRegionEdits, adoptPageRegionArtwork, getPageComposition, setPageLayout } from '../project/pageComposition';
import { resolveProjectLanguageState } from '../project/languages';
import type { ProjectState } from '../project/model';
import { effectsFromMode } from '../text-design/effects';
import { buildStoryPages, drawStoryPageText, getStoryImageDrawRect, getStoryTextRegionRects, layoutStoryPageText, renderStoryPageArtworkToCanvas } from './storyPageRenderer';

vi.mock('../i18n', () => ({ default: { t: (key: string) => key } }));
afterEach(() => vi.unstubAllGlobals());

const base: ProjectState = {
  project_name: 'Multiregion fixture', last_modified: '2026-12-21T00:00:00Z',
  visible_images: ['cover.png', 'first.png'], trashed_images: [],
  storyboard: { page_ids: ['cover', 'body'], scenes: { body: 'A forest' }, source: '', style: '', references: [] },
  canvas_width: 1000, canvas_height: 800, default_language: 'zh-CN',
  languages: {
    'zh-CN': { script: '[Cover]\n封面\n[Author]\n作者\n[1]\n森林\n', inner_text_settings: { text_color: '#000000' } },
    'en-US': { script: '[Cover]\nCover\n[Author]\nAuthor\n[1]\nForest' },
  },
  image_adjustments: { '1': { offset_x: 5, scale: 1.1, brightness: 10 } },
};
const url = (source: string) => `asset://${encodeURIComponent(source)}`;

function makeComposition(automatic = false) {
  let state = { ...base, ...setPageLayout(base, 'body', 'columns') };
  const composition = getPageComposition(state, 'body')!;
  const secondImage = composition.image_regions[1].id;
  const secondText = composition.text_regions[1].id;
  state = { ...state, ...adoptPageRegionArtwork(state, 'body', secondImage, 'second image.png') };
  state = { ...state, ...applyPageRegionEdits(state, 'body', 'zh-CN', [{ id: secondText, kind: 'text', action: 'update', text: '小鸟' }]) };
  state = { ...state, ...applyPageRegionEdits(state, 'body', 'en-US', [{ id: secondText, kind: 'text', action: 'update',
    text: 'A bird in the trees.', style: { font_size: 42, text_color: '#112233', text_align: 'right' },
    language_rect: { x: .55, y: .7, width: .4, height: .25 } }]) };
  // The existing tests model older explicitly saved boxes with no auto-height
  // field. New tests opt into the current automatic geometry.
  const saved = state.page_compositions!.body;
  state = { ...state, page_compositions: { ...state.page_compositions, body: {...saved,
    text_regions: saved.text_regions.map(region => {
      const next = { ...region };
      if (automatic && !region.legacy_layout) next.auto_height = true;
      else delete next.auto_height;
      return next;
    }),
  } } };
  return { state, secondImage, secondText, zh: buildStoryPages(resolveProjectLanguageState(state, 'zh-CN'), state.visible_images.map(url), url),
    en: buildStoryPages(resolveProjectLanguageState(state, 'en-US'), state.visible_images.map(url), url) };
}

function measuringContext() {
  const context = {
    font: '', save: vi.fn(), restore: vi.fn(), beginPath: vi.fn(), rect: vi.fn(), clip: vi.fn(), fillText: vi.fn(), strokeText: vi.fn(),
    measureText(text: string) { return { width: Array.from(text).length * Number(this.font.match(/([\d.]+)px/)?.[1] ?? 20) / 2 }; },
  };
  return { mock: context, context: context as unknown as CanvasRenderingContext2D };
}

describe('shared region rendering', () => {
  it('resolves legacy artwork in previews without trying to load blank placeholders', () => {
    const blank = 'blank://empty-body';
    const state = resolveProjectLanguageState({ ...base, visible_images: ['cover.png', 'reassigned.png', blank] }, 'en-US');
    expect(buildStoryPages(state, undefined, url).map(page => page.image.source))
      .toEqual([url('cover.png'), url('reassigned.png'), blank]);
    expect(buildStoryPages(state, ['resolved-cover', 'resolved-art', blank], url)[1].image.source)
      .toBe('resolved-art');
  });

  it.each(['left', 'right'] as const)('projects a legacy %s-aligned box and preserves unedited anchors through promotion', alignment => {
    const state: ProjectState = { ...base, default_language: 'en-US', languages: {
      'en-US': { ...base.languages!['en-US'], script: '[Cover]\nCover\n[Author]\nAuthor\n[1]\nSmall birds sing\nA lantern is lit',
        page_text_overrides: { '1': { offset_x: -58, offset_y: -325, text_align: alignment, max_width_percent: 62, readability_mode: 'panel' } } },
    } };
    const snapshot = structuredClone(state);
    const { context } = measuringContext();
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => context }) });
    const page = buildStoryPages(resolveProjectLanguageState(state, 'en-US'))[1];
    const legacy = layoutStoryPageText(context, page)[0];
    const region = { ...getPageComposition(state, 'body', 'en-US')!.text_regions[0], kind: 'text' as const };
    const frame = effectiveRegionRect(region, getStoryTextRegionRects(context, page));
    expect(frame.y).toBeLessThan(.6);
    expect(frame.y).not.toBe(region.rect.y);
    expect(state).toEqual(snapshot);
    expect(page.textLayers[0].rect).toBeUndefined();

    const movedX = { ...frame, x: frame.x + .05 };
    const movedY = { ...frame, y: frame.y + .05 };
    const previewX = layoutStoryPageText(context, storyPageWithTextRect(page, region, movedX))[0];
    const previewY = layoutStoryPageText(context, storyPageWithTextRect(page, region, movedY))[0];
    expect(previewX.fontSize).toBe(legacy.fontSize);
    expect(previewX.lines.map(line => line.text)).toEqual(legacy.lines.map(line => line.text));
    expect(previewX.lines[0].y).toBeCloseTo(legacy.lines[0].y);
    expect(previewX.lines[0].x - legacy.lines[0].x).toBeCloseTo(page.width * .05);
    expect(previewY.lines[0].x).toBeCloseTo(legacy.lines[0].x);
    expect(previewY.lines[0].y - legacy.lines[0].y).toBeCloseTo(page.height * .05);

    const edit = regionGeometryEdit(state, 'body', 'en-US', page, region, movedX);
    expect(edit).toMatchObject({ rect: { x: movedX.x, y: movedX.y }, auto_height: true });
    const next = { ...state, ...applyPageRegionEdits(state, 'body', 'en-US', [edit]) };
    const saved = buildStoryPages(resolveProjectLanguageState(next, 'en-US'))[1];
    expect(layoutStoryPageText(context, saved)[0]).toEqual(previewX);
    expect(next.languages!['en-US'].page_text_overrides).toEqual(state.languages!['en-US'].page_text_overrides);
  });

  it('converts only the selected edition and the independent byline on a legacy cover', () => {
    const state: ProjectState = { ...base, languages: {
      'en-US': { ...base.languages!['en-US'], cover_text_settings: { offset_x: -50, offset_y: -276 },
        author_text_settings: { offset_x: 76, offset_y: -195, text_align: 'right' } },
      'zh-CN': { ...base.languages!['zh-CN'], author_text_settings: { offset_x: -182, offset_y: 4 } },
    } };
    const { context } = measuringContext();
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => context }) });
    const before = (language: string) => buildStoryPages(resolveProjectLanguageState(state, language))[0];
    const page = before('en-US');
    const author = { ...getPageComposition(state, 'cover', 'en-US')!.text_regions[1], kind: 'text' as const };
    const frames = getStoryTextRegionRects(context, page);
    expect(frames['text-1'].y).not.toBe(frames.author.y);
    const moved = { ...frames.author, x: frames.author.x - .04 };
    const edit = regionGeometryEdit(state, 'cover', 'en-US', page, author, moved);
    expect(edit).toMatchObject({ language_rect: { x: moved.x, y: moved.y }, auto_height: true });
    expect(edit.rect).toBeUndefined();
    const next = { ...state, ...applyPageRegionEdits(state, 'cover', 'en-US', [edit]) };
    const english = buildStoryPages(resolveProjectLanguageState(next, 'en-US'))[0];
    const chinese = buildStoryPages(resolveProjectLanguageState(next, 'zh-CN'))[0];
    const preview = layoutStoryPageText(context, storyPageWithTextRect(page, author, moved));
    expect(layoutStoryPageText(context, english)[1]).toEqual(preview[1]);
    expect(layoutStoryPageText(context, english)[1].lines[0].y).toBeCloseTo(layoutStoryPageText(context, page)[1].lines[0].y);
    expect(layoutStoryPageText(context, english)[0].lines).toEqual(layoutStoryPageText(context, page)[0].lines);
    expect(chinese.textLayers[1].rect).toBeUndefined();
    expect(layoutStoryPageText(context, chinese)[1].lines).toEqual(layoutStoryPageText(context, before('zh-CN'))[1].lines);
    expect(next.languages!['zh-CN']).toEqual(state.languages!['zh-CN']);
  });

  it('measures empty legacy cover and hidden title boxes without publishing either', () => {
    const state: ProjectState = { ...base, visible_images: ['cover.png', 'title.png'], page_settings: { '1': { hide_text: true } },
      global_script: '[Cover]\n[Author]\n[Title]\nThe title', title_text_settings: { offset_y: -205 }, author_text_settings: { offset_y: -65 } };
    const { context } = measuringContext();
    const [cover, title] = buildStoryPages(state);
    expect(layoutStoryPageText(context, cover)).toEqual([]);
    expect(layoutStoryPageText(context, title)).toEqual([]);
    const coverFrames = getStoryTextRegionRects(context, cover);
    expect(coverFrames['text-1'].height).toBeGreaterThan(0);
    expect(coverFrames.author.y).not.toBe(coverFrames['text-1'].y);
    expect(getStoryTextRegionRects(context, title)['text-1'].y).toBeLessThan(.68);
  });

  it('keeps legacy cover/byline and artwork settings until layout is actually activated', () => {
    const state = resolveProjectLanguageState(base, 'en-US');
    const [cover, body] = buildStoryPages(state, state.visible_images.map(url), url);
    expect(cover.textLayers.map(layer => [layer.id, layer.text, layer.rect])).toEqual([['main', 'Cover', undefined], ['author', 'Author', undefined]]);
    expect(body.imageLayers).toBeUndefined();
    expect(body.image).toMatchObject({ source: url('first.png'), offsetX: 5, scale: 1.1, adjustments: { brightness: 10 } });
    expect(body.textLayers[0].id).toBe('main');
    const free = { ...base, ...setPageLayout(base, 'body', 'free') };
    const materialized = buildStoryPages(resolveProjectLanguageState(free, 'en-US'), free.visible_images.map(url), url)[1];
    expect(materialized.imageLayers?.[0]).toMatchObject(body.image);
    expect(materialized.textLayers[0].text).toBe('Forest');
    expect(materialized.textLayers[0].rect).toBeUndefined();
  });

  it('resolves every physical asset, preserves independent art and localizes each text rectangle', () => {
    const { zh, en, secondImage, secondText } = makeComposition();
    const body = en[1];
    expect(body.imageLayers?.map(layer => layer.source)).toEqual([url('first.png'), url('second image.png')]);
    expect(body.imageLayers?.[0]).toMatchObject({ scale: 1.1, offsetX: 5, adjustments: { brightness: 10 } });
    expect(body.imageLayers?.[1]).toMatchObject({ id: secondImage, fit: 'cover', scale: 1, offsetX: 0 });
    expect(zh[1].imageLayers).toEqual(body.imageLayers);
    expect(zh[1].textLayers.map(layer => layer.text)).toEqual(['森林', '小鸟']);
    expect(body.textLayers.map(layer => layer.text)).toEqual(['Forest', 'A bird in the trees.']);
    expect(body.textLayers[1]).toMatchObject({ id: secondText, rect: { x: .55, y: .7, width: .4, height: .25 }, color: '#112233', fontSize: 42, alignment: 'right' });
    expect(zh[1].textLayers[1].rect).not.toEqual(body.textLayers[1].rect);
  });

  it('writes existing explicit local and shared geometry back to their respective fields', () => {
    const { state, secondText } = makeComposition(true);
    const local = { ...getPageComposition(state, 'body', 'en-US')!.text_regions.find(region => region.id === secondText)!, kind: 'text' as const };
    const shared = { ...getPageComposition(state, 'body', 'zh-CN')!.text_regions.find(region => region.id === secondText)!, kind: 'text' as const };
    const localTarget = { ...local.rect, y: local.rect.y - .03 };
    const sharedTarget = { ...shared.rect, y: shared.rect.y - .03 };
    expect(regionGeometryEdit(state, 'body', 'en-US', undefined, local, localTarget)).toEqual({
      id: secondText, kind: 'text', action: 'update', language_rect: localTarget,
    });
    expect(regionGeometryEdit(state, 'body', 'zh-CN', undefined, shared, sharedTarget)).toEqual({
      id: secondText, kind: 'text', action: 'update', rect: sharedTarget,
    });
  });

  it('fits and wraps each text box independently at a consistent logical resolution', () => {
    const { en } = makeComposition();
    const page = en[1];
    const layer = page.textLayers[1];
    layer.text = 'A quiet rabbit watches a bird flying between the trees on a sunny morning.';
    layer.fontSize = 90;
    const { context } = measuringContext();
    const full = layoutStoryPageText(context, page)[1];
    const half = layoutStoryPageText(context, page, { x: 12, y: 20, width: 500, height: 400 })[1];
    expect(full.region).toEqual({ x: 550, y: 560, width: 400, height: 200 });
    expect(full.fontSize).toBeLessThan(90);
    expect(full.fontSize).toBeGreaterThanOrEqual(1);
    expect(full.regionOverflow).toBeUndefined();
    expect(full.lines.map(line => line.text).join(' ')).toBe(layer.text);
    expect(half.lines.map(line => line.text)).toEqual(full.lines.map(line => line.text));
    expect(half.lines[0].x).toBeCloseTo(12 + full.lines[0].x / 2);
    expect(half.lines[0].y).toBeCloseTo(20 + full.lines[0].y / 2);
    expect(full.bounds.x).toBeGreaterThanOrEqual(full.region!.x);
    expect(full.bounds.y).toBeGreaterThanOrEqual(full.region!.y);
  });

  it('keeps yummy and ordinary words intact in narrow and wide multi-image captions', () => {
    const { en } = makeComposition();
    const page = en[1];
    const layer = page.textLayers[1];
    layer.text = 'and—munch, munch!—yummy breakfast is here!';
    layer.fontSize = 42;
    layer.maxWidthPercent = 90;
    layer.readabilityMode = 'none';
    layer.effects = undefined;
    layer.rect = { x: .05, y: .1, width: .26, height: .8 };
    const { context } = measuringContext();
    const narrow = layoutStoryPageText(context, page)[1];
    expect(narrow.fontSize).toBe(42);
    expect(narrow.regionOverflow).toBeUndefined();
    expect(narrow.lines.map(line => line.text)).toEqual(['and—munch,', 'munch!—', 'yummy', 'breakfast', 'is here!']);
    expect(layoutStoryPageText(context, page, { x: 0, y: 0, width: 500, height: 400 })[1].lines.map(line => line.text))
      .toEqual(narrow.lines.map(line => line.text));
    layer.rect = { ...layer.rect, width: .5 };
    const wide = layoutStoryPageText(context, page)[1];
    expect(wide.lines.map(line => line.text)).toEqual(['and—munch, munch!—', 'yummy breakfast is', 'here!']);
    layer.text = 'small umbrella opens';
    layer.rect = { ...layer.rect, width: .19 };
    const ordinary = layoutStoryPageText(context, page)[1];
    expect(ordinary.fontSize).toBe(42);
    expect(ordinary.lines.map(line => line.text)).toEqual(['small', 'umbrella', 'opens']);
  });

  it('reduces the font for a truly long word in an explicit box and reports overflow without splitting it at minimum size', () => {
    const { en } = makeComposition();
    const page = en[1];
    const layer = page.textLayers[1];
    layer.text = 'Supercalifragilisticexpialidocious';
    layer.fontSize = 42;
    layer.maxWidthPercent = 90;
    layer.readabilityMode = 'none';
    layer.effects = undefined;
    layer.rect = { x: .05, y: .1, width: .18, height: .3 };
    const { context } = measuringContext();
    const fitted = layoutStoryPageText(context, page)[1];
    expect(fitted.fontSize).toBeLessThan(42);
    expect(fitted.fontSize).toBeGreaterThan(1);
    expect(fitted.lines.map(line => line.text)).toEqual([layer.text]);
    expect(fitted.regionOverflow).toBeUndefined();
    layer.rect = { ...layer.rect, width: .01 };
    const overflow = layoutStoryPageText(context, page)[1];
    expect(overflow.fontSize).toBe(1);
    expect(overflow.lines.map(line => line.text)).toEqual([layer.text]);
    expect(overflow.regionOverflow).toBe(true);
  });

  it('grows and shrinks automatic boxes from their top edge at normal size with consistent viewport geometry', () => {
    const { en, secondText } = makeComposition(true);
    const page = en[1];
    const layer = page.textLayers[1];
    expect(layer.autoHeight).toBe(true);
    layer.rect = { x: .52, y: .16, width: .4, height: .02 };
    layer.fontSize = 40;
    layer.lineHeightFactor = 1.5;
    layer.maxWidthPercent = 90;
    layer.readabilityMode = 'none';
    layer.effects = undefined;
    layer.text = 'One line';
    const original = { ...layer.rect };
    const { context } = measuringContext();
    const short = layoutStoryPageText(context, page)[1];
    const shortRect = getStoryTextRegionRects(context, page)[secondText];
    expect(short.fontSize).toBe(40);
    expect(short.regionOverflow).toBeUndefined();
    expect(shortRect).toMatchObject({ x: original.x, y: original.y, width: original.width });
    expect(shortRect.height).toBeGreaterThan(original.height);
    expect(short.region!.height).toBeCloseTo(shortRect.height * page.height);
    layer.text = 'One line\nTwo lines\n\nFourth line';
    const long = layoutStoryPageText(context, page)[1];
    expect(long.lines.map(line => line.text)).toEqual(['One line', 'Two lines', '', 'Fourth line']);
    expect(long.fontSize).toBe(40);
    expect(long.region!.height - short.region!.height).toBeCloseTo(3 * long.lineHeight);
    expect(long.lines[0].y).toBeCloseTo(short.lines[0].y);
    expect(long.bounds.y).toBeCloseTo(short.bounds.y);
    expect(getStoryTextRegionRects(context, page)[secondText].height * page.height).toBeCloseTo(long.region!.height);
    const half = layoutStoryPageText(context, page, { x: 10, y: 15, width: 500, height: 400 })[1];
    expect(half.region!.height).toBeCloseTo(long.region!.height / 2);
    expect(half.lines.map(line => line.text)).toEqual(long.lines.map(line => line.text));
    expect(half.lines[0].y).toBeCloseTo(15 + long.lines[0].y / 2);
    layer.text = 'One line';
    expect(getStoryTextRegionRects(context, page)[secondText]).toEqual(shortRect);
    expect(layer.rect).toEqual(original);
  });

  it('remeasures auto height for width and gives empty boxes a visible editing extent', () => {
    const { en, secondText } = makeComposition(true);
    const page = en[1];
    const layer = page.textLayers[1];
    layer.rect = { x: .1, y: .1, width: .5, height: .5 };
    layer.fontSize = 32;
    layer.maxWidthPercent = 90;
    layer.readabilityMode = 'none';
    layer.effects = undefined;
    layer.text = 'Trees bend as the wind moves past the river and the moon shines';
    const { context } = measuringContext();
    const wide = layoutStoryPageText(context, page)[1];
    layer.rect = { ...layer.rect, width: .2 };
    const narrow = layoutStoryPageText(context, page)[1];
    expect(narrow.fontSize).toBe(32);
    expect(narrow.lines.length).toBeGreaterThan(wide.lines.length);
    expect(narrow.region!.height).toBeGreaterThan(wide.region!.height);
    expect(narrow.lines.map(line => line.text).join(' ')).toBe(layer.text);
    layer.text = '';
    const empty = getStoryTextRegionRects(context, page)[secondText];
    expect(empty.height).toBeGreaterThanOrEqual(.01);
    expect(empty.height).toBeLessThan(.5);
    expect(layoutStoryPageText(context, page).some(item => item.id === secondText)).toBe(false);
  });

  it.each([
    { autoHeight: true, alignment: 'left', x: 0, y: 0 },
    { autoHeight: false, alignment: 'right', x: .78, y: .83 },
  ] as const)('keeps type and box geometry at the $alignment page edge when readability effects change', ({ autoHeight, alignment, x, y }) => {
    const { en } = makeComposition();
    const page = en[1];
    const layer = page.textLayers[1];
    Object.assign(layer, { autoHeight, alignment, rect: { x, y, width: .22, height: .17 }, fontSize: 42, lineHeightFactor: 1.25,
      text: 'Moonlight\nRiverbank', maxWidthPercent: 96, readabilityMode: 'none', effects: undefined });
    const { context } = measuringContext();
    const plain = layoutStoryPageText(context, page)[1];
    const editingRect = getStoryTextRegionRects(context, page)[layer.id];
    expect(plain.fontSize).toBe(42);
    expect(plain.lines[0].x).toBeCloseTo(alignment === 'left' ? 4.4 : page.width - 4.4);
    expect(plain.lines.map(line => line.text)).toEqual(['Moonlight', 'Riverbank']);
    expect(plain.regionOverflow).toBeUndefined();
    for (const mode of ['outline', 'halo', 'wash', 'panel'] as const) {
      layer.effects = { ...effectsFromMode(mode, 90), feather: 100 };
      const enhanced = layoutStoryPageText(context, page)[1];
      expect(enhanced).toMatchObject({ fontSize: plain.fontSize, maxWidth: plain.maxWidth, lines: plain.lines,
        bounds: plain.bounds, region: plain.region });
      expect(enhanced.regionOverflow).toBeUndefined();
      expect(getStoryTextRegionRects(context, page)[layer.id]).toEqual(editingRect);
      if (mode !== 'outline') expect(enhanced.clip).toBeUndefined();
      if (mode === 'wash') {
        const wash = enhanced.backdrop!;
        if (alignment === 'left') expect(wash.x).toBeLessThan(0);
        else expect(wash.x + wash.width).toBeGreaterThan(page.width);
      }
    }
  });

  it('reserves real bottom-baseline font extents at tight line spacing without changing fixed regions', () => {
    const { en, secondText } = makeComposition(true);
    const layer = en[1].textLayers[1];
    const page = { ...en[1], textLayers: [layer] };
    Object.assign(layer, { rect: { x: .1, y: .15, width: .8, height: .13 }, fontSize: 42,
      text: 'First\nSecond', lineHeightFactor: 1, readabilityMode: 'none', effects: undefined });
    const mock = {
      font: '', textBaseline: 'alphabetic', save: vi.fn(), restore: vi.fn(),
      measureText(text: string) {
        const size = Number(this.font.match(/([\d.]+)px/)?.[1] ?? 20);
        const bottom = this.textBaseline === 'bottom';
        return { width: text.length * size / 2, fontBoundingBoxAscent: size * (bottom ? 60 / 42 : 1),
          fontBoundingBoxDescent: 0, actualBoundingBoxAscent: size, actualBoundingBoxDescent: size * 5 / 42 };
      },
    };
    const context = mock as unknown as CanvasRenderingContext2D;
    const [auto] = layoutStoryPageText(context, page);
    const inset = 42 * .08;
    expect(auto.fontSize).toBe(42);
    expect(auto.lines[1].y - auto.lines[0].y).toBe(42);
    expect(auto.lines[0].y - 60).toBeCloseTo(auto.region!.y + inset);
    expect(auto.lines[1].y + 5).toBeCloseTo(auto.region!.y + auto.region!.height - inset);
    expect(auto.bounds).toMatchObject({ height: 107 });
    expect(auto.region!.height).toBeCloseTo(107 + inset * 2);
    expect(getStoryTextRegionRects(context, page)[secondText].height * page.height).toBeCloseTo(auto.region!.height);
    layer.rect = { ...layer.rect!, y: .87 };
    const [fitted] = layoutStoryPageText(context, page);
    expect(fitted.fontSize).toBeLessThan(42);
    expect(fitted.regionOverflow).toBeUndefined();
    expect(fitted.region!.y + fitted.region!.height).toBeLessThanOrEqual(page.height + .000001);
    layer.autoHeight = false;
    const [fixed] = layoutStoryPageText(context, page);
    expect(fixed.fontSize).toBe(42);
    expect(fixed.region!.height).toBeCloseTo(.13 * page.height);
    expect(fixed.lines[1].y).toBeCloseTo(page.height - inset);
    expect(fixed.bounds.height).toBe(84);
  });

  it('only reduces auto-size for actual width or page-bottom pressure and marks impossible overflow at the top anchor', () => {
    const { en, secondText } = makeComposition(true);
    const page = en[1];
    const layer = page.textLayers[1];
    const { context } = measuringContext();
    layer.rect = { x: .1, y: .1, width: .18, height: .02 };
    layer.fontSize = 42;
    layer.maxWidthPercent = 90;
    layer.readabilityMode = 'none';
    layer.effects = undefined;
    layer.text = 'Supercalifragilisticexpialidocious';
    const fitted = layoutStoryPageText(context, page)[1];
    expect(fitted.fontSize).toBeLessThan(42);
    expect(fitted.lines.map(line => line.text)).toEqual([layer.text]);
    expect(fitted.regionOverflow).toBeUndefined();
    layer.rect = { x: .1, y: .94, width: .8, height: .02 };
    layer.text = 'First\nSecond\nThird';
    const bottomFit = layoutStoryPageText(context, page)[1];
    expect(bottomFit.fontSize).toBeLessThan(42);
    expect(bottomFit.fontSize).toBeGreaterThan(1);
    expect(bottomFit.regionOverflow).toBeUndefined();
    expect(bottomFit.lines.map(line => line.text)).toEqual(['First', 'Second', 'Third']);
    expect(bottomFit.region!.y + bottomFit.region!.height).toBeLessThanOrEqual(page.height + .000001);
    layer.rect = { ...layer.rect, y: .99, height: .01 };
    layer.text = Array.from({ length: 20 }, (_, i) => `Line ${i}`).join('\n');
    const overflow = layoutStoryPageText(context, page)[1];
    expect(overflow.fontSize).toBe(1);
    expect(overflow.regionOverflow).toBe(true);
    expect(overflow.lines.map(line => line.text)).toEqual(layer.text.split('\n'));
    expect(overflow.bounds.y).toBeGreaterThanOrEqual(overflow.region!.y - .000001);
    expect(overflow.region!.y + overflow.region!.height).toBeCloseTo(page.height);
    expect(getStoryTextRegionRects(context, page)[secondText].height).toBeCloseTo(.01);
    expect(() => drawStoryPageText(context, page, undefined, true)).toThrow('PUBLICATION_TEXT_REGION_TOO_SMALL');
  });

  it('keeps older fixed rects exactly, measures empty auto layers and hides every language without removing any text content', () => {
    const fixed = makeComposition();
    const { state, secondText } = makeComposition(true);
    const { context, mock } = measuringContext();
    expect(fixed.en[1].textLayers[1].autoHeight).toBeUndefined();
    expect(getStoryTextRegionRects(context, fixed.en[1])[secondText]).toEqual(fixed.en[1].textLayers[1].rect);
    const blanked = { ...state, ...applyPageRegionEdits(state, 'body', 'en-US', [{ id: secondText, kind: 'text', action: 'update', text: '' }]) };
    const before = structuredClone(blanked);
    const visible = buildStoryPages(resolveProjectLanguageState(blanked, 'en-US'), blanked.visible_images.map(url), url);
    expect(visible[1].textLayers.find(layer => layer.id === secondText)).toMatchObject({ text: '', autoHeight: true });
    expect(getStoryTextRegionRects(context, visible[1])[secondText].height).toBeGreaterThanOrEqual(.01);
    expect(layoutStoryPageText(context, visible[1]).some(item => item.id === secondText)).toBe(false);
    const hidden = {...blanked, page_settings: { ...blanked.page_settings, '0': { hide_text: true }, '1': { hide_text: true } } };
    for (const language of ['en-US', 'zh-CN']) {
      const shown = buildStoryPages(resolveProjectLanguageState(blanked, language), blanked.visible_images.map(url), url);
      const pages = buildStoryPages(resolveProjectLanguageState(hidden, language), hidden.visible_images.map(url), url);
      expect(pages[0].textLayers).toEqual([]);
      expect(pages[0].hiddenTextLayers).toEqual(shown[0].textLayers);
      expect(pages[1].textLayers).toEqual([]);
      expect(pages[1].hiddenTextLayers).toEqual(shown[1].textLayers);
      expect(getStoryTextRegionRects(context, pages[1])).toEqual(getStoryTextRegionRects(context, shown[1]));
      expect(pages[1].imageLayers).toEqual(shown[1].imageLayers);
      expect(layoutStoryPageText(context, pages[1])).toEqual([]);
      mock.fillText.mockClear();
      drawStoryPageText(context, pages[1], undefined, true);
      expect(mock.fillText).not.toHaveBeenCalled();
    }
    expect(blanked).toEqual(before);
    expect(hidden.languages).toEqual(blanked.languages);
  });

  it('clips each explicit box, but fails export if it cannot contain all text at the minimum readable size', () => {
    const { en } = makeComposition();
    const page = en[1];
    const { mock, context } = measuringContext();
    drawStoryPageText(context, page);
    expect(mock.clip).toHaveBeenCalledTimes(2);
    expect(mock.rect.mock.calls[1]).toEqual([550, 560, 400, 200]);
    page.textLayers[1].rect = { x: .8, y: .8, width: .01, height: .01 };
    page.textLayers[1].text = 'Many long lines of text must stay available.\n'.repeat(80);
    expect(layoutStoryPageText(context, page)[1].regionOverflow).toBe(true);
    expect(() => drawStoryPageText(context, page, undefined, true)).toThrow('PUBLICATION_TEXT_REGION_TOO_SMALL');
  });

  it('uses independent fit, crop offsets and clipping to build a single full-page raster', async () => {
    const { en } = makeComposition();
    const page = en[1];
    const [left, right] = page.imageLayers!;
    left.adjustments.brightness = 0;
    const viewport = { x: 0, y: 0, width: page.width, height: page.height };
    const firstRect = getStoryImageDrawRect(left, viewport, 800, 400);
    const secondRect = getStoryImageDrawRect(right, viewport, 800, 400);
    expect(firstRect.width).toBeLessThan(800);
    expect(secondRect.width).toBeGreaterThan(right.rect!.width * page.width);
    const outer = { fillStyle: '', fillRect: vi.fn(), save: vi.fn(), restore: vi.fn(), beginPath: vi.fn(), rect: vi.fn(), clip: vi.fn(), drawImage: vi.fn() };
    const intermediate = { drawImage: vi.fn() };
    let created = 0;
    const loaded: string[] = [];
    vi.stubGlobal('document', { createElement: () => ({ width: 0, height: 0, getContext: () => created++ === 0 ? outer : intermediate }) });
    vi.stubGlobal('Image', class {
      crossOrigin = ''; naturalWidth = 800; naturalHeight = 400;
      onload: (() => void) | null = null; onerror: (() => void) | null = null;
      set src(value: string) { loaded.push(value); queueMicrotask(() => this.onload?.()); }
    });
    const canvas = await renderStoryPageArtworkToCanvas(page);
    expect([canvas.width, canvas.height]).toEqual([1000, 800]);
    expect(loaded).toEqual([url('first.png'), url('second image.png')]);
    expect(outer.clip).toHaveBeenCalledTimes(2);
    expect(outer.drawImage.mock.calls.map(call => call.slice(1))).toEqual([
      [firstRect.x, firstRect.y, firstRect.width, firstRect.height],
      [secondRect.x, secondRect.y, secondRect.width, secondRect.height],
    ]);
  });
});
