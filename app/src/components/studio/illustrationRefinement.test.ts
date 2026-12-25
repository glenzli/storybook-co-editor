import { describe, expect, it, vi } from 'vitest';
import { planIllustrationReview, readIllustrationReview, reviewIllustrationVariant, runIllustrationRefinement, type IllustrationCheck, type RefinementProgress } from './illustrationRefinement';

const transport = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => transport);

const checklist: IllustrationCheck[] = [
  { id: 'check-1', requirement: 'Keep the striped scarf', required: true },
  { id: 'check-2', requirement: 'Put the lamp on the left', required: true },
];
const review = (first: 'pass' | 'fix', second: 'pass' | 'fix', repairPrompt?: string) => ({
  checks: [first, second].map((status, index) => ({ id: checklist[index].id, status, observation: `Observation ${index + 1}` })),
  repairPrompt,
});
const request = {
  workspaceId: 'book', requestId: 'plan', expectedLastModified: 'revision', pageId: 'p1', regionId: 'image-2',
  language: 'en-US', caption: 'A light in the mist.', scene: 'Lantern by the river', instructions: 'Keep the existing cat.',
  model: 'selected-model', effort: 'high', originalImage: 'approved.png', draftImage: 'draft.png', style: 'Ink on paper',
};

it('sends a frozen review plan and presents the exact new image and explicit visual reference to the reviewer', async () => {
  transport.invoke.mockReset();
  transport.invoke.mockResolvedValueOnce({ checks: checklist }).mockResolvedValueOnce(review('pass', 'fix', 'Move the lamp.'));
  const planned = await planIllustrationReview(request);
  await expect(reviewIllustrationVariant({ ...request, requestId: 'review' }, planned, 'new.png', ['visual-ref.png']))
    .resolves.toMatchObject({ repairPrompt: 'Move the lamp.' });
  expect(transport.invoke.mock.calls).toEqual([
    ['storyboard_check_illustration', { request: { ...request, mode: 'plan' } }],
    ['storyboard_check_illustration', { request: { ...request, requestId: 'review', mode: 'review', checklist, candidateImage: 'new.png', referenceImages: ['visual-ref.png'] } }],
  ]);
  transport.invoke.mockResolvedValueOnce({ checks: [review('pass', 'fix').checks[0], review('fix', 'pass').checks[0]] });
  await expect(reviewIllustrationVariant(request, planned, 'new.png')).rejects.toThrow('STUDIO_ILLUSTRATION_CHECK_INVALID_REPLY');
});

it('keeps a separate bounded standalone scene only with positive required observations', () => {
  const scene = 'A fox in a green scarf waits at the left edge of a bridge beneath a crescent moon.';
  const delta = 'Use the previous picture as the base and make the moon thinner.';
  const positive = { ...review('pass', 'pass'), revisedScene: delta };
  expect(readIllustrationReview({ ...positive, adoptableScene: ` ${scene} ` }, checklist))
    .toMatchObject({ revisedScene: delta, adoptableScene: scene });
  for (const adoptableScene of [undefined, null, 1, ' ', '🦊'.repeat(1001), 'scene\0text']) {
    expect(readIllustrationReview({ ...positive, adoptableScene }, checklist).adoptableScene).toBeUndefined();
  }
  expect(readIllustrationReview({ ...review('pass', 'fix'), adoptableScene: scene }, checklist).adoptableScene).toBeUndefined();
  expect(() => readIllustrationReview({ checks: [{ ...positive.checks[0], observation: ' ' }, positive.checks[1]], adoptableScene: scene },
    checklist)).toThrow('STUDIO_ILLUSTRATION_CHECK_INVALID_REPLY');
});

describe('bounded automatic refinement', () => {
  it('stops after the first image when every required check passes', async () => {
    const phases: [string, number][] = [];
    const draw = vi.fn().mockResolvedValue({ candidate: 'first.png', generationScene: 'Draft' });
    const result = await runIllustrationRefinement({ maxAttempts: 5, scene: 'Draft', plan: async () => checklist, draw,
      review: async () => review('pass', 'pass'), stopped: () => undefined,
      publish: value => { phases.push([value.phase, value.attempt]); } });
    expect(phases).toEqual([['planning', 0], ['drawing', 1], ['reviewing', 1], ['reviewing', 1]]);
    expect(draw).toHaveBeenCalledTimes(1);
    expect(result.progress).toMatchObject({ phase: 'finished', reason: 'passed', attempt: 1, best: { candidate: 'first.png' } });
    expect(result.progress.attempts).toMatchObject([{ attempt: 1, candidate: 'first.png', status: 'reviewed', decision: 'eligible' }]);
  });

  it('keeps earlier hard passes and starts a later attempt from the highest-quality retained image', async () => {
    const draw = vi.fn().mockResolvedValueOnce({ candidate: 'first.png', generationScene: 'Draft' })
      .mockResolvedValueOnce({ candidate: 'regression.png', generationScene: 'Regressed draft' })
      .mockResolvedValueOnce({ candidate: 'best.png', generationScene: 'Improved draft' });
    const verify = vi.fn().mockResolvedValueOnce(review('pass', 'fix', 'Move the lamp.'))
      .mockResolvedValueOnce(review('fix', 'pass', 'Replace the scarf.'))
      .mockResolvedValueOnce(review('pass', 'pass'));
    const progress = vi.fn<(value: RefinementProgress) => void>();
    const result = await runIllustrationRefinement({ maxAttempts: 3, scene: 'Draft', plan: async () => checklist,
      draw, review: verify, stopped: () => undefined, publish: progress });
    expect(draw.mock.calls.map(([repair]) => repair?.candidateImage)).toEqual([undefined, 'first.png', 'first.png']);
    expect(draw.mock.calls[2][0].feedback).toContain('Move the lamp.');
    expect(draw.mock.calls[2][0].feedback).toContain('Keep the striped scarf');
    expect(draw.mock.calls[2][0].feedback).not.toContain('Replace the scarf.');
    expect(progress.mock.calls.some(([value]) => value.latest?.regressed.includes('Keep the striped scarf') && value.best?.candidate === 'first.png')).toBe(true);
    expect(result.progress).toMatchObject({ reason: 'passed', attempt: 3, best: { candidate: 'best.png', generationScene: 'Improved draft' } });
    expect(result.progress.attempts).toMatchObject([
      { attempt: 1, candidate: 'first.png', decision: 'eligible' },
      { attempt: 2, candidate: 'regression.png', decision: 'regressed', regressed: ['Keep the striped scarf'],
        review: { checks: [{ status: 'fix' }, { status: 'pass' }] } },
      { attempt: 3, candidate: 'best.png', decision: 'eligible' },
    ]);
  });

  it('retains concrete work when the repair and checklist exceed the native feedback limit', async () => {
    const longChecklist = Array.from({ length: 12 }, (_, index) => ({
      id: `check-${index + 1}`, required: true, requirement: `Point ${index + 1}: ${'detail '.repeat(60).trim()}`,
    }));
    const verify = vi.fn().mockResolvedValue({
      checks: longChecklist.map((item, index) => ({ id: item.id, status: index === 0 ? 'fix' : 'pass', observation: '' })),
      repairPrompt: `Put the lantern on the left. ${'🌙'.repeat(1900)}`,
    });
    const draw = vi.fn().mockResolvedValue({ candidate: 'initial.png' });
    const result = await runIllustrationRefinement({ maxAttempts: 2, scene: 'Draft', plan: async () => longChecklist,
      draw, review: verify, stopped: () => undefined, publish: vi.fn() });
    const feedback = draw.mock.calls[1][0].feedback;
    expect(feedback).toContain('Put the lantern on the left.');
    expect(feedback).toContain('Unmet requirements:\n- Point 1:');
    expect(feedback).toContain('Keep these requirements satisfied:\n- Point 2:');
    expect(feedback).toContain('Point 12:');
    expect(feedback.length).toBeLessThanOrEqual(4000);
    expect(feedback).not.toMatch(/[\uD800-\uDBFF]…/);
    expect(result.progress.reason).toBe('limit');
  });

  it('keeps a reviewed partial image after non-actionable feedback and withholds unchecked output after a failed visual call', async () => {
    for (const verification of [vi.fn().mockResolvedValue(review('pass', 'fix')), vi.fn().mockRejectedValue(new Error('unreachable'))]) {
      const draw = vi.fn().mockResolvedValue({ candidate: 'available.png' });
      const result = await runIllustrationRefinement({ maxAttempts: 5, scene: 'Draft', plan: async () => checklist,
        draw, review: verification, stopped: () => undefined, publish: vi.fn() });
      expect(draw).toHaveBeenCalledTimes(1);
      expect(result.progress.best?.candidate).toBe(result.error ? undefined : 'available.png');
      expect(result.progress.reason).toBe(result.error ? 'error' : 'blocked');
      expect(result.progress.attempts).toMatchObject([
        result.error ? { attempt: 1, candidate: 'available.png', status: 'interrupted', reason: 'error' }
          : { attempt: 1, candidate: 'available.png', status: 'reviewed', decision: 'eligible' },
      ]);
    }
  });

  it('retains baseline eligibility, carries regression observations and the initial brief into attempt three', async () => {
    const keep = { id: 'check-1', requirement: 'Keep the hand touching the back.', required: true, dimension: 'structure' as const };
    const expression = { id: 'check-4', requirement: 'Show a relieved expression.', required: true, dimension: 'structure' as const };
    const lighting = { id: 'check-5', requirement: 'Keep the warm light on the quilt.', required: true, dimension: 'style' as const };
    const checks = [keep, expression, lighting];
    const local = { x: .12, y: .18, width: .4, height: .4 };
    const narrowed = { x: .14, y: .22, width: .3, height: .3 };
    const normalized = 'The caregiver rests a hand on the child’s back. She looks relieved.';
    const draw = vi.fn().mockResolvedValueOnce({ candidate: 'first.png', generationScene: normalized })
      .mockResolvedValueOnce({ candidate: 'regressed.png', generationScene: normalized })
      .mockResolvedValueOnce({ candidate: 'best.png', generationScene: normalized });
    const check = (id: typeof checks[number], status: 'pass' | 'fix' | 'uncertain', observation = '') => ({ id: id.id, dimension: id.dimension, status, observation });
    const verify = vi.fn().mockResolvedValueOnce({ checks: [check(keep, 'pass'), check(expression, 'pass'), check(lighting, 'fix')],
      repairPrompt: 'Restore the warm light inside the frame.', editRect: narrowed })
      .mockResolvedValueOnce({ checks: [check(keep, 'uncertain', 'The hand floats over the shoulder with a visible gap.'),
        check(expression, 'pass'), check(lighting, 'pass')], repairPrompt: 'Hide the original hand.' })
      .mockResolvedValueOnce({ checks: [check(keep, 'pass'), check(expression, 'pass'), check(lighting, 'pass')] });
    const update = vi.fn<(value: RefinementProgress) => void>();
    const completed = await runIllustrationRefinement({ maxAttempts: 3, scene: 'Initial scene', draw, review: verify,
      plan: async () => ({ checklist: checks, scene: normalized, baselinePassedIds: [keep.id], editRect: local }),
      continuityInstructions: 'Give her a relieved expression.', stopped: () => undefined, publish: update });
    expect(draw.mock.calls.map(([repair, scope]) => [repair?.candidateImage, scope.scene, scope.editRect])).toEqual([
      [undefined, normalized, local], ['first.png', normalized, narrowed], ['first.png', normalized, narrowed],
    ]);
    expect(draw.mock.calls[2][0].feedback).toContain('Give her a relieved expression.');
    expect(draw.mock.calls[2][0].feedback).toContain('The hand floats over the shoulder with a visible gap.');
    expect(draw.mock.calls[2][0].feedback).toContain('Restore the warm light inside the frame.');
    expect(draw.mock.calls[2][0].feedback).not.toContain('Hide the original hand.');
    expect(update.mock.calls.some(([value]) => value.latest?.attempt === 2 && value.latest.regressed.includes(keep.requirement)
      && value.best?.candidate === 'first.png')).toBe(true);
    expect(completed.progress).toMatchObject({ attempt: 3, reason: 'passed', best: { candidate: 'best.png' } });
  });

  it('retains the starting image when the trial preserves existing checks but makes none of the required changes', async () => {
    const result = await runIllustrationRefinement({ maxAttempts: 1, scene: 'Draft', continuityInstructions: 'Move the lamp.',
      plan: async () => ({ checklist, baselinePassedIds: [checklist[0].id] }),
      draw: async () => ({ candidate: 'unchanged.png' }), review: async () => review('pass', 'fix', 'Move the lamp.'),
      stopped: () => undefined, publish: vi.fn() });
    expect(result.progress).toMatchObject({ reason: 'limit', latest: { attempt: 1, regressed: [] } });
    expect(result.progress.best).toBeUndefined();
  });

  it('keeps the earlier reviewed candidate when a later visual review fails', async () => {
    const draw = vi.fn().mockResolvedValueOnce({ candidate: 'first.png' }).mockResolvedValueOnce({ candidate: 'unchecked.png' });
    const verify = vi.fn().mockResolvedValueOnce(review('pass', 'fix', 'Move the lamp.')).mockRejectedValueOnce(new Error('Review unavailable'));
    const result = await runIllustrationRefinement({ maxAttempts: 3, scene: 'Draft', plan: async () => checklist,
      draw, review: verify, stopped: () => undefined, publish: vi.fn() });
    expect(result.progress).toMatchObject({ reason: 'error', attempt: 2, best: { candidate: 'first.png' } });
    expect(result.progress.attempts).toMatchObject([
      { attempt: 1, candidate: 'first.png', status: 'reviewed', decision: 'eligible' },
      { attempt: 2, candidate: 'unchecked.png', status: 'interrupted', reason: 'error' },
    ]);
    expect(draw).toHaveBeenCalledTimes(2);
  });

  it('publishes each actual render as soon as it returns and retains both rejected outcomes without a best', async () => {
    const publish = vi.fn<(value: RefinementProgress) => void>();
    const draw = vi.fn().mockResolvedValueOnce({ candidate: 'rejected-first.png' }).mockResolvedValueOnce({ candidate: 'rejected-second.png' });
    const firstReview = review('fix', 'pass', 'Restore the striped scarf.');
    const secondReview = review('fix', 'fix');
    const result = await runIllustrationRefinement({ maxAttempts: 2, scene: 'Draft', draw, publish,
      plan: async () => ({ checklist, baselinePassedIds: [checklist[0].id] }),
      review: async (_, attempt) => {
        const first = attempt === 'rejected-first.png';
        const attempts = publish.mock.lastCall?.[0].attempts ?? [];
        expect(attempts[attempts.length - 1]).toMatchObject({ candidate: attempt, status: 'reviewing' });
        return first ? firstReview : secondReview;
      }, stopped: () => undefined,
    });
    expect(result.progress).toMatchObject({ reason: 'limit', attempts: [
      { attempt: 1, candidate: 'rejected-first.png', status: 'reviewed', decision: 'regressed', review: firstReview },
      { attempt: 2, candidate: 'rejected-second.png', status: 'reviewed', decision: 'regressed', review: secondReview },
    ] });
    expect(result.progress.best).toBeUndefined();
    expect(draw).toHaveBeenCalledTimes(2);
  });
});
