import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyPageRegionEdits, adoptPageRegionArtwork, getPageComposition, setPageLayout } from '../project/pageComposition';
import { resolveProjectLanguageState } from '../project/languages';
import type { ProjectState } from '../project/model';
import { buildStoryPages, drawStoryPageText, getStoryImageDrawRect, layoutStoryPageText, renderStoryPageArtworkToCanvas } from './storyPageRenderer';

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

function makeComposition() {
  let state = { ...base, ...setPageLayout(base, 'body', 'columns') };
  const composition = getPageComposition(state, 'body')!;
  const secondImage = composition.image_regions[1].id;
  const secondText = composition.text_regions[1].id;
  state = { ...state, ...adoptPageRegionArtwork(state, 'body', secondImage, 'second image.png') };
  state = { ...state, ...applyPageRegionEdits(state, 'body', 'zh-CN', [{ id: secondText, kind: 'text', action: 'update', text: '小鸟' }]) };
  state = { ...state, ...applyPageRegionEdits(state, 'body', 'en-US', [{ id: secondText, kind: 'text', action: 'update',
    text: 'A bird in the trees.', style: { font_size: 42, text_color: '#112233', text_align: 'right' },
    language_rect: { x: .55, y: .7, width: .4, height: .25 } }]) };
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
