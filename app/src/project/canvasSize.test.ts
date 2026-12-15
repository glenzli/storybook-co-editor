import { describe, expect, it } from 'vitest';
import { CANVAS_ASPECT_RATIOS, getCanvasAspectRatio, isValidCanvasDimension, MAX_CANVAS_SIZE, resizeCanvasToAspect } from './canvasSize';

const [square, landscape, portrait] = CANVAS_ASPECT_RATIOS;

describe('project canvas sizes', () => {
  it('keeps the longest edge when switching aspect ratio and orientation', () => {
    expect(resizeCanvasToAspect({ width: 1600, height: 900 }, portrait)).toEqual({ width: 1200, height: 1600 });
    expect(resizeCanvasToAspect({ width: 900, height: 1600 }, landscape)).toEqual({ width: 1600, height: 1200 });
    expect(resizeCanvasToAspect({ width: 1200, height: 1600 }, square)).toEqual({ width: 1600, height: 1600 });
  });

  it('rounds the short edge and recognizes the resulting preset', () => {
    const resized = resizeCanvasToAspect({ width: 500, height: 1010 }, landscape);
    expect(resized).toEqual({ width: 1010, height: 758 });
    expect(getCanvasAspectRatio(resized)).toBe(landscape);
    expect(getCanvasAspectRatio({ width: 1, height: 1 })).toBe(square);
    expect(getCanvasAspectRatio({ width: 1600, height: 900 })).toBeUndefined();
  });

  it('validates exact dimensions and leaves oversized legacy bounds visible for correction', () => {
    expect(isValidCanvasDimension(1)).toBe(true);
    expect(isValidCanvasDimension(MAX_CANVAS_SIZE)).toBe(true);
    expect(isValidCanvasDimension(0)).toBe(false);
    expect(isValidCanvasDimension(1024.5)).toBe(false);
    expect(isValidCanvasDimension(NaN)).toBe(false);
    const oversized = resizeCanvasToAspect({ width: 20_000, height: 10_000 }, landscape);
    expect(oversized).toEqual({ width: 20_000, height: 15_000 });
    expect(isValidCanvasDimension(oversized.width)).toBe(false);
  });
});
