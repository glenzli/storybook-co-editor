import { describe, expect, it } from 'vitest';
import { centerRegionRect, dragRegionRect, dragRegionRotation, editRegionRectField, resizeRotatedRegion, rotationHandlePoint, snapRegionToGuides } from './compositionGeometry';

describe('canvas guides', () => {
  const frame = { x: .304, y: .27, width: .4, height: .45 };

  it('snaps both axes within six display pixels and leaves farther axes on the grid', () => {
    const small = snapRegionToGuides(frame, [], { width: 600, height: 600 });
    expect(small.guides).toEqual({ x: .5, y: .5 });
    expect(small.rect.x).toBeCloseTo(.3);
    expect(small.rect.y).toBeCloseTo(.275);
    const large = snapRegionToGuides(frame, [], { width: 2400, height: 2400 });
    expect(large.guides).toEqual({ x: undefined, y: undefined });
    expect(centerRegionRect(large.rect, 'vertical').y).toBeCloseTo(.275);
  });

  it('can align with a nearby frame without overriding a closer page guide', () => {
    const peers = [{ x: .307, y: .05, width: .37, height: .18 }];
    const result = snapRegionToGuides(frame, peers, { width: 600, height: 600 });
    expect(result.guides).toEqual({ x: .307, y: .5 });
  });

  it('keeps a dragged caption past the side while snapping and resizing it independently', () => {
    const caption = { x: .05, y: .3, width: .95, height: .15 };
    const moved = dragRegionRect(caption, 'move', .12, 0, false, 'text');
    expect(moved.x).toBeCloseTo(.17);
    expect(snapRegionToGuides(moved, [], { width: 800, height: 600 }, 'text').rect.x).toBeCloseTo(.17);
    expect(dragRegionRect(moved, 'move', .005, 0, false, 'text').width).toBe(.95);
    expect(editRegionRectField(moved, 'x', -.15, 'text').x).toBe(-.15);
    expect(editRegionRectField(moved, 'width', .99, 'text').width).toBe(.99);
    const resized = resizeRotatedRegion(moved, 'e', 16, 0, { width: 800, height: 600 }, 0, false, 'text');
    expect(resized.x).toBeCloseTo(moved.x);
    expect(resized.width).toBeCloseTo(.97);
    expect(dragRegionRect(caption, 'move', .12, 0, false, 'image').x).toBeCloseTo(.05);
  });
});

describe('rotated region hit geometry', () => {
  it('snaps the angle relative to the pointer start and handles a wrapped half turn', () => {
    const center = { x: 100, y: 60 };
    const start = { x: 100, y: 20 };
    expect(dragRegionRotation(1, center, start, { x: 140, y: 60 }, 'cardinal')).toBe(90);
    expect(dragRegionRotation(1, center, start, { x: 140, y: 60 }, 'free')).toBe(91);
    expect(dragRegionRotation(0, center, start, { x: 120, y: 24 }, 'fifteen')).toBe(30);
    expect(dragRegionRotation(0, center, start, { x: 100, y: 100 }, 'cardinal')).toBe(-180);
    expect(dragRegionRotation(-20, center, start, center, 'free')).toBe(-20);
  });

  it('holds the west side fixed when dragging the east side down on a rectangular page', () => {
    const frame = { x: .2, y: .25, width: .4, height: .3 };
    const page = { width: 800, height: 500 };
    const enlarged = resizeRotatedRegion(frame, 'e', 0, 40, page, 90, false);
    expect(enlarged.width).toBeCloseTo(.45);
    expect(enlarged.x + enlarged.width / 2).toBeCloseTo(.4);
    expect((enlarged.y + enlarged.height / 2) * 500 - enlarged.width * 400)
      .toBeCloseTo((frame.y + frame.height / 2) * 500 - frame.width * 400);
    const point = rotationHandlePoint({ ...frame, y: 0 }, 0, page, .5);
    expect(point.y).toBeGreaterThan(frame.height);
  });
});
