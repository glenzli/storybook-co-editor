import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  drawIllustrationRestyle, planIllustrationRestyle, retireMatchingIllustrationDraft, reviewIllustrationRestyle,
} from './illustrationRestyle';

const transport = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => transport);
afterEach(() => transport.invoke.mockReset());

const sketch = `codex-${'a'.repeat(64)}.png`;
const original = `codex-${'b'.repeat(64)}.png`;
const retained = `codex-${'d'.repeat(64)}.png`;
const basis = {
  workspaceId: 'book', pageId: 'page-1', regionId: 'image-2', language: 'zh-CN', caption: '小灯在桥上。',
  originalImage: original, model: 'gpt-6.2-sol', effort: 'max', expectedLastModified: 'revision-1',
  restyle: { styleSource: 'project', maxAttempts: 2 } as const,
};
const planRequest = { ...basis, requestId: 'plan', scene: 'The lantern on the bridge.', instructions: '' };
const framePlan = { generationScene: 'A lantern centered on an arch bridge.', styleDirection: 'Chalk wash.', assetDigest: 'c'.repeat(64) };
const checks = [
  { id: 'check-1', requirement: 'Keep the arch and lantern.', required: true, dimension: 'structure' as const },
  { id: 'check-2', requirement: 'Use a chalk wash.', required: true, dimension: 'style' as const },
];

describe('restyle native response checks', () => {
  it('preserves advisory structure and style when no criterion is explicitly required', async () => {
    const advisory = checks.map((check, index) => ({ ...check, required: false, source: index ? 'reference' : 'previous' }));
    transport.invoke.mockResolvedValueOnce({ checks: advisory, restylePlan: framePlan });
    await expect(planIllustrationRestyle(planRequest)).resolves.toEqual({ checklist: advisory, restylePlan: framePlan });
  });

  it('keeps the plan and checks frozen, sends each new image for review, and checks immutable dimensions', async () => {
    const review = [
      { id: checks[0].id, status: 'pass', observation: 'The arch and lantern match.', dimension: 'structure' },
      { id: checks[1].id, status: 'fix', observation: 'The surface is glossy.', dimension: 'style' },
    ];
    const comparison = { verdict: 'better', reason: 'The chalk pattern has more even coverage.' };
    transport.invoke.mockResolvedValueOnce({ checks, restylePlan: framePlan })
      .mockResolvedValueOnce({ filename: sketch })
      .mockResolvedValueOnce({ checks: review, repairPrompt: 'Use dry chalk.' })
      .mockResolvedValueOnce({ checks: review, comparison })
      .mockResolvedValueOnce({ checks: [review[0], { ...review[1], dimension: 'structure' }] });
    const plan = await planIllustrationRestyle(planRequest);
    expect(plan).toEqual({ checklist: checks, restylePlan: framePlan });
    const drawing = { ...basis, requestId: 'draw', width: 480, height: 620 };
    await expect(drawIllustrationRestyle(drawing, plan.restylePlan)).resolves.toEqual({ candidate: sketch });
    expect(transport.invoke).toHaveBeenLastCalledWith('storyboard_draw_restyle', { request: { ...drawing, restylePlan: framePlan } });
    const reviewRequest = { ...planRequest, requestId: 'review' };
    await expect(reviewIllustrationRestyle(reviewRequest, plan.checklist, sketch, framePlan)).resolves.toMatchObject({ checks: review });
    expect(transport.invoke).toHaveBeenLastCalledWith('storyboard_check_illustration', { request: {
      ...reviewRequest, mode: 'review', checklist: checks, candidateImage: sketch, restylePlan: framePlan,
    } });
    await expect(reviewIllustrationRestyle(reviewRequest, plan.checklist, sketch, framePlan, retained)).resolves.toMatchObject({ comparison });
    expect(transport.invoke).toHaveBeenLastCalledWith('storyboard_check_illustration', { request: {
      ...reviewRequest, mode: 'review', checklist: checks, candidateImage: sketch, restylePlan: framePlan, comparisonImage: retained,
    } });
    await expect(reviewIllustrationRestyle(reviewRequest, plan.checklist, sketch, framePlan)).rejects.toThrow('STUDIO_ILLUSTRATION_CHECK_INVALID_REPLY');
  });

  it('rejects a plan missing a review axis or exceeding the native direction limit', async () => {
    transport.invoke.mockResolvedValueOnce({ checks: [checks[0]], restylePlan: framePlan })
      .mockResolvedValueOnce({ checks, restylePlan: { ...framePlan, styleDirection: '画'.repeat(4001) } })
      .mockResolvedValueOnce({ checks, restylePlan: { ...framePlan, assetDigest: 'garbled' } });
    for (let index = 0; index < 3; index++) {
      await expect(planIllustrationRestyle(planRequest)).rejects.toThrow('STUDIO_ILLUSTRATION_CHECK_INVALID_REPLY');
    }
  });

  it('rejects the unchanged original as a fresh candidate', async () => {
    transport.invoke.mockResolvedValueOnce({ filename: original });
    await expect(drawIllustrationRestyle({ ...basis, requestId: 'draw', width: 640, height: 480 }, framePlan))
      .rejects.toThrow('STUDIO_ILLUSTRATION_CHECK_INVALID_REPLY');
  });
});

it('retires the exact captured draft only after a scene was actually saved', () => {
  const captured = { base: 'Original scene.', text: 'A lantern at dawn.' };
  const savedScene = 'Daybreak illuminates a round paper lantern at the end of a wooden bridge.';
  expect(retireMatchingIllustrationDraft(captured, captured)).toBe(captured);
  expect(retireMatchingIllustrationDraft({ ...captured }, captured, savedScene)).toBeNull();
  const newText = { ...captured, text: 'A lantern at dusk.' };
  expect(retireMatchingIllustrationDraft(newText, captured, savedScene)).toBe(newText);
  const newBase = { ...captured, base: 'A more recent revision.' };
  expect(retireMatchingIllustrationDraft(newBase, captured, savedScene)).toBe(newBase);
  expect(retireMatchingIllustrationDraft(null, captured, savedScene)).toBeNull();
});
