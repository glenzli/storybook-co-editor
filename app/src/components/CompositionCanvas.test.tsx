import { describe, expect, it } from 'vitest';
import { dragRegionRect, editRegionRectField, sameRegionRect } from './canvas-tools/compositionGeometry';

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
});
