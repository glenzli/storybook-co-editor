import { describe, expect, it, vi } from 'vitest';
import { acceptedBaselineRequestQuotes, confirmedSupersededLocks, hasPassedIllustrationBaseline, ILLUSTRATION_BASELINE_ASPECTS,
  planIllustrationContinuity, planIllustrationReview, readIllustrationBaselineAssessment, readIllustrationEditRect, readIllustrationReview,
  reviewIllustrationVariant, runIllustrationRefinement,
  type IllustrationCheck, type RefinementProgress } from './illustrationRefinement';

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

const passingBaseline = () => ({
  change: { status: 'pass' as const, observation: 'The lamp is on the left.' },
  aspects: ILLUSTRATION_BASELINE_ASPECTS.map(aspect => ({ aspect, status: aspect === 'hands' ? 'not_applicable' as const : 'pass' as const,
    observation: aspect === 'hands' ? 'No hands in either image.' : 'Agrees with the reference.' })),
});

describe('pinned illustration review', () => {
  it('requires all eight named aspects, an actual change verdict, and bounded evidence', () => {
    const assessment = passingBaseline();
    expect(readIllustrationBaselineAssessment(assessment)).toEqual(assessment);
    for (const invalid of [
      { ...assessment, aspects: assessment.aspects.slice(1) },
      { ...assessment, aspects: [...assessment.aspects.slice(1), assessment.aspects[1]] },
      { ...assessment, aspects: [...assessment.aspects.slice(1), { aspect: 'color', status: 'pass', observation: 'Unknown facet.' }] },
      { ...assessment, change: { ...assessment.change, status: 'not_applicable' } },
      { ...assessment, change: { ...assessment.change, observation: '🦊'.repeat(251) } },
      { ...assessment, change: { ...assessment.change, observation: ' ' } },
      { ...assessment, change: { ...assessment.change, observation: 'Invalid\0text' } },
    ]) expect(readIllustrationBaselineAssessment(invalid)).toBeUndefined();
  });

  it.each(['missing', 'uncertain', 'hard-uncertain'] as const)('holds the render and sends no repair for %s evidence', async kind => {
    const assessment = passingBaseline();
    const details = { ...review('pass', 'fix', 'Move the lamp.'), ...(kind !== 'missing' && { baselineAssessment: assessment }) };
    if (kind === 'uncertain') Object.assign(assessment.aspects[3], { status: 'uncertain', observation: 'The fingers are indistinct.' });
    if (kind === 'hard-uncertain') Object.assign(details.checks[0], { status: 'uncertain' });
    const draw = vi.fn().mockResolvedValue({ candidate: 'held.png' });
    const { progress } = await runIllustrationRefinement({ pinnedBaseline: true, maxAttempts: 3, scene: 'Pinned scene',
      plan: async () => checklist, draw, review: async () => readIllustrationReview(details, checklist), publish: vi.fn(), stopped: () => undefined });
    expect(draw).toHaveBeenCalledTimes(1);
    expect(progress).toMatchObject({ reason: 'blocked', baselineHold: { reason: kind === 'missing' ? 'missing' : 'uncertain' },
      attempts: [{ candidate: 'held.png', status: 'reviewed', decision: 'unconfirmed' }] });
    expect(hasPassedIllustrationBaseline(progress, 'held.png')).toBe(false);
  });

  it.each([undefined, 'uncertain', 'worse', 'similar'] as const)('uses earlier pixels for comparison and gates later adoption on %s', async verdict => {
    const assessment = passingBaseline();
    const first = { ...review('pass', 'fix', 'Move the lamp.'), baselineAssessment: assessment };
    const second = { ...review('pass', 'pass'), baselineAssessment: assessment,
      ...(verdict && { comparison: { verdict, reason: 'Compared the lighting and silhouette.' } }) };
    const draw = vi.fn().mockResolvedValueOnce({ candidate: 'earlier.png' }).mockResolvedValueOnce({ candidate: 'later.png' });
    const verify = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const { progress } = await runIllustrationRefinement({ pinnedBaseline: true, maxAttempts: 2, scene: 'Pinned scene',
      plan: async () => checklist, draw, review: verify, publish: vi.fn(), stopped: () => undefined });
    expect(verify.mock.calls.map(([, , comparison]) => comparison)).toEqual([undefined, 'earlier.png']);
    const repair = draw.mock.calls[1][0];
    expect(repair.candidateImage).toBeUndefined();
    expect(repair.feedback).toContain(checklist[0].requirement);
    expect(repair.feedback).toContain(checklist[1].requirement);
    expect(progress.attempts).toHaveLength(2);
    expect(hasPassedIllustrationBaseline(progress, 'later.png')).toBe(verdict === 'similar');
    if (verdict === 'similar') expect(progress.best?.candidate).toBe('later.png');
    else {
      expect(progress.best).toBeUndefined();
      expect(progress.preferred?.candidate).toBe('earlier.png');
      expect(progress.baselineHold?.reason).toBe(verdict === 'worse' ? 'comparison' : verdict ?? 'missing');
    }
  });

  it('keeps only confirmed narrow changes grounded in the captured request or clarification', async () => {
    const extra = 'Tie the ribbon.';
    const unchanged = 'The scarf stays striped.';
    const checks: IllustrationCheck[] = [
      { id: 'check-1', required: true, source: 'request', quote: 'Move the lamp.', intent: 'change', requirement: 'Lamp on the left' },
      { id: 'check-2', required: true, source: 'request', quote: 'Use amber glass.', intent: 'change', requirement: 'Amber glass' },
      { id: 'check-3', required: true, source: 'request', quote: 'Model-added words.', intent: 'change', requirement: 'Additional check' },
      { id: 'check-4', required: true, source: 'request', quote: unchanged, intent: 'preserve', requirement: 'Retained scarf' },
      { id: 'check-5', required: false, source: 'request', quote: 'Brighter highlights.', intent: 'change', requirement: 'Optional highlights' },
      { id: 'check-6', required: true, source: 'request', quote: extra, intent: 'change', requirement: 'Twist the ribbon' },
      { id: 'check-7', required: true, source: 'request', quote: extra, requirement: 'Ribbon stays on the lamp' },
      { id: 'check-8', required: true, source: 'request', quote: 'Hang the lamp low.', intent: 'change', requirement: 'Low lamp' },
      { id: 'check-9', required: true, source: 'request', quote: `Move the lamp. ${unchanged}`, intent: 'change', requirement: 'Compound change' },
      { id: 'check-10', required: true, source: 'inferred', quote: 'Paint the wall green.', intent: 'change', requirement: 'Green wall' },
      { id: 'check-11', required: true, source: 'request', quote: 'Move the lamp.', intent: 'change', requirement: 'Left of the bridge' },
    ];
    const result = { checks: checks.map(check => ({ id: check.id, status: 'pass', observation: 'Checked on the output.' })),
      baselineAssessment: passingBaseline() };
    const { progress } = await runIllustrationRefinement({ pinnedBaseline: true, maxAttempts: 2, scene: 'Pinned scene',
      plan: async () => ({ checklist: checks, baselinePassedIds: ['check-8'] }),
      draw: async () => ({ candidate: 'approved.png' }), review: async () => readIllustrationReview(result, checks),
      publish: vi.fn(), stopped: () => undefined });
    const input = { explicitUserInstructions: `Move the lamp. ${unchanged} ${extra} Brighter highlights. Hang the lamp low. Paint the wall green.`,
      explicitUserClarification: 'Use amber glass.' };
    expect(acceptedBaselineRequestQuotes(progress, 'approved.png', input)).toEqual(['Move the lamp.', 'Use amber glass.']);
    expect(acceptedBaselineRequestQuotes(progress, 'anything-else.png', input)).toEqual([]);
  });
});

describe('disjoint illustration edits', () => {
  const localEdits = [
    { rect: { x: .125, y: .125, width: .125, height: .125 }, instruction: 'Turn the hat blue.' },
    { rect: { x: .75, y: .75, width: .125, height: .125 }, instruction: 'Remove the satchel.' },
  ];
  const editRects = localEdits.map(edit => edit.rect);
  const checks = checklist.map((check, index) => ({ ...check, dimension: 'structure' as const, source: 'request' as const,
    quote: localEdits[index].instruction, intent: 'change' as const }));
  const prepared = { checks, continuityPlan: { scene: request.scene, baselinePassedIds: [], editStrategy: 'local', localEdits } };
  const protectedRequest = { ...request, protectUnchangedAreas: true };

  it('accepts and returns exact long narrow crop and edge-to-edge geometry within the 25% budget', async () => {
    const tall = { x: .14, y: .04, width: .22, height: .9 };
    const toBottom = { x: .25, y: 0, width: .25, height: 1 };
    const toRight = { x: 0, y: .25, width: 1, height: .25 };
    const reply = (editRect: typeof tall) => ({ ...prepared, continuityPlan: { ...prepared.continuityPlan, localEdits: undefined, editRect } });
    for (const rect of [tall, toBottom, toRight]) {
      transport.invoke.mockReset().mockResolvedValueOnce(reply(rect));
      await expect(planIllustrationContinuity(protectedRequest)).resolves.toMatchObject({ editStrategy: 'local', editRect: rect });
      expect(readIllustrationEditRect(rect)).toEqual(rect);
    }
    expect(readIllustrationEditRect({ ...tall, width: .4 })).toBeUndefined();
  });

  it('pauses an otherwise valid protected layout over the area budget and still rejects malformed geometry', async () => {
    const overBudget = { x: .14, y: .04, width: .4, height: .9 };
    const single = { ...prepared.continuityPlan, localEdits: undefined, editRect: overBudget };
    const split = [{ ...localEdits[0], rect: overBudget }, localEdits[1]];
    transport.invoke.mockReset().mockResolvedValueOnce({ ...prepared, continuityPlan: single });
    const draw = vi.fn();
    const verify = vi.fn();
    const { progress } = await runIllustrationRefinement({ maxAttempts: 3, scene: request.scene, continuityInstructions: request.instructions,
      plan: () => planIllustrationContinuity(protectedRequest), draw, review: verify, publish: vi.fn(), stopped: () => undefined });
    expect(progress).toMatchObject({ reason: 'blocked', attempt: 0, editScope: 'hold', attempts: [] });
    expect(draw).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();

    transport.invoke.mockResolvedValueOnce({ ...prepared, continuityPlan: { ...prepared.continuityPlan, localEdits: split } });
    await expect(planIllustrationContinuity(protectedRequest)).resolves.toMatchObject({ editStrategy: 'hold' });
    for (const continuityPlan of [
      { ...single, editRect: { ...overBudget, y: .2 } },
      { ...prepared.continuityPlan, localEdits: [split[0], { ...split[1], rect: { ...split[1].rect, x: .5 } }] },
    ]) {
      transport.invoke.mockResolvedValueOnce({ ...prepared, continuityPlan }).mockResolvedValueOnce({ ...prepared, continuityPlan });
      await expect(planIllustrationContinuity(protectedRequest)).rejects.toThrow('STUDIO_ILLUSTRATION_CHECK_INVALID_REPLY');
      await expect(planIllustrationContinuity(request)).rejects.toThrow('STUDIO_ILLUSTRATION_CHECK_INVALID_REPLY');
    }
    for (const continuityPlan of [single, { ...prepared.continuityPlan, localEdits: split }]) {
      transport.invoke.mockResolvedValueOnce({ ...prepared, continuityPlan });
      const redraw = await planIllustrationContinuity(request);
      expect(redraw.editStrategy).toBe('full');
      expect(redraw).not.toHaveProperty('editRect');
      expect(redraw).not.toHaveProperty('localEdits');
    }
  });

  it('accepts the exact ordered patches and preserves intent only on quoted request checks', async () => {
    transport.invoke.mockReset().mockResolvedValueOnce({ ...prepared, checks: [checks[0], { ...checks[1], source: 'scene' }] });
    const plan = await planIllustrationContinuity(protectedRequest);
    expect(plan).toMatchObject({ editStrategy: 'local', localEdits });
    expect(plan.checklist).toEqual([checks[0], { ...checklist[1], dimension: 'structure', source: 'scene' }]);
  });

  it.each(['x', 'y'] as const)('distinguishes touching and overlapping decimal patches on %s', async axis => {
    const adjacent = [
      { ...localEdits[0], rect: { x: .1, y: .1, width: .2, height: .2 } },
      { ...localEdits[1], rect: { x: .2, y: .2, width: .2, height: .2, [axis]: .3 } },
    ];
    const reply = (localEdits: typeof adjacent) => ({ ...prepared, continuityPlan: { ...prepared.continuityPlan, localEdits } });
    transport.invoke.mockReset().mockResolvedValueOnce(reply(adjacent)).mockResolvedValueOnce(reply([...adjacent].reverse()));
    await expect(planIllustrationContinuity(protectedRequest)).resolves.toMatchObject({ localEdits: adjacent });
    await expect(planIllustrationContinuity(protectedRequest)).resolves.toMatchObject({ localEdits: [...adjacent].reverse() });

    const overlapping = [adjacent[0], { ...adjacent[1], rect: { ...adjacent[1].rect, [axis]: .2999 } }];
    transport.invoke.mockResolvedValueOnce(reply(overlapping));
    await expect(planIllustrationContinuity(request)).rejects.toThrow('STUDIO_ILLUSTRATION_CHECK_INVALID_REPLY');
  });

  it('rejects ambiguous, unbounded, and overlapping scopes', async () => {
    transport.invoke.mockReset();
    const overlapping = [{ ...localEdits[0] }, { ...localEdits[1], rect: { ...localEdits[0].rect, x: .2 } }];
    for (const plan of [
      { localEdits: overlapping }, { localEdits: [localEdits[0]] }, { localEdits: [...localEdits, { ...localEdits[0], instruction: '' }] },
      { localEdits: [localEdits[0], { ...localEdits[1], instruction: '🦊'.repeat(251) }] },
      { localEdits: [localEdits[0], { ...localEdits[1], rect: { ...localEdits[1].rect, width: .7 } }] },
      { localEdits: null }, { editStrategy: 'full' }, { editStrategy: 'hold' }, { editStrategy: 'sixty' }, { editRect: localEdits[0].rect },
    ]) {
      transport.invoke.mockResolvedValueOnce({ ...prepared, continuityPlan: { ...prepared.continuityPlan, ...plan } });
      await expect(planIllustrationContinuity(request)).rejects.toThrow('STUDIO_ILLUSTRATION_CHECK_INVALID_REPLY');
    }
    transport.invoke.mockResolvedValueOnce(prepared);
    await expect(planIllustrationContinuity({ ...request, draftImage: undefined, originalImage: undefined }))
      .rejects.toThrow('STUDIO_ILLUSTRATION_CHECK_INVALID_REPLY');
  });

  it('keeps the current illustration when native planning cannot locate the requested edits', async () => {
    transport.invoke.mockReset().mockResolvedValueOnce({ ...prepared,
      continuityPlan: { ...prepared.continuityPlan, editStrategy: 'hold', localEdits: undefined } });
    const draw = vi.fn();
    const verify = vi.fn();
    const { progress } = await runIllustrationRefinement({ maxAttempts: 3, scene: request.scene, continuityInstructions: request.instructions,
      plan: () => planIllustrationContinuity(request), draw, review: verify, publish: vi.fn(), stopped: () => undefined });
    expect(draw).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
    expect(progress).toMatchObject({ reason: 'blocked', attempt: 0, editScope: 'hold', attempts: [] });
    expect(progress.best).toBeUndefined();
  });

  it.each(['pass', 'fix', 'uncertain', 'worse', 'missing'] as const)('reviews one candidate and gates eligibility on whole-image evidence of %s', async outcome => {
    const draw = vi.fn().mockResolvedValue({ candidate: 'combined.png', editRects });
    const comparison = outcome === 'missing' ? undefined : outcome === 'worse' ? { verdict: outcome, reason: 'The seams are conspicuous.' }
      : { verdict: 'similar', reason: 'The inspected areas blend with the surrounding artwork.' };
    const verify = vi.fn().mockResolvedValue({ checks: checks.map((check, index) => ({ id: check.id, dimension: check.dimension,
      status: index === 1 && (outcome === 'fix' || outcome === 'uncertain') ? outcome : 'pass', observation: 'Examined the whole candidate.' })),
      repairPrompt: 'Repair the missing detail.', comparison });
    const { progress } = await runIllustrationRefinement({ maxAttempts: 4, scene: request.scene, continuityInstructions: request.instructions,
      plan: async () => ({ checklist: checks, editStrategy: 'local', localEdits }), draw, review: verify,
      publish: vi.fn(), stopped: () => undefined });
    expect(draw).toHaveBeenCalledExactlyOnceWith(undefined, { scene: request.scene, editRect: undefined, localEdits });
    expect(verify).toHaveBeenCalledExactlyOnceWith(checks, 'combined.png', undefined);
    expect(progress).toMatchObject({ editScope: 'split', reason: outcome === 'pass' ? 'passed' : 'blocked', attempts: [{ editRects }] });
    expect(progress.best?.candidate).toBe(outcome === 'pass' ? 'combined.png' : undefined);
  });

  it('requires native whole-image confirmation even when the pinned comparison and every checklist item passed', async () => {
    const review = { checks: checks.map(({ id, dimension }) => ({ id, dimension, status: 'pass' as const, observation: 'Checked.' })),
      baselineAssessment: passingBaseline() };
    const draw = vi.fn().mockResolvedValue({ candidate: 'combined.png', editRects });
    const { progress } = await runIllustrationRefinement({ pinnedBaseline: true, maxAttempts: 3, scene: request.scene,
      continuityInstructions: request.instructions, plan: async () => ({ checklist: checks, editStrategy: 'local', localEdits }),
      draw, review: async () => review, publish: vi.fn(), stopped: () => undefined });
    expect(draw).toHaveBeenCalledTimes(1);
    expect(progress).toMatchObject({ reason: 'blocked', baselineHold: { reason: 'missing' }, attempts: [{ decision: 'unconfirmed' }] });
    const candidate = { candidate: 'combined.png', editRects, review, attempt: 1 };
    const incomplete: RefinementProgress = { ...progress, reason: 'passed', best: candidate };
    expect(hasPassedIllustrationBaseline(incomplete, candidate.candidate)).toBe(false);
  });
});

it('sends a frozen review plan and presents the exact new image and explicit visual reference to the reviewer', async () => {
  transport.invoke.mockReset();
  transport.invoke.mockResolvedValueOnce({ checks: checklist }).mockResolvedValueOnce(review('pass', 'fix', 'Move the lamp.'));
  const { checklist: planned } = await planIllustrationReview(request, ['visual-ref.png']);
  await expect(reviewIllustrationVariant({ ...request, requestId: 'review' }, planned, 'new.png', ['visual-ref.png']))
    .resolves.toMatchObject({ repairPrompt: 'Move the lamp.' });
  expect(transport.invoke.mock.calls).toEqual([
    ['storyboard_check_illustration', { request: { ...request, mode: 'plan', referenceImages: ['visual-ref.png'] } }],
    ['storyboard_check_illustration', { request: { ...request, requestId: 'review', mode: 'review', checklist, candidateImage: 'new.png', referenceImages: ['visual-ref.png'] } }],
  ]);
  const comparison = { verdict: 'worse', reason: 'The lettering and scarf edges are less clear.' };
  transport.invoke.mockResolvedValueOnce({ ...review('pass', 'pass'), comparison });
  await expect(reviewIllustrationVariant(request, planned, 'second.png', ['visual-ref.png'], 'new.png')).resolves.toMatchObject({ comparison });
  expect(transport.invoke).toHaveBeenLastCalledWith('storyboard_check_illustration', { request: { ...request, mode: 'review',
    checklist, candidateImage: 'second.png', comparisonImage: 'new.png', referenceImages: ['visual-ref.png'] } });
  transport.invoke.mockResolvedValueOnce({ checks: [review('pass', 'fix').checks[0], review('fix', 'pass').checks[0]] });
  await expect(reviewIllustrationVariant(request, planned, 'new.png')).rejects.toThrow('STUDIO_ILLUSTRATION_CHECK_INVALID_REPLY');
});

it('retains exact current quotes and admits supersession only with a grounded required replacement', async () => {
  const quote = 'keep the black cat';
  const origin = { ...request, explicitUserInstructions: '  Keep the bridge and ', explicitUserClarification: `${quote}.  ` };
  const checks: IllustrationCheck[] = [
    { ...checklist[0], requirement: 'The cat is black.', source: 'request', quote },
    { ...checklist[1], required: false, source: 'scene' },
  ];
  const superseded = { lock: 'Keep the white cat.', quote };
  transport.invoke.mockReset().mockResolvedValueOnce({ checks: [checks[0], { ...checks[1], quote: 'Imagined attribution' }],
    supersededLocks: [superseded, { ...superseded, lock: 'Bridge silhouette', quote: `and ${quote}` },
      { ...superseded, lock: 'Generated hint', quote: 'Keep the existing cat.' }, superseded] });
  await expect(planIllustrationReview(origin)).resolves.toEqual({ checklist: checks, supersededLocks: [superseded] });
  expect(transport.invoke).toHaveBeenCalledWith('storyboard_check_illustration', { request: { ...origin, mode: 'plan' } });
});

it('never retires a lock on the strength of a passing sibling with the same compound quote', async () => {
  const quote = 'Stand up and clean the window.';
  const checks = checklist.map((item, index) => ({
    ...item, source: 'request' as const, quote, requirement: index ? 'Clean the window' : 'Stand up',
  }));
  const supersededLocks = [{ lock: 'Stay seated.', quote }];
  const observations = readIllustrationReview(review('fix', 'pass'), checks);
  transport.invoke.mockReset().mockResolvedValueOnce({ checks, supersededLocks });
  await expect(planIllustrationReview({ ...request, explicitUserInstructions: quote })).resolves.toEqual({ checklist: checks });
  expect(confirmedSupersededLocks({
    phase: 'finished', attempt: 1, checklist: checks, supersededLocks, best: { candidate: 'new.png', attempt: 1, review: observations },
  })).toEqual([]);
});

it('keeps a bounded standalone scene with positive structural evidence and passing hard structural checks', () => {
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
  const advisoryChecks = checklist.map(item => ({ ...item, required: false }));
  expect(readIllustrationReview({ ...review('pass', 'fix'), adoptableScene: scene }, advisoryChecks).adoptableScene).toBe(scene);
  expect(readIllustrationReview({ ...review('fix', 'fix'), adoptableScene: scene }, advisoryChecks).adoptableScene).toBeUndefined();
});

it('accepts old review responses and discards an invalid comparison without losing checklist observations', () => {
  const report = review('pass', 'fix');
  for (const comparison of [undefined, null, 'better', { verdict: 'unrecognized', reason: 'Still clear.' },
    { verdict: 'better', reason: ' ' }, { verdict: 'better', reason: '🌙'.repeat(251) }, { verdict: 'worse', reason: 'x\0y' }]) {
    const parsed = readIllustrationReview({ ...report, comparison }, checklist);
    expect(parsed.checks).toEqual(report.checks);
    expect(parsed.comparison).toBeUndefined();
  }
  expect(readIllustrationReview({ ...report, comparison: { verdict: 'better', reason: ' Clearer edges. ' } }, checklist).comparison)
    .toEqual({ verdict: 'better', reason: 'Clearer edges.' });
});

describe('bounded automatic refinement', () => {
  it('stops after the first image when every required check passes', async () => {
    const phases: [string, number][] = [];
    const draw = vi.fn().mockResolvedValue({ candidate: 'first.png', generationScene: 'Draft' });
    const verify = vi.fn().mockResolvedValue(review('pass', 'pass'));
    const result = await runIllustrationRefinement({ maxAttempts: 5, scene: 'Draft', plan: async () => checklist, draw,
      review: verify, stopped: () => undefined,
      publish: value => { phases.push([value.phase, value.attempt]); } });
    expect(phases).toEqual([['planning', 0], ['drawing', 1], ['reviewing', 1], ['reviewing', 1]]);
    expect(draw).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledExactlyOnceWith(checklist, 'first.png', undefined);
    expect(result.progress).toMatchObject({ phase: 'finished', reason: 'passed', attempt: 1, best: { candidate: 'first.png' } });
    expect(result.progress.attempts).toMatchObject([{ attempt: 1, candidate: 'first.png', status: 'reviewed', decision: 'eligible' }]);
  });

  it('adopts a review with all-advisory checks without using the suggested repair', async () => {
    const advisory = checklist.map(item => ({ ...item, required: false, source: 'inferred' as const }));
    const draw = vi.fn().mockResolvedValue({ candidate: 'first.png' });
    const verify = vi.fn().mockResolvedValue(review('fix', 'fix', 'Change both details.'));
    const { progress } = await runIllustrationRefinement({ maxAttempts: 5, scene: 'Draft', plan: async () => advisory,
      draw, review: verify, stopped: () => undefined, publish: vi.fn() });
    expect(draw).toHaveBeenCalledTimes(1);
    expect(progress).toMatchObject({ reason: 'passed', best: { candidate: 'first.png' }, latest: { regressed: [] } });
  });

  it('keeps a hard-uncertain result available for manual choice and skips an advisory repair', async () => {
    const checks = [{ ...checklist[0], source: 'locked' as const }, { ...checklist[1], required: false, source: 'reference' as const }];
    const assessment = review('pass', 'fix', 'Move the lamp and unfold the scarf.');
    const draw = vi.fn().mockResolvedValue({ candidate: 'first.png' });
    const verify = vi.fn().mockResolvedValue({ ...assessment,
      checks: [{ ...assessment.checks[0], status: 'uncertain', observation: 'The scarf is partly obscured.' }, assessment.checks[1]] });
    const { progress } = await runIllustrationRefinement({ maxAttempts: 5, scene: 'Draft',
      plan: async () => ({ checklist: checks, baselinePassedIds: [checks[0].id] }), draw, review: verify,
      stopped: () => undefined, publish: vi.fn() });
    expect(draw).toHaveBeenCalledTimes(1);
    expect(progress.best).toBeUndefined();
    expect(progress).toMatchObject({ reason: 'blocked', preferred: { candidate: 'first.png' }, latest: { regressed: [] },
      attempts: [{ decision: 'unconfirmed', regressed: [] }] });
  });

  it('repairs a failed deliberate lock without recommending the candidate or alleging a proven baseline loss', async () => {
    const checks = [{ ...checklist[0], source: 'locked' as const }, { ...checklist[1], source: 'request' as const }];
    const draw = vi.fn().mockResolvedValueOnce({ candidate: 'first.png' }).mockResolvedValueOnce({ candidate: 'second.png' });
    const fix = review('fix', 'pass', 'Restore the striped scarf.');
    const verify = vi.fn().mockResolvedValueOnce(fix).mockResolvedValueOnce({
      ...review('pass', 'pass'), comparison: { verdict: 'similar', reason: 'Comparable linework and framing.' },
    });
    const publish = vi.fn<(value: RefinementProgress) => void>();
    const { progress } = await runIllustrationRefinement({ maxAttempts: 2, scene: 'Draft', continuityInstructions: 'Move the lamp.',
      plan: async () => ({ checklist: checks, baselinePassedIds: [] }), draw, review: verify, publish, stopped: () => undefined });
    expect(publish.mock.calls.find(([value]) => value.latest?.attempt === 1)?.[0]).toMatchObject({
      preferred: { candidate: 'first.png' }, latest: { regressed: [] }, attempts: [{ decision: 'not-better' }],
    });
    expect(draw.mock.calls[1][0]).toMatchObject({ feedback: expect.stringContaining('Restore the striped scarf.') });
    expect(progress).toMatchObject({ reason: 'passed', best: { candidate: 'second.png' } });
  });

  it('builds mandatory repair details from exact request quotes even when a checklist paraphrase adds specifics', async () => {
    const checks = [
      { ...checklist[0], source: 'request' as const, quote: 'Keep the scarf', requirement: 'Keep the wide wool scarf' },
      { ...checklist[1], source: 'request' as const, quote: 'Move the lamp left', requirement: 'Put the tall blue lamp on the left' },
    ];
    const draw = vi.fn().mockResolvedValueOnce({ candidate: 'first.png' }).mockResolvedValueOnce({ candidate: 'second.png' });
    const verify = vi.fn().mockResolvedValueOnce(review('pass', 'fix', 'Adjust the lamp position.')).mockResolvedValueOnce({
      ...review('pass', 'pass'), comparison: { verdict: 'better', reason: 'The lamp is now in its intended position.' },
    });
    await runIllustrationRefinement({ maxAttempts: 2, scene: 'Draft', plan: async () => checks,
      draw, review: verify, stopped: () => undefined, publish: vi.fn() });
    expect(draw.mock.calls[1][0].feedback).toContain('Unmet requirements:\n- Move the lamp left');
    expect(draw.mock.calls[1][0].feedback).toContain('Keep these requirements satisfied:\n- Keep the scarf');
    expect(draw.mock.calls[1][0].feedback).not.toMatch(/wide wool|tall blue/);
  });

  it.each([
    { verdict: 'worse', reason: 'The subject is flattened and the scarf looks muddy.' },
    { verdict: 'uncertain', reason: 'The lettering is too small to compare reliably.' },
    undefined,
  ])('keeps the first image when an all-pass later review has comparison %j', async comparison => {
    const draw = vi.fn().mockResolvedValueOnce({ candidate: 'first.png' }).mockResolvedValueOnce({ candidate: 'second.png' });
    const verify = vi.fn().mockResolvedValueOnce(review('pass', 'fix', 'Move the lamp.'))
      .mockResolvedValueOnce({ ...review('pass', 'pass'), comparison });
    const { progress } = await runIllustrationRefinement({ maxAttempts: 2, scene: 'Draft', plan: async () => checklist,
      draw, review: verify, stopped: () => undefined, publish: vi.fn() });
    expect(verify.mock.calls).toEqual([[checklist, 'first.png', undefined], [checklist, 'second.png', 'first.png']]);
    expect(progress).toMatchObject({ reason: 'limit', best: { candidate: 'first.png' }, attempts: [
      { attempt: 1, decision: 'eligible' }, { attempt: 2, decision: 'not-better' },
    ] });
  });

  it.each([
    ['similar', 'first.png'],
    ['better', 'second.png'],
  ] as const)('retains optional-only gains only when the whole render is %s', async (verdict, candidate) => {
    const optional = { id: 'check-3', requirement: 'Show one spark.', required: false };
    const checks = [...checklist, optional];
    const first = review('pass', 'fix', 'Move the lamp.');
    const draw = vi.fn().mockResolvedValueOnce({ candidate: 'first.png' }).mockResolvedValueOnce({ candidate: 'second.png' });
    const verify = vi.fn().mockResolvedValueOnce({ ...first, checks: [...first.checks, { id: optional.id, status: 'fix', observation: 'No spark.' }] })
      .mockResolvedValueOnce({ ...first, checks: [...first.checks, { id: optional.id, status: 'pass', observation: 'One spark.' }],
        comparison: { verdict, reason: verdict === 'better' ? 'The linework is more legible.' : 'The linework and framing match.' } });
    const { progress } = await runIllustrationRefinement({ maxAttempts: 2, scene: 'Draft', plan: async () => checks,
      draw, review: verify, stopped: () => undefined, publish: vi.fn() });
    expect(progress.best?.candidate).toBe(candidate);
  });

  it('keeps earlier hard passes and starts a later attempt from the highest-quality retained image', async () => {
    const draw = vi.fn().mockResolvedValueOnce({ candidate: 'first.png', generationScene: 'Draft' })
      .mockResolvedValueOnce({ candidate: 'regression.png', generationScene: 'Regressed draft' })
      .mockResolvedValueOnce({ candidate: 'best.png', generationScene: 'Improved draft' });
    const verify = vi.fn().mockResolvedValueOnce(review('pass', 'fix', 'Move the lamp.'))
      .mockResolvedValueOnce({ ...review('fix', 'pass', 'Replace the scarf.'), comparison: { verdict: 'better', reason: 'The colors are richer.' } })
      .mockResolvedValueOnce({ ...review('pass', 'pass'), comparison: { verdict: 'similar', reason: 'The color and composition match.' } });
    const progress = vi.fn<(value: RefinementProgress) => void>();
    const result = await runIllustrationRefinement({ maxAttempts: 3, scene: 'Draft', plan: async () => checklist,
      draw, review: verify, stopped: () => undefined, publish: progress });
    expect(draw.mock.calls.map(([repair]) => repair?.candidateImage)).toEqual([undefined, 'first.png', 'first.png']);
    expect(verify.mock.calls.map(([, candidate, retained]) => [candidate, retained])).toEqual([
      ['first.png', undefined], ['regression.png', 'first.png'], ['best.png', 'first.png'],
    ]);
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

  it('uses the eligible image and its repair plan after a visually worse all-pass trial', async () => {
    const draw = vi.fn().mockResolvedValueOnce({ candidate: 'first.png' }).mockResolvedValueOnce({ candidate: 'worse.png' })
      .mockResolvedValueOnce({ candidate: 'best.png' });
    const reason = 'The stronger shadows made the face difficult to read.';
    const verify = vi.fn().mockResolvedValueOnce(review('pass', 'fix', 'Move the lamp.'))
      .mockResolvedValueOnce({ ...review('pass', 'pass'), comparison: { verdict: 'worse', reason } })
      .mockResolvedValueOnce({ ...review('pass', 'pass'), comparison: { verdict: 'better', reason: 'The face and lamp are both clearer.' } });
    const { progress } = await runIllustrationRefinement({ maxAttempts: 3, scene: 'Draft', plan: async () => checklist,
      draw, review: verify, stopped: () => undefined, publish: vi.fn() });
    expect(draw.mock.calls[2][0]).toMatchObject({ candidateImage: 'first.png', feedback: expect.stringContaining(reason) });
    expect(draw.mock.calls[2][0].feedback).toContain('Move the lamp.');
    expect(verify.mock.calls[2]).toEqual([checklist, 'best.png', 'first.png']);
    expect(progress).toMatchObject({ reason: 'passed', best: { candidate: 'best.png' } });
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
      .mockResolvedValueOnce({ checks: [check(keep, 'fix', 'The hand floats over the shoulder with a visible gap.'),
        check(expression, 'pass'), check(lighting, 'pass')], repairPrompt: 'Hide the original hand.' })
      .mockResolvedValueOnce({ checks: [check(keep, 'pass'), check(expression, 'pass'), check(lighting, 'pass')],
        comparison: { verdict: 'better', reason: 'The quilt lighting is natural and the touch is clear.' } });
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
    const secondReview = { ...review('fix', 'fix'), comparison: { verdict: 'worse' as const, reason: 'The scarf and lamp are both less legible.' } };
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
    expect(result.progress.preferred).toMatchObject({ attempt: 1, candidate: 'rejected-first.png' });
    expect(draw).toHaveBeenCalledTimes(2);
  });

  it('compares against a rejected render without using its pixels or its incidental passed checks for the next repair', async () => {
    const newRequirement = { id: 'check-3', requirement: 'Give the lantern a blue flame', required: true };
    const checks = [...checklist, newRequirement];
    const first = review('fix', 'pass', 'Restore the scarf.');
    const second = review('pass', 'fix');
    const draw = vi.fn().mockResolvedValueOnce({ candidate: 'rejected.png' }).mockResolvedValueOnce({ candidate: 'eligible.png' });
    const verify = vi.fn().mockResolvedValueOnce({ ...first, checks: [...first.checks, { id: newRequirement.id, status: 'fix', observation: 'White flame.' }] })
      .mockResolvedValueOnce({ ...second, checks: [...second.checks, { id: newRequirement.id, status: 'pass', observation: 'Visible blue flame.' }],
        comparison: { verdict: 'similar', reason: 'The visual finish is comparable despite different details.' } });
    const { progress } = await runIllustrationRefinement({ maxAttempts: 2, scene: 'Draft', continuityInstructions: 'Change the flame.',
      plan: async () => ({ checklist: checks, baselinePassedIds: [checklist[0].id], editRect: { x: .1, y: .1, width: .2, height: .2 } }),
      draw, review: verify, stopped: () => undefined, publish: vi.fn() });
    expect(draw.mock.calls[1][0].candidateImage).toBeUndefined();
    expect(draw.mock.calls[1][0].feedback).not.toContain(checklist[1].requirement);
    expect(verify.mock.calls[1]).toEqual([checks, 'eligible.png', 'rejected.png']);
    expect(progress.best).toMatchObject({ attempt: 2, candidate: 'eligible.png' });
  });
});
