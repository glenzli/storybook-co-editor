import type { TextAlignment } from '../project/model';

export const STORY_TEXT_BOTTOM = 40;
export const STORY_TEXT_LINE_HEIGHT = 1.5;
export const STORY_TEXT_MIN_LINE_HEIGHT = 1;
export const STORY_TEXT_MAX_LINE_HEIGHT = 2.2;

export function normalizeStoryTextLineHeight(value?: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(STORY_TEXT_MAX_LINE_HEIGHT, Math.max(STORY_TEXT_MIN_LINE_HEIGHT, value))
    : STORY_TEXT_LINE_HEIGHT;
}

export function normalizeTextAlignment(value: unknown): TextAlignment {
  return value === 'left' || value === 'right' ? value : 'center';
}
