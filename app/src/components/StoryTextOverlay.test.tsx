import { afterEach, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { StoryTextOverlay } from './StoryTextOverlay';
import { effectsFromLegacyMode, effectsFromMode } from '../text-design/effects';
import { layoutStoryPageText, type StoryPage, type StoryTextLayer } from '../utils/storyPageRenderer';

vi.mock('../i18n', () => ({ default: { t: (key: string) => key } }));
afterEach(() => vi.unstubAllGlobals());

it.each([['legacy', effectsFromLegacyMode('wash', 55), 16], ['soft', effectsFromMode('wash', 55), 2]] as const)(
  'gives each frozen %s wash pass an explicit SVG blur for the desktop WebView', (_, effects, passCount) => {
  const context = { save: vi.fn(), restore: vi.fn(), measureText: (text: string) => ({ width: text.length * 10 }) } as unknown as CanvasRenderingContext2D;
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => context }) });
  const layer: StoryTextLayer = { id: 'main', text: 'A longer first line\nShort', fontFamily: 'sans',
    fontWeight: 400, fontSize: 20, color: '#000000', readabilityMode: 'wash', readabilityStrength: 55,
    maxWidthPercent: 90, offsetX: 0, offsetY: -20, effects };
  const wash = layoutStoryPageText(context, { width: 500, height: 400, textLayers: [layer] } as StoryPage)[0].backdrop!;
  const markup = renderToStaticMarkup(<StoryTextOverlay layer={layer} pageWidth={500} pageHeight={400} scale={0.5} />);
  const filters = [...markup.matchAll(/<filter\b[^>]*>(.*?)<\/filter>/g)];
  expect(wash.pigment).toHaveLength(passCount);
  expect(filters).toHaveLength(wash.pigment!.length);
  wash.pigment!.forEach((pass, i) => {
    expect(filters[i][0]).toContain('filterUnits="userSpaceOnUse"');
    expect(filters[i][0]).toContain('color-interpolation-filters="sRGB"');
    expect(filters[i][1]).toContain(`stdDeviation="${pass.blur}"`);
    const bleed = Math.max(pass.blur * 4, pass.strokeWidth || 0);
    expect(filters[i][0]).toContain(`width="${wash.width + bleed * 2}"`);
  });
  expect(markup.match(/filter="url\(#[^)]+-wash-\d+\)"/g)).toHaveLength(wash.pigment!.length);
  expect(markup.match(/<g clip-path="url\(#[^)]+\)"/g) ?? []).toHaveLength(wash.pigment!.filter(pass => pass.clip).length);
  expect(markup.match(new RegExp('fill="' + wash.color.replace(/[()]/g, '\\$&') + '"', 'g')) ?? [])
    .toHaveLength(wash.pigment!.filter(pass => !pass.strokeWidth).length);
  expect(markup).not.toContain('filter:blur');
  expect(markup).toContain('A longer first line');
});

it.each([['left', 'start', 220], ['center', 'middle', 270], ['right', 'end', 320]] as const)(
  'positions %s SVG text and halo on the same physical paragraph bounds', (alignment, anchor, x) => {
    const context = { save: vi.fn(), restore: vi.fn(), measureText: (text: string) => ({ width: text.length * 10 }) } as unknown as CanvasRenderingContext2D;
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => context }) });
    const layer: StoryTextLayer = {
      id: 'author', text: 'abcdefghij\nk', alignment, fontFamily: 'sans', fontWeight: 400, fontSize: 20,
      color: '#ffffff', readabilityMode: 'halo', readabilityStrength: 55, maxWidthPercent: 90, offsetX: 20, offsetY: 0,
    };
    const markup = renderToStaticMarkup(<StoryTextOverlay layer={layer} pageWidth={500} pageHeight={400} scale={0.5} />);
    expect(markup).toContain('viewBox="220 300 100 60"');
    expect(markup).toContain('left:110px;top:150px;width:50px;height:30px');
    expect(markup).toContain('text-anchor="' + anchor + '"');
    expect(markup.match(new RegExp('<text x="' + x + '"', 'g'))).toHaveLength(4);
    // WebKit does not inherit dominant-baseline from the group onto these
    // text nodes. Both actual text and halo must opt in directly.
    const textTags = markup.match(/<text\b[^>]*>/g) ?? [];
    expect(textTags).toHaveLength(4);
    expect(textTags.every(tag => tag.includes('dominant-baseline="text-after-edge"'))).toBe(true);
  });

it('lets the wash feather outside a fitted text box without moving its text', () => {
  const context = { save: vi.fn(), restore: vi.fn(), measureText: (text: string) => ({ width: text.length * 10 }) } as unknown as CanvasRenderingContext2D;
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => context }) });
  const layer: StoryTextLayer = { id: 'main', text: 'River\nbank', fontFamily: 'sans', fontWeight: 400, fontSize: 20,
    alignment: 'left', color: '#000000', readabilityMode: 'none', readabilityStrength: 55,
    maxWidthPercent: 96, offsetX: 0, offsetY: 0, autoHeight: true, rect: { x: 0, y: .1, width: .2, height: .2 } };
  const render = (layer: StoryTextLayer) => renderToStaticMarkup(<StoryTextOverlay layer={layer} pageWidth={500} pageHeight={400} />);
  const plain = render(layer);
  const painted = render({ ...layer, effects: effectsFromMode('wash', 55) });
  expect(plain).toContain('overflow:hidden');
  expect(painted).toContain('overflow:visible');
  expect(painted.match(/viewBox="[^"]+"/)?.[0]).toBe(plain.match(/viewBox="[^"]+"/)?.[0]);
  expect(painted.match(/<text x="[^"]+" y="[^"]+"/g)).toEqual(plain.match(/<text x="[^"]+" y="[^"]+"/g));
  expect(render({ ...layer, text: 'River\nbank\nagain\nnearby', effects: effectsFromMode('wash', 55), rect: { x: 0, y: .99, width: .2, height: .01 } }))
    .toContain('overflow:hidden');
});
