import { isProjectRecord } from '../../project/history';

export const STUDIO_USAGE_FIELDS = [
  'totalTokens', 'inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'outputTokens', 'reasoningOutputTokens',
] as const;
export type StudioUsageField = typeof STUDIO_USAGE_FIELDS[number];
export type StudioTokenUsage = Partial<Record<StudioUsageField, number>>;

// Optional provider metadata must never invalidate a usable editing response.
export function readStudioUsage(value: unknown): StudioTokenUsage | undefined {
  if (!isProjectRecord(value)) return;
  const usage: StudioTokenUsage = {};
  for (const field of STUDIO_USAGE_FIELDS) {
    const count = value[field];
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) usage[field] = count;
  }
  return Object.keys(usage).length ? usage : undefined;
}
