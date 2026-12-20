import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getProAdjustments, type StoryPage, type StoryTextLayer } from '../utils/storyPageRenderer';
import { chooseNaturalBackdropTint, sampleNaturalBackdropTint } from './backdropTint';

const render = vi.hoisted(() => vi.fn());
vi.mock('../i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('../utils/storyPageRenderer', async importOriginal => ({
  ...await importOriginal<typeof import('../utils/storyPageRenderer')>(),
  renderStoryPageArtworkToCanvas: render,
}));

type Rgba = [number, number, number, number];
const warm: Rgba = [120, 82, 52, 255];
const cloud: Rgba = [178, 204, 236, 255];
const green: Rgba = [70, 120, 80, 255];
const clear: Rgba = [0, 0, 0, 0];
const opaqueBlack: Rgba = [0, 0, 0, 255];
const opaqueWhite: Rgba = [255, 255, 255, 255];

function pixels(...groups: Array<[Rgba, number]>) {
  return new Uint8ClampedArray(groups.flatMap(([color, count]) => Array.from({ length: count }, () => color).flat()));
}

function luminance(hex: string) {
  const channels = [1, 3, 5].map(index => Number.parseInt(hex.slice(index, index + 2), 16) / 255)
    .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

describe('natural backdrop palette', () => {
  it('keeps cool highlights behind dark captions and warm shadow colors behind light captions', () => {
    expect(chooseNaturalBackdropTint(pixels([cloud, 40]), '#161616')).toBe('#cddef3');
    expect(chooseNaturalBackdropTint(pixels([warm, 40]), '#fff')).toBe('#4c3421');
  });

  it('selects contrasting brightness bands in mixed artwork and ignores the extreme tails', () => {
    const mixed = pixels([opaqueBlack, 9], [warm, 28], [[135, 135, 135, 255], 31], [cloud, 26], [opaqueWhite, 6]);
    expect(chooseNaturalBackdropTint(mixed, '#f9f6ee')).toBe('#4c3421');
    expect(chooseNaturalBackdropTint(mixed, '#181818')).toBe('#cddef3');
  });

  it('filters transparent, fringe and malformed samples rather than inventing a tint', () => {
    const contaminated = pixels([clear, 50], [[255, 0, 0, 223], 50], [warm, 5]);
    expect(chooseNaturalBackdropTint(contaminated, '#ffffff')).toBe('#4c3421');
    expect(chooseNaturalBackdropTint(pixels([clear, 20], [[255, 0, 0, 128], 20]), '#ffffff')).toBeUndefined();
    expect(chooseNaturalBackdropTint(new Uint8ClampedArray(), '#ffffff')).toBeUndefined();
    expect(chooseNaturalBackdropTint(new Uint8ClampedArray([255, 0, 0]), '#ffffff')).toBeUndefined();
    expect(chooseNaturalBackdropTint(pixels([warm, 1]), '#wrong')).toBeUndefined();
  });

  it.each([
    [opaqueWhite, '#ffffff'], [opaqueBlack, '#000000'], [opaqueWhite, '#777777'],
    [opaqueWhite, '#ff0000'], [opaqueBlack, '#0000ff'],
  ] as const)('maintains at least 4.5:1 contrast for difficult text colors', (art, text) => {
    const tint = chooseNaturalBackdropTint(pixels([[...art], 15]), text)!;
    expect(tint).toMatch(/^#[0-9a-f]{6}$/);
    const first = luminance(tint), second = luminance(text);
    expect((Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)).toBeGreaterThanOrEqual(4.5);
  });

  it('chooses a deterministic contrasting palette from a repeated pattern larger than the sample cap', () => {
    const pattern = new Uint8ClampedArray(12_000 * 4);
    for (let index = 0; index < 12_000; index++) pattern.set(index % 2 ? warm : cloud, index * 4);
    expect(chooseNaturalBackdropTint(pattern, '#ffffff')).toBe('#4c3421');
    expect(chooseNaturalBackdropTint(pattern, '#161616')).toBe('#cddef3');
    expect(chooseNaturalBackdropTint(pattern, '#ffffff')).toBe(chooseNaturalBackdropTint(pattern, '#ffffff'));
  });
});

function storyPage(layer: Partial<StoryTextLayer> = {}): StoryPage {
  return {
    index: 1, role: 'body', width: 200, height: 200,
    image: { source: 'http://localhost/art.png', scale: 1.2, offsetX: 4, offsetY: 2,
      backgroundColor: 'transparent', adjustments: getProAdjustments({ temperature: 10 }) },
    textLayers: [{ id: 'main', text: 'abcdefgh\nk', fontFamily: 'serif', fontWeight: 400, fontSize: 20,
      color: '#ffffff', alignment: 'center', readabilityMode: 'none', readabilityStrength: 55,
      maxWidthPercent: 90, offsetX: 0, offsetY: 0, ...layer }],
  };
}

function artwork(sample: (x: number, y: number) => Rgba) {
  const getImageData = vi.fn((left: number, top: number, width: number, height: number) => {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) data.set(sample(x + left, y + top), (y * width + x) * 4);
    }
    return { data };
  });
  const ctx = {
    font: '', save: vi.fn(), restore: vi.fn(), getImageData,
    measureText(text: string) { return { width: text.length * Number(this.font.match(/([\d.]+)px/)?.[1]) }; },
  };
  const canvas = { width: 100, height: 100, getContext: vi.fn(() => ctx) };
  return { canvas, getImageData };
}

beforeEach(() => { render.mockReset(); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('sampling the selected text layer on adjusted artwork', () => {
  it.each([['left', warm], ['center', green], ['right', cloud]] as const)(
    'samples the end of a ragged caption at the %s anchor using actual renderer layout', async (alignment, expected) => {
      const page = storyPage({ alignment });
      const original = structuredClone(page);
      // The opaque lower band lies beyond the longest line's padding, so only the short
      // second line's location should contribute. Each aligned end has a distinct color.
      const image = artwork((x, y) => y < 72 ? clear : x < 34 ? warm : x > 65 ? cloud : green);
      render.mockResolvedValueOnce(image.canvas);
      const tint = await sampleNaturalBackdropTint(page, 'main');

      expect(tint).toBe(chooseNaturalBackdropTint(pixels([[...expected], 1]), '#ffffff'));
      expect(render).toHaveBeenCalledExactlyOnceWith(page, 512, undefined);
      expect(image.getImageData).toHaveBeenCalledExactlyOnceWith(3, 48, 94, 39);
      expect(image.canvas.width).toBe(0);
      expect(image.canvas.height).toBe(0);
      expect(page).toEqual(original);
    },
  );

  it('clips partially off-page captions and falls back without fetching pixels when entirely outside', async () => {
    const image = artwork(() => warm);
    render.mockResolvedValueOnce(image.canvas);
    const page = storyPage({ offsetX: -110 });
    expect(await sampleNaturalBackdropTint(page, 'main')).toBe('#4c3421');
    const [left, top, width, height] = image.getImageData.mock.calls[0];
    expect(left).toBe(0);
    expect(top).toBeGreaterThanOrEqual(0);
    expect(left + width).toBeLessThanOrEqual(100);
    expect(top + height).toBeLessThanOrEqual(100);

    const outside = artwork(() => warm);
    render.mockResolvedValueOnce(outside.canvas);
    expect(await sampleNaturalBackdropTint(storyPage({ offsetY: 400 }), 'main')).toBeUndefined();
    expect(outside.getImageData).not.toHaveBeenCalled();
  });

  it('uses the requested author color when a cover also has a main caption', async () => {
    const page = storyPage();
    page.role = 'cover';
    page.textLayers.push({ ...page.textLayers[0], id: 'author', text: 'By Ana', color: '#161616' });
    render.mockResolvedValueOnce(artwork(() => cloud).canvas);
    expect(await sampleNaturalBackdropTint(page, 'author')).toBe('#cddef3');
  });

  it('returns no tint for placeholders, empty text, missing layers or failed artwork reads', async () => {
    const blank = storyPage();
    blank.image.source = 'blank://placeholder';
    expect(await sampleNaturalBackdropTint(blank, 'main')).toBeUndefined();
    expect(await sampleNaturalBackdropTint(storyPage({ text: '\n ' }), 'main')).toBeUndefined();
    expect(await sampleNaturalBackdropTint(storyPage(), 'author')).toBeUndefined();
    expect(render).not.toHaveBeenCalled();

    render.mockRejectedValueOnce(new Error('image read failed'));
    expect(await sampleNaturalBackdropTint(storyPage(), 'main')).toBeUndefined();
    const tainted = artwork(() => warm);
    tainted.getImageData.mockImplementationOnce(() => { throw new Error('tainted canvas'); });
    render.mockResolvedValueOnce(tainted.canvas);
    expect(await sampleNaturalBackdropTint(storyPage(), 'main')).toBeUndefined();
    expect(tainted.canvas.width).toBe(0);
  });

  it('waits for the page text font before measuring and rendering', async () => {
    const load = vi.fn().mockResolvedValue([]);
    let fontsReady!: () => void;
    const ready = new Promise<void>(resolve => { fontsReady = resolve; });
    vi.stubGlobal('document', { fonts: { load, ready } });
    const page = storyPage();
    render.mockResolvedValueOnce(artwork(() => warm).canvas);
    const result = sampleNaturalBackdropTint(page, 'main');
    expect(load).toHaveBeenCalledExactlyOnceWith('400 20px "Noto Serif SC", "Songti SC", Georgia, serif', page.textLayers[0].text);
    expect(render).not.toHaveBeenCalled();
    fontsReady();
    expect(await result).toBe('#4c3421');
  });

  it('rejects cancellation before or during font loading and releases a canvas returned after cancellation', async () => {
    const stopped = new AbortController();
    const reason = new Error('superseded');
    stopped.abort(reason);
    await expect(sampleNaturalBackdropTint(storyPage(), 'main', stopped.signal)).rejects.toBe(reason);
    expect(render).not.toHaveBeenCalled();

    const loading = new AbortController();
    vi.stubGlobal('document', { fonts: { load: () => new Promise(() => {}), ready: Promise.resolve() } });
    const pending = sampleNaturalBackdropTint(storyPage(), 'main', loading.signal);
    loading.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(render).not.toHaveBeenCalled();
    vi.unstubAllGlobals();

    const drawing = new AbortController();
    const image = artwork(() => warm);
    render.mockImplementationOnce(async () => { drawing.abort(reason); return image.canvas; });
    await expect(sampleNaturalBackdropTint(storyPage(), 'main', drawing.signal)).rejects.toBe(reason);
    expect(image.getImageData).not.toHaveBeenCalled();
    expect(image.canvas.width).toBe(0);
  });
});
