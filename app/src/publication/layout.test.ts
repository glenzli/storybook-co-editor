import { describe, expect, it, vi } from 'vitest';

vi.mock('../i18n', () => ({ default: { t: (key: string) => key } }));

import {
  buildStoryPages,
  drawStoryPageText,
  getStoryTextReadabilityPaint,
  layoutStoryPageText,
  type StoryPage,
} from '../utils/storyPageRenderer';
import type { ProjectState, TextAlignment } from '../project/model';
import { normalizeStoryTextLineHeight, normalizeTextAlignment } from '../story/textLayout';
import { buildPublishedTextLayers } from './export';
import { buildExportPages } from '../utils/exportPages';
import { createAdaptiveWashPath, createSoftWashPath, effectsFromLegacyMode, effectsFromMode } from '../text-design/effects';

describe('publication text layout', () => {
  function layoutCaption(text: string, width: number, maxWidthPercent = 100, alignment?: TextAlignment) {
    const context = {
      font: '',
      save: vi.fn(),
      restore: vi.fn(),
      measureText: (text: string) => ({ width: text.length * 10 }),
    } as unknown as CanvasRenderingContext2D;
    const page: StoryPage = {
      index: 0,
      role: 'cover',
      width,
      height: 100,
      image: {
        source: 'blank://fixture',
        scale: 1,
        offsetX: 0,
        offsetY: 0,
        backgroundColor: '#ffffff',
        adjustments: {
          brightness: 0,
          exposure: 0,
          highlights: 0,
          shadows: 0,
          contrast: 0,
          saturate: 0,
          temperature: 0,
          tint: 0,
          selective_colors: [],
          remove_white_bg: 0,
        },
      },
      textLayers: [{
        id: 'main',
        text,
        fontFamily: 'serif',
        fontWeight: 300,
        fontSize: 20,
        color: '#ffffff',
        alignment,
        readabilityMode: 'panel',
        readabilityStrength: 55,
        maxWidthPercent,
        offsetX: 5,
        offsetY: 0,
      }],
    };

    const [layout] = layoutStoryPageText(context, page);
    return { context, layout, page };
  }

  it('freezes wrapped lines in final canvas coordinates', () => {
    const { context, layout } = layoutCaption('abcdefghijk', 200, 52);

    expect(layout.sourceText).toBe('abcdefghijk');
    expect(layout.lines).toEqual([
      { text: 'abcdefghij', x: 105, y: 30, width: 100 },
      { text: 'k', x: 105, y: 60, width: 10 },
    ]);
    expect(layout.fontSize).toBe(20);
    expect(layout.fontWeight).toBe(300);
    expect(context.font).toContain('300 20px');
    expect(layout.lineHeight).toBe(30);
    expect(layout.maxWidth).toBe(104);
    expect(layout.stroke).toBeNull();
    expect(layout.shadow).toBeNull();
    expect(layout.backdrop).toEqual({
      kind: 'panel',
      color: 'rgba(0,0,0,0.351)',
      x: 45,
      y: 3.5,
      width: 120,
      height: 68,
      paddingX: 10,
      paddingY: 4,
      radius: 6,
      feather: 0,
      path: null,
    });
  });

  it('uses the configured line-height factor in layout, backdrop geometry and frozen publication lines', () => {
    const { context, page } = layoutCaption('abcdefghij\nk', 200, 90);
    page.textLayers[0].lineHeightFactor = 2;
    const [wide] = layoutStoryPageText(context, page);
    expect(wide.lineHeight).toBe(40);
    expect(wide.lines.map(line => line.y)).toEqual([20, 60]);
    expect(wide.bounds.height).toBe(80);
    expect(wide.backdrop?.height).toBe(88);
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => context }) });
    try {
      const [published] = buildPublishedTextLayers(page);
      expect(published.style.lineHeight).toBe(40);
      expect(published.lines.map(line => line.y)).toEqual([20, 60]);
      expect(published.style.backdropHeight).toBe(88);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(normalizeStoryTextLineHeight(undefined)).toBe(1.5);
    expect(normalizeStoryTextLineHeight(NaN)).toBe(1.5);
    expect(normalizeStoryTextLineHeight(0.5)).toBe(1);
    expect(normalizeStoryTextLineHeight(3)).toBe(2.2);
  });

  it('uses a common left, middle or right anchor without translating the measured paragraph bounds', () => {
    const caption = 'abcdefghij\nk';
    const left = layoutCaption(caption, 200, 52, 'left').layout;
    const center = layoutCaption(caption, 200, 52, 'center').layout;
    const right = layoutCaption(caption, 200, 52, 'right').layout;
    expect(left.bounds).toEqual({ x: 55, y: 0, width: 100, height: 60 });
    expect(center.bounds).toEqual(left.bounds);
    expect(right.bounds).toEqual(left.bounds);
    expect(left.lines.map(line => [line.x, line.width])).toEqual([[55, 100], [55, 10]]);
    expect(center.lines.map(line => [line.x, line.width])).toEqual([[105, 100], [105, 10]]);
    expect(right.lines.map(line => [line.x, line.width])).toEqual([[155, 100], [155, 10]]);
    expect(left.backdrop).toEqual(center.backdrop);
    expect(right.backdrop).toEqual(center.backdrop);
    expect(left.maxWidth).toBe(104);
  });

  it.each([['left', 47.5], ['center', 62.5], ['right', 77.5]] as const)(
    'draws %s alignment using shared geometry at PDF viewport scale and offset', (alignment, anchor) => {
      const { page } = layoutCaption('abcdef\nab', 200, 90, alignment);
      page.textLayers[0].readabilityMode = 'none';
      const canvas = {
        font: '', textAlign: '', textBaseline: '', fillStyle: '',
        save: vi.fn(), restore: vi.fn(), fillText: vi.fn(),
        measureText(text: string) { return { width: text.length * Number(this.font.match(/([0-9.]+)px/)?.[1]) / 2 }; },
      };
      drawStoryPageText(canvas as unknown as CanvasRenderingContext2D, page, { x: 10, y: 20, width: 100, height: 50 });
      expect(canvas.textAlign).toBe(alignment);
      expect(canvas.textBaseline).toBe('bottom');
      expect(canvas.fillText.mock.calls).toEqual([['abcdef', anchor, 35], ['ab', anchor, 50]]);
    });

  it('keeps the aligned wash envelope as wide as the longest measured line', () => {
    const { page, context } = layoutCaption('abcdefghij\nk', 200, 90, 'left');
    page.textLayers[0].readabilityMode = 'wash';
    const effects = effectsFromLegacyMode('wash', 55);
    page.textLayers[0].effects = effects;
    const [left] = layoutStoryPageText(context, page);
    page.textLayers[0].alignment = 'right';
    const [right] = layoutStoryPageText(context, page);
    const backdrop = left.backdrop!;
    expect(backdrop.path).toBe(createAdaptiveWashPath(backdrop.x, backdrop.y, backdrop.width, backdrop.height,
      [100, 100], backdrop.paddingX, effects));
    expect(right.backdrop?.path).toBe(backdrop.path);
  });

  it('keeps a compact continuous soft wash around the measured paragraph for every alignment', () => {
    const { page, context } = layoutCaption('abcdefghij\nk', 200, 90);
    page.textLayers[0].effects = effectsFromMode('wash', 55);
    const [center] = layoutStoryPageText(context, page);
    const backdrop = center.backdrop!;
    expect(backdrop.paddingX).toBeCloseTo(12.4);
    expect(backdrop.paddingY).toBeCloseTo(8);
    expect(backdrop.width).toBeCloseTo(center.bounds.width + backdrop.paddingX * 2);
    expect(backdrop.height).toBeCloseTo(center.bounds.height + backdrop.paddingY * 2);
    expect(backdrop.path).toBe(createSoftWashPath(backdrop.x, backdrop.y, backdrop.width, backdrop.height, backdrop.radius));
    expect(backdrop.pigment).toHaveLength(2);
    for (const alignment of ['left', 'right'] as const) {
      page.textLayers[0].alignment = alignment;
      expect(layoutStoryPageText(context, page)[0].backdrop).toEqual(backdrop);
    }
  });

  it('draws both soft paint passes with scaled coordinates, color, opacity and blur in the PDF Canvas path', () => {
    const { page } = layoutCaption('abcdef\nab', 200, 90, 'right');
    page.textLayers[0].effects = { ...effectsFromMode('wash', 55), color: '#aabbcc' };
    page.textLayers[0].rect = { x: .55, y: .1, width: .45, height: .9 };
    const viewport = { x: 10, y: 20, width: 100, height: 50 };
    const fills: { path: string; filter: string; color: string; opacity: number }[] = [];
    vi.stubGlobal('Path2D', class { constructor(public path: string) {} });
    try {
      const context = {
        font: '', textAlign: '', textBaseline: '', fillStyle: '', filter: '', globalAlpha: 1,
        save: vi.fn(), restore() { this.globalAlpha = 1; }, fillText: vi.fn(), stroke: vi.fn(),
        beginPath: vi.fn(), rect: vi.fn(), clip: vi.fn(),
        measureText(text: string) { return { width: text.length * Number(this.font.match(/([0-9.]+)px/)?.[1]) / 2 }; },
        fill(path: { path: string }) {
          fills.push({ path: path.path, filter: this.filter, color: this.fillStyle, opacity: this.globalAlpha });
        },
      };
      const ctx = context as unknown as CanvasRenderingContext2D;
      const backdrop = layoutStoryPageText(ctx, page, viewport)[0].backdrop!;
      expect(backdrop.paddingX).toBeCloseTo(6.2);
      expect(backdrop.feather).toBeCloseTo(5);
      drawStoryPageText(ctx, page, viewport);
      expect(fills).toEqual(backdrop.pigment!.map(pass => ({
        path: pass.path, filter: `blur(${pass.blur}px)`, color: 'rgba(170,187,204,0.550)', opacity: pass.opacity,
      })));
      expect(context.stroke).not.toHaveBeenCalled();
      expect(context.rect).toHaveBeenCalledExactlyOnceWith(viewport.x, viewport.y, viewport.width, viewport.height);
      expect(context.clip).toHaveBeenCalledTimes(1);
      expect(context.fillText).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('uses two displaced, shadow-only passes for the same PDF layout when Canvas.filter is absent', () => {
    const { page } = layoutCaption('abcdef\nab', 200, 90, 'right');
    page.textLayers[0].effects = { ...effectsFromMode('wash', 55), color: '#aabbcc' };
    const viewport = { x: 10, y: 20, width: 100, height: 50 };
    vi.stubGlobal('Path2D', class { constructor(public path: string) {} });
    try {
      const fills: { path: string; fillStyle: string; shadowColor: string; shadowBlur: number; alpha: number }[] = [];
      const transform = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
      const context = {
        font: '', textAlign: '', textBaseline: '', canvas: { width: 120 }, miterLimit: 10,
        fillStyle: '', shadowColor: '', shadowBlur: 0, globalAlpha: 1, shadowOffsetX: 0,
        getTransform: () => transform, setTransform: vi.fn(),
        save: vi.fn(), restore() { this.globalAlpha = 1; }, fillText: vi.fn(), stroke: vi.fn(), clip: vi.fn(),
        measureText(text: string) { return { width: text.length * Number(this.font.match(/([0-9.]+)px/)?.[1]) / 2 }; },
        fill(path: { path: string }) {
          fills.push({ path: path.path, fillStyle: this.fillStyle, shadowColor: this.shadowColor,
            shadowBlur: this.shadowBlur, alpha: this.globalAlpha });
        },
      };
      const ctx = context as unknown as CanvasRenderingContext2D;
      const backdrop = layoutStoryPageText(ctx, page, viewport)[0].backdrop!;
      drawStoryPageText(ctx, page, viewport);
      expect(context).not.toHaveProperty('filter');
      expect(fills).toEqual(backdrop.pigment!.map(pass => ({
        path: pass.path, fillStyle: '#000000', shadowColor: 'rgba(170,187,204,0.550)',
        shadowBlur: pass.blur * 2, alpha: pass.opacity,
      })));
      expect(context.setTransform).toHaveBeenCalledTimes(2);
      expect(context.fillText).toHaveBeenCalledTimes(2);
      expect(context.stroke).not.toHaveBeenCalled();
      expect(context.clip).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps "for" intact when a line has room for only its first letter', () => {
    const caption = 'Mom gives me a wink and holds it up when my tummy grumbles like a hungry bear waiting for breakfast.';
    const { layout } = layoutCaption(caption, 1000, 87);
    const lines = layout.lines.map(line => line.text);

    expect(lines).toEqual([
      'Mom gives me a wink and holds it up when my tummy grumbles like a hungry bear waiting',
      'for breakfast.',
    ]);
    expect(lines.join(' ')).toBe(caption);
  });

  it.each([
    { caption: 'and—munch, munch!—yummy breakfast is here!', width: 110, lines: ['and—munch,', 'munch!—', 'yummy', 'breakfast', 'is here!'] },
    { caption: 'longer—word', width: 60, lines: ['longer', '—word'] },
    { caption: 'longer–word', width: 60, lines: ['longer', '–word'] },
    { caption: '甲——乙', width: 20, lines: ['甲', '——', '乙'] },
    { caption: 'a—–b', width: 20, lines: ['a', '—–', 'b'] },
    { caption: 'well-known', width: 50, lines: ['well-', 'known'] },
    { caption: 'well‐known', width: 50, lines: ['well‐', 'known'] },
    { caption: 'A well‑known dog', width: 100, lines: ['A', 'well‑known', 'dog'] },
    { caption: 'go two\u00a0days', width: 80, lines: ['go', 'two\u00a0days'] },
    { caption: 'go two\u202fdays', width: 80, lines: ['go', 'two\u202fdays'] },
    { caption: "I don't know", width: 50, lines: ['I', "don't", 'know'] },
    { caption: 'I don’t know', width: 50, lines: ['I', 'don’t', 'know'] },
  ])('preserves natural word and punctuation boundaries in $caption', ({ caption, width, lines }) => {
    const { layout } = layoutCaption(caption, width);
    expect(layout.lines.map(line => line.text)).toEqual(lines);
    expect(layout.sourceText).toBe(caption);
  });

  it('publishes exactly the adaptive whole-word lines measured by the editor in explicit regions', () => {
    const { page } = layoutCaption('and—munch, munch!—yummy breakfast is here!', 1024, 90);
    page.height = 800;
    const layer = page.textLayers[0];
    layer.rect = { x: .05, y: .1, width: .26, height: .8 };
    layer.fontSize = 42;
    layer.readabilityMode = 'none';
    const measurement = {
      font: '', save: vi.fn(), restore: vi.fn(),
      measureText(text: string) { return { width: Array.from(text).length * Number(this.font.match(/([\d.]+)px/)?.[1] ?? 20) / 2 }; },
    };
    const context = measurement as unknown as CanvasRenderingContext2D;
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => context }) });
    try {
      const [editor] = layoutStoryPageText(context, page);
      const [published] = buildPublishedTextLayers(page);
      expect(published.lines.map(line => line.text)).toEqual(['and—munch,', 'munch!—', 'yummy', 'breakfast', 'is here!']);
      expect(published.lines.map(line => line.text)).toEqual(editor.lines.map(line => line.text));
      expect(published.style.fontSize).toBe(editor.fontSize);
      layer.text = 'Supercalifragilisticexpialidocious';
      layer.rect = { ...layer.rect, width: .18 };
      const [longEditor] = layoutStoryPageText(context, page);
      const [longPublished] = buildPublishedTextLayers(page);
      expect(longPublished.lines.map(line => line.text)).toEqual([layer.text]);
      expect(longPublished.style.fontSize).toBe(longEditor.fontSize);
      expect(longPublished.style.fontSize).toBeLessThan(42);
      layer.rect = { ...layer.rect, width: .01 };
      expect(() => buildPublishedTextLayers(page)).toThrow('PUBLICATION_TEXT_REGION_TOO_SMALL');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('freezes the actual automatic clip, top-anchored baselines and whole text for publication, and omits hidden content', () => {
    const { page } = layoutCaption('and—munch, munch!—yummy breakfast is here!', 1024, 90);
    page.height = 800;
    const layer = page.textLayers[0];
    layer.rect = { x: .12, y: .15, width: .28, height: .02 };
    layer.autoHeight = true;
    layer.fontSize = 42;
    layer.lineHeightFactor = 1;
    layer.readabilityMode = 'none';
    const measurement = {
      font: '', save: vi.fn(), restore: vi.fn(),
      measureText(text: string) {
        const size = Number(this.font.match(/([\d.]+)px/)?.[1] ?? 20);
        return { width: Array.from(text).length * size / 2, fontBoundingBoxAscent: size * 60 / 42,
          actualBoundingBoxDescent: size * 5 / 42 };
      },
    };
    const context = measurement as unknown as CanvasRenderingContext2D;
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => context }) });
    try {
      const [editor] = layoutStoryPageText(context, page);
      const [published] = buildPublishedTextLayers(page);
      expect(editor.fontSize).toBe(42);
      expect(editor.region!.height).toBeGreaterThan(layer.rect.height * page.height);
      expect(editor.lines[0].y - 60).toBeGreaterThan(editor.region!.y);
      expect(editor.lines[editor.lines.length - 1].y + 5).toBeLessThan(editor.region!.y + editor.region!.height);
      expect(published.clip).toEqual(editor.region);
      expect(published.lines).toEqual(editor.lines.map(({ text, x, y }) => ({ text, x, y })));
      expect(published.style.fontSize).toBe(editor.fontSize);
      expect(published.text).toBe(layer.text);
      layer.effects = effectsFromMode('wash', 65);
      const [painted] = buildPublishedTextLayers(page);
      expect(painted.clip).toEqual({ x: 0, y: 0, width: page.width, height: page.height });
      expect(painted.lines).toEqual(published.lines);
      expect(painted.style.fontSize).toBe(published.style.fontSize);
      expect(painted.style.backdropKind).toBe('wash');
      const hidden = { ...page, textLayers: [], hiddenTextLayers: page.textLayers };
      expect(buildPublishedTextLayers(hidden)).toEqual([]);
      layer.rect = { ...layer.rect, y: .99, height: .01 };
      layer.text = 'Many lines.\n'.repeat(50);
      expect(() => buildPublishedTextLayers(page)).toThrow('PUBLICATION_TEXT_REGION_TOO_SMALL');
      expect(buildPublishedTextLayers(hidden)).toEqual([]); // hidden overflow is never published
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('omits hidden page captions and bylines from both print and electronic story projections, retaining their artwork', () => {
    const project: ProjectState = {
      project_name: 'Hidden publication fixture', last_modified: 'revision', canvas_width: 1024, canvas_height: 800,
      visible_images: ['cover.png', 'page.png', 'next.png'], trashed_images: [],
      global_script: '[Cover]\nCover text\n[Author]\nByline\n[1]\nHidden caption\n[2]\nVisible caption',
      page_settings: { '0': { hide_text: true }, '1': { hide_text: true } },
    };
    for (const mode of ['print', 'electronic'] as const) {
      const stories = buildExportPages(project, project.visible_images, mode).flatMap(page => page.kind === 'story' ? [page.story] : []);
      expect(stories.map(story => story.image.source)).toEqual(project.visible_images);
      expect(stories[0].textLayers).toEqual([]);
      expect(stories[1].textLayers).toEqual([]);
      expect(stories[2].textLayers[0].text).toBe('Visible caption');
      expect(stories[0].hiddenTextLayers?.map(layer => layer.text)).toEqual(['Cover text', 'Byline']);
      expect(stories[1].hiddenTextLayers?.[0].text).toBe('Hidden caption');
    }
    expect(project.global_script).toContain('Hidden caption');
  });

  it('retains explicit breaks and spacing on lines with room for it', () => {
    const caption = 'Mom  winks \r\n\r\n  Hold up   for breakfast. ';
    const { layout } = layoutCaption(caption, 140);

    expect(layout.lines.map(line => line.text)).toEqual(['Mom  winks ', '', '  Hold up', 'for breakfast.']);
    expect(layout.sourceText).toBe(caption);
  });

  it.each([
    { caption: '小熊睡了，花也睡了。', width: 40, lines: ['小熊睡', '了，花也', '睡了。'] },
    { caption: 'らいおん「run」だ。', width: 50, lines: ['らいおん', '「run」', 'だ。'] },
  ])('wraps $caption at natural boundaries', ({ caption, width, lines }) => {
    const { layout } = layoutCaption(caption, width);

    expect(layout.lines.map(line => line.text)).toEqual(lines);
    expect(lines.join('')).toBe(caption);
  });

  it('keeps graphemes intact when a token needs emergency wrapping', () => {
    const caption = 'Go 👩‍👧e\u0301abc!';
    const { layout } = layoutCaption(caption, 30);

    expect(layout.lines.map(line => line.text)).toEqual(['Go', '👩‍👧', 'e\u0301a', 'bc!']);
    expect(layout.sourceText).toBe(caption);
  });

  it('resolves legacy readability and per-page width without changing old project files', () => {
    const project: ProjectState = {
      schema_version: '20260906.01',
      project_name: 'Fixture',
      last_modified: '2026-09-06T00:00:00Z',
      visible_images: ['cover.png', 'page.png'],
      trashed_images: [],
      global_script: '[Cover]\nTitle\n\n[1]\nA quiet line',
      canvas_width: 1000,
      canvas_height: 1000,
      cover_text_settings: { has_shadow: true },
      inner_text_settings: { has_shadow: false },
      page_text_overrides: {
        '1': {
          offset_x: 0,
          offset_y: 0,
          readability_mode: 'wash',
          readability_strength: 70,
          max_width_percent: 48,
        },
      },
    };

    const pages = buildStoryPages(project);

    expect(pages[0].textLayers[0].readabilityMode).toBe('outline');
    expect(pages[0].textLayers[0].fontWeight).toBe(400);
    expect(pages[0].textLayers[0].alignment).toBe('center');
    expect(pages[1].textLayers[0]).toMatchObject({
      readabilityMode: 'wash',
      readabilityStrength: 70,
      maxWidthPercent: 48,
    });
    expect(normalizeTextAlignment(undefined)).toBe('center');
    expect(normalizeTextAlignment('unknown')).toBe('center');
  });

  it('uses a soft halo without adding a hard stroke or backdrop', () => {
    const paint = getStoryTextReadabilityPaint('halo', '#ffffff', 40, 60);

    expect(paint.stroke).toBeNull();
    expect(paint.backdrop).toBeNull();
    expect(paint.shadow?.blur).toBeGreaterThan(6);
    expect(paint.shadow?.spread).toBeGreaterThan(1);
  });
});
