import type { ProjectState } from './model';

export const DEFAULT_CANVAS_SIZE = 1024;
export const MAX_CANVAS_SIZE = 16_384;

export const CANVAS_ASPECT_RATIOS = [
  { label: '1:1', width: 1, height: 1 },
  { label: '4:3', width: 4, height: 3 },
  { label: '3:4', width: 3, height: 4 },
] as const;

type CanvasAspectRatio = (typeof CANVAS_ASPECT_RATIOS)[number];
type CanvasSize = { width: number; height: number };

export function isValidCanvasDimension(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= MAX_CANVAS_SIZE;
}

export function canAutoSizeCanvas(state: ProjectState): boolean {
  return !state.canvas_size_fixed
    && state.canvas_width === DEFAULT_CANVAS_SIZE
    && state.canvas_height === DEFAULT_CANVAS_SIZE;
}

export function resizeCanvasToAspect(size: CanvasSize, ratio: CanvasAspectRatio): CanvasSize {
  const longestEdge = Math.max(size.width, size.height);
  const ratioLongestEdge = Math.max(ratio.width, ratio.height);
  return {
    width: Math.round(longestEdge * ratio.width / ratioLongestEdge),
    height: Math.round(longestEdge * ratio.height / ratioLongestEdge),
  };
}

export function getCanvasAspectRatio(size: CanvasSize): CanvasAspectRatio | undefined {
  if (size.width <= 0 || size.height <= 0) return undefined;
  const exact = CANVAS_ASPECT_RATIOS.find(ratio => size.width * ratio.height === size.height * ratio.width);
  return exact ?? CANVAS_ASPECT_RATIOS.find(ratio => {
    const rounded = resizeCanvasToAspect(size, ratio);
    return rounded.width === size.width && rounded.height === size.height;
  });
}
