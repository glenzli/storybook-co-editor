import { describe, expect, it, vi } from 'vitest';
import { createPigmentWash, drawPigmentWash } from './pigment';
import { createAdaptiveWashPath, createSoftWashPath, effectsFromLegacyMode, effectsFromMode } from './effects';

const effects = effectsFromLegacyMode('wash', 55);
const geometry = { x: 10, y: 20, width: 300, height: 90, paddingX: 20, feather: 3,
  path: createAdaptiveWashPath(10, 20, 300, 90, [260, 120], 20, effects) };
describe('pigment rendering contract', () => {
  it('reproduces persisted paint and varies seed without changing frozen text geometry', () => {
    const passes = createPigmentWash(geometry, effects);
    expect(passes).toEqual(createPigmentWash(geometry, JSON.parse(JSON.stringify(effects))));
    expect(passes).not.toEqual(createPigmentWash(geometry, { ...effects, seed: 2 }));
    expect(passes[0].path).toBe(geometry.path);
    // All unclipped coats use the one paragraph contour; no shifted translucent slabs.
    expect(new Set(passes.filter(pass => !pass.clip).map(pass => pass.path))).toEqual(new Set([geometry.path]));
    expect(passes.filter(pass => !pass.clip).every(pass => pass.blur >= geometry.feather)).toBe(true);
    expect(passes.filter(pass => pass.clip).every(pass => pass.opacity < 0.1)).toBe(true);
    expect(passes.length).toBeLessThan(30);
    for (const pass of passes) {
      expect(pass.path).not.toMatch(/NaN|Infinity/);
      expect(pass.opacity).toBeGreaterThan(0);
      expect(pass.opacity).toBeLessThan(1);
      expect(pass.blur).toBeGreaterThanOrEqual(0);
    }
  });
  it('clips edge pigment and restores canvas state for every shared SVG paint pass', () => {
    const passes = createPigmentWash(geometry, effects);
    vi.stubGlobal('Path2D', class { constructor(public path: string) {} });
    try {
      const ctx = { save: vi.fn(), restore: vi.fn(), clip: vi.fn(), fill: vi.fn(), stroke: vi.fn(), globalAlpha: 1, filter: 'none' };
      drawPigmentWash(ctx as unknown as CanvasRenderingContext2D, geometry, '#abc', passes);
      expect(ctx.save).toHaveBeenCalledTimes(passes.length);
      expect(ctx.restore).toHaveBeenCalledTimes(passes.length);
      expect(ctx.clip).toHaveBeenCalledTimes(passes.filter(p => p.clip).length);
      expect(ctx.stroke).toHaveBeenCalledTimes(1);
      expect(ctx.fill).toHaveBeenCalledTimes(passes.length - 1);
    } finally { vi.unstubAllGlobals(); }
  });
  it('freezes just two unclipped fills for a soft wash regardless of seed or roughness', () => {
    const soft = effectsFromMode('wash', 55);
    const path = createSoftWashPath(10, 20, 300, 90, 25);
    const wash = { ...geometry, path };
    const passes = createPigmentWash(wash, soft);
    expect(passes).toEqual([
      { path, opacity: 0.27, blur: 5.25, clip: false },
      { path, opacity: 0.92, blur: 3, clip: false },
    ]);
    expect(createPigmentWash(wash, { ...soft, seed: 12345, roughness: 100 })).toEqual(passes);
    expect(createPigmentWash(wash, effectsFromMode('wash', 0))).toEqual([]);
  });
  it('renders only the inverse-displaced shadow without Canvas.filter, preserving clip, stroke and opacity', () => {
    const path = createSoftWashPath(10, 20, 300, 90, 25);
    const wash = { ...geometry, path };
    const passes = [
      { path, opacity: 0.27, blur: 5.25, clip: false },
      { path, opacity: 0.12, blur: 3, clip: true, strokeWidth: 2 },
      { path, opacity: 0.5, blur: 0, clip: false },
    ];
    const color = 'rgba(93,82,71,0.550)';
    const transform = { a: -0.75, b: 0.5, c: 0.25, d: 1.2, e: 100, f: 30 };
    const initial = {
      globalAlpha: 0.8, shadowColor: 'transparent', shadowBlur: 0, shadowOffsetX: 0,
      shadowOffsetY: 0, fillStyle: '', strokeStyle: '', lineWidth: 1,
    };
    vi.stubGlobal('Path2D', class { constructor(public path: string) {} });
    try {
      const draws: (typeof initial)[] = [];
      const ctx = {
        ...initial, canvas: { width: 200 }, miterLimit: 10,
        getTransform: () => transform, setTransform: vi.fn<(...values: number[]) => void>(),
        save: vi.fn(), restore: vi.fn(), clip: vi.fn(), fill: vi.fn(), stroke: vi.fn(),
      };
      const capture = () => draws.push({
        globalAlpha: ctx.globalAlpha, shadowColor: ctx.shadowColor, shadowBlur: ctx.shadowBlur,
        shadowOffsetX: ctx.shadowOffsetX, shadowOffsetY: ctx.shadowOffsetY,
        fillStyle: ctx.fillStyle, strokeStyle: ctx.strokeStyle, lineWidth: ctx.lineWidth,
      });
      ctx.fill.mockImplementation(capture);
      ctx.stroke.mockImplementation(capture);
      ctx.restore.mockImplementation(() => Object.assign(ctx, initial));
      drawPigmentWash(ctx as unknown as CanvasRenderingContext2D, wash, color, passes);
      expect(ctx).not.toHaveProperty('filter');
      expect(ctx.setTransform).toHaveBeenCalledTimes(2);
      expect(ctx.fill).toHaveBeenCalledTimes(2);
      expect(ctx.stroke).toHaveBeenCalledTimes(1);
      expect(ctx.clip).toHaveBeenCalledWith(expect.objectContaining({ path }));
      expect(ctx.clip.mock.invocationCallOrder[0]).toBeLessThan(ctx.setTransform.mock.invocationCallOrder[1]);
      expect(ctx.restore).toHaveBeenCalledTimes(3);
      for (let i = 0; i < 2; i++) {
        const [a, b, c, d, e, f] = ctx.setTransform.mock.calls[i];
        const shift = e - transform.e;
        expect([a, b, c, d, f]).toEqual([transform.a, transform.b, transform.c, transform.d, transform.f]);
        expect(a * (wash.x + wash.width) + c * wash.y + e).toBeGreaterThan(ctx.canvas.width);
        expect(draws[i]).toMatchObject({
          shadowColor: color, shadowBlur: passes[i].blur * 2, shadowOffsetX: -shift, shadowOffsetY: 0,
          globalAlpha: initial.globalAlpha * passes[i].opacity, fillStyle: '#000000', strokeStyle: '#000000',
        });
      }
      expect(draws[1].lineWidth).toBe(2);
      expect(draws[2]).toMatchObject({ fillStyle: color, shadowColor: 'transparent', shadowBlur: 0, globalAlpha: 0.4 });
      expect(ctx.globalAlpha).toBe(initial.globalAlpha);
    } finally { vi.unstubAllGlobals(); }
  });
});
