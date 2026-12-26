import type { TFunction } from 'i18next';
import { describe, expect, it } from 'vitest';
import type { ProjectState } from '../../project/model';
import type { StudioAction, StudioContext, StudioTarget } from '../../storyboard/contract';
import { resolveStudioModel } from './studioModels';
import {
  boundedExplicitUserInstructions, buildManualPagination, buildPaginationIntent, readPageFeedbackPlan, readStudioChatResult, sameStudioRevision, splitStudioChatActions,
  storyIllustrationReferences, studioComposerUserInstructions, updateStudioComposerSource,
} from './studioRequests';

describe('manual storyboard pagination', () => {
  it('uses the existing script grammar for bilingual tags and preserves the caption order', () => {
    expect(buildManualPagination('[封面]\nRiver story\n[作者]\nLian\n[Title]\nA River Journey\n[1]\n一盏灯。\n[2]\n一座桥。')).toEqual({
      type: 'paginate', cover: 'River story', author: 'Lian', title: 'A River Journey',
      pages: [{ text: '一盏灯。', scene: '' }, { text: '一座桥。', scene: '' }],
    });
  });

  it('keeps the current title when a manually tagged manuscript omits it and respects an explicit title block', () => {
    const source = '[Cover]\nNew book\n[1]\nFirst body';
    expect(buildManualPagination(source, '')?.title).toBe('');
    expect(buildManualPagination(source, 'Current title')?.title).toBe('Current title');
    expect(buildManualPagination(source)?.title).toBeNull();
    expect(buildManualPagination('[Cover]\nNew book\n[Title]\nRevised title\n[1]\nFirst body', 'Current title')?.title).toBe('Revised title');
  });

  it('groups secondary slots with their main body page in a pagination proposal', () => {
    const source = '[Cover]\nTitle\n[1]\nFirst\n[1.2]\nAside\n[1.3]\nOther\n[2]\nSecond';
    expect(buildManualPagination(source)?.pages).toEqual([
      { text: 'First', scene: '' }, { text: 'Second', scene: '' },
    ]);
    expect(buildManualPagination(source + '\n[01.2]\nDuplicate')).toBeNull();
  });

  it.for([
    '[Cover]\nA\n[封面]\nB\n[1]\nStory',
    '[Title]\nA\n[扉页]\nB\n[1]\nStory',
    '[作者]\nA\n[Author]\nB\n[1]\nStory',
    '[1]\nA\n[1]\nB',
    '[1]\nA\n[3]\nB',
    'Unstructured source before the tagged pages\n[1]\nStory',
  ])('rejects scripts that would silently lose material: %s', (script) => {
    expect(buildManualPagination(script)).toBeNull();
  });
});

it('pairs revision instructions with the original manuscript and reviewed draft', () => {
  const t = ((key: string) => key) as TFunction;
  const source = '小鹞在树上等到黄昏。';
  const proposal = buildManualPagination('[Cover]\n小鹞\n[1]\n小鹞等到黄昏。')!;
  expect(buildPaginationIntent(t, source, '')).toEqual({
    message: 'studio.paginatePrompt', source, proposal: undefined, userLabel: 'studio.paginate',
  });
  expect(buildPaginationIntent(t, source, '  保留原文，分成 8 页。  ', proposal)).toEqual({
    message: 'studio.revisePrompt\n\n保留原文，分成 8 页。', source, proposal, userLabel: '保留原文，分成 8 页。',
  });
});

it('retains the whole verbatim user text only within the UTF-16 limit', () => {
  const text = '  别添字。\ncafe\u0301 🪶  ';
  const atLimit = '🪶'.repeat(8_000);
  expect(boundedExplicitUserInstructions(text)).toBe(text);
  expect(boundedExplicitUserInstructions(atLimit)).toBe(atLimit);
  for (const invalid of [`${atLimit}x`, 'a\uD800', 'NUL\0byte', ' \n ']) {
    expect(boundedExplicitUserInstructions(invalid)).toBeUndefined();
  }
});

it('keeps only the exact user-added suffix beside an intact app prefill', () => {
  const text = 'Generate the scene.';
  const source = { kind: 'prefilled' as const, text };
  const suffix = ' \n太阳抬高一点 🪶。  ';
  const draft = text + suffix;
  expect(studioComposerUserInstructions(text, source)).toBeUndefined();
  expect(studioComposerUserInstructions(draft, updateStudioComposerSource(source, draft,
    { inputType: 'insertFromPaste', data: suffix }))).toBe(suffix);

  const mixed = updateStudioComposerSource(source, `Revise the scene.${suffix}`, { inputType: 'insertText', data: 'Revise' });
  expect(studioComposerUserInstructions(draft, updateStudioComposerSource(mixed, draft,
    { inputType: 'insertText', data: 'Generate' }))).toBeUndefined();

  const replacement = '  保留🪶。  ';
  const replaced = updateStudioComposerSource(mixed, replacement, { inputType: 'insertFromPaste', data: replacement });
  expect(studioComposerUserInstructions(replacement, replaced)).toBe(replacement);
  const restored = updateStudioComposerSource(replaced, draft, { inputType: 'historyUndo', data: null });
  expect(studioComposerUserInstructions(draft, restored)).toBeUndefined();

  const cleared = updateStudioComposerSource(restored, '');
  expect(studioComposerUserInstructions(replacement, updateStudioComposerSource(cleared, replacement))).toBe(replacement);
});

it('passes up to six distinct style images and an approved continuity image with or without character cards', () => {
  const styles = Array.from({ length: 6 }, (_, index) => `style-ref-${String(index).repeat(64)}.png`);
  const project: ProjectState = {
    project_name: 'Book', last_modified: 'initial', canvas_width: 320, canvas_height: 240,
    visible_images: ['previous.png', 'blank://story-planned', 'current.png'], trashed_images: [],
    storyboard: { page_ids: [], scenes: {}, source: '', style: '', references: ['current.png', styles[0], ...styles] },
  };
  expect(storyIllustrationReferences(project, 2, 'current.png')).toEqual({ references: [...styles, 'previous.png'], characters: [] });
  const character = { id: 'fox', name: 'Fox', description: 'A red scarf', reference: `style-ref-${'a'.repeat(64)}.png` };
  const withCharacters = { ...project, storyboard: { ...project.storyboard!, characters: [character] } };
  expect(storyIllustrationReferences(withCharacters, 2, 'current.png')).toEqual({
    references: [...styles, 'previous.png'], characters: [character],
  });
});

it('uses the first body artwork as continuity for an unillustrated second body page', () => {
  const character = { id: 'child', name: 'Mika', description: 'Red sweater' };
  const project: ProjectState = {
    project_name: 'Breakfast', last_modified: 'initial', canvas_width: 320, canvas_height: 240,
    visible_images: ['cover.png', 'title.png', 'first-body.png', 'blank://story-planned'], trashed_images: [],
    storyboard: { page_ids: ['cover', 'title', 'page-1', 'page-2'], scenes: {}, source: '', style: '',
      references: ['watercolor.png'], characters: [character] },
  };
  expect(storyIllustrationReferences(project, 3)).toEqual({
    references: ['watercolor.png', 'first-body.png'], characters: [character],
  });
});

it('stages the scene edit for the illustrated page and keeps other editor changes independent', () => {
  const actions: StudioAction[] = [
    { type: 'edit', pageId: 'bridge', scene: 'Fog', text: 'Text about the bridge.', offsetY: 42 },
    { type: 'edit', pageId: 'lamp', scene: 'A lit lantern' },
    { type: 'style', style: 'Ink wash' },
    { type: 'illustrate', pageId: 'bridge', instructions: 'Make the bridge farther away.' },
    { type: 'edit', pageId: 'bridge', scene: '' },
  ];
  expect(splitStudioChatActions(actions)).toEqual({
    requests: [{ ...actions[3], review: true, proposedScene: '' }],
    edits: [
      { type: 'edit', pageId: 'bridge', text: 'Text about the bridge.', offsetY: 42 },
      actions[1], actions[2],
    ],
  });
  expect(actions[0]).toHaveProperty('scene', 'Fog');
  expect(actions[3]).not.toHaveProperty('proposedScene');
});

it.for([undefined, true, false] as const)('keeps the structured illustration review policy and defaults legacy chat (%s)', review => {
  const drawing: StudioAction = { type: 'illustrate', pageId: 'bridge', instructions: 'A bridge in the rain.',
    ...(review !== undefined && { review }) };
  expect(splitStudioChatActions([drawing, { type: 'edit', pageId: 'bridge', scene: 'Rain' }])).toEqual({
    requests: [{ ...drawing, review: review ?? true, proposedScene: 'Rain' }], edits: [],
  });
  if (review === undefined) expect(drawing).not.toHaveProperty('review');
});

it('rejects a multi-page illustration chat plan before preparing editor changes', () => {
  expect(splitStudioChatActions([
    { type: 'style', style: 'Ink wash' },
    { type: 'illustrate', pageId: 'bridge', instructions: '' },
    { type: 'illustrate', pageId: 'lamp', instructions: '' },
  ])).toBeNull();
});

it('pairs an auto-refined region with its candidate scene and rejects automatic batches or early scene edits', () => {
  const draw = { type: 'illustrate', pageId: 'bridge', regionId: 'image-1', scene: 'Lantern at dawn',
    instructions: 'Draw and check it.', autoRefine: { maxAttempts: 3 } } as const;
  const caption = { type: 'regions', pageId: 'bridge', edits: [
    { id: 'text-1', kind: 'text', action: 'update', text: 'The lantern glowed.' },
  ] } satisfies StudioAction;
  expect(splitStudioChatActions([caption, draw])).toEqual({
    requests: [{ ...draw, review: true, proposedScene: draw.scene }], edits: [caption],
  });
  const other = { type: 'illustrate', pageId: 'bridge', regionId: 'image-2', instructions: 'Draw a second image.' } as const;
  expect(splitStudioChatActions([draw, other])).toBeNull();
  expect(splitStudioChatActions([other, draw])).toBeNull();
  expect(splitStudioChatActions([draw, { type: 'edit', pageId: 'bridge', scene: 'Early scene.' }])).toBeNull();
  expect(splitStudioChatActions([draw, { type: 'regions', pageId: 'bridge', edits: [
    { id: 'image-1', kind: 'image', action: 'update', scene: 'Early scene.' },
  ] }])).toBeNull();
  expect(splitStudioChatActions([{ ...draw, autoRefine: undefined }, other])?.requests).toHaveLength(2);
});

it.for([
  { action: 'scene', scene: 'a'.repeat(4001), reply: null },
  { action: 'scene', scene: 'before\0after', reply: null },
  { action: 'illustration', scene: ' ', reply: null },
  { action: 'clarify', scene: null, reply: 'a'.repeat(4001) },
  { action: 'reply', scene: null, reply: 'before\0after' },
  { action: 'illustration', scene: 'A lantern', reply: 'Can you clarify?' },
  { action: 'illustration', scene: null, reply: null },
  { action: 'refine', scene: 'A lantern', reply: null },
  { action: 'refine', scene: null, reply: 'Already drawn' },
  { action: 'illustrate', scene: 'A lantern', reply: null },
])('rejects malformed page feedback plan %#', (result) => {
  expect(readPageFeedbackPlan(result)).toBeNull();
});

it('admits the native refinement fallback without a prepared scene', () => {
  const plan = { action: 'refine', scene: null, reply: null };
  expect(readPageFeedbackPlan(plan)).toEqual(plan);
});

describe('Studio chat result routing', () => {
  const mao = { kind: 'character', id: 'role-mao' } satisfies StudioTarget;
  const page = { kind: 'page', id: 'page-lantern' } satisfies StudioTarget;
  const style = { kind: 'style' } satisfies StudioTarget;
  const context: StudioContext = {
    workspaceId: 'lantern', lastModified: 'initial', language: 'en-US', selectedPageId: page.id,
    canvasWidth: 320, canvasHeight: 240, author: 'Mao', style: 'Watercolor', referenceCount: 0,
    characters: [{ id: mao.id, name: '毛毛', description: 'Blue coat' }],
    pages: [{ id: page.id, index: 1, role: 'body', number: 1, hasImage: false, printOnly: false, editable: true, isBackCover: false,
      scene: '', text: '', imageAdjustments: {} as StudioContext['pages'][number]['imageAdjustments'] }],
  };
  const reply = { threadId: 'thread', reply: 'Which one should I update?', actions: [] };
  const roleEdit = { type: 'editCharacter', characterId: mao.id, description: 'Yellow scarf' };
  const plan = { action: 'scene', scene: 'A red scarf', reply: null };

  it('retains valid per-turn usage without letting malformed optional telemetry block legal actions', () => {
    const edit = { type: 'edit', pageId: page.id, text: 'A quiet dawn.' };
    const result = readStudioChatResult({ ...reply, target: page, actions: [edit], usage: {
      inputTokens: 100, cachedInputTokens: 20, cacheWriteInputTokens: 0, outputTokens: 30, reasoningOutputTokens: '10', totalTokens: 130,
    } }, context, page);
    expect(result?.actions).toEqual([edit]);
    expect(result?.usage).toEqual({ inputTokens: 100, cachedInputTokens: 20, cacheWriteInputTokens: 0, outputTokens: 30, totalTokens: 130 });
    for (const usage of [undefined, null, [], { inputTokens: -1, totalTokens: Number.NaN }]) {
      const partial = readStudioChatResult({ ...reply, target: page, actions: [edit], usage }, context, page);
      expect(partial?.actions).toEqual([edit]);
      expect(partial?.usage).toBeUndefined();
    }
    expect(readStudioChatResult({ ...reply, actions: [{ ...edit, pageId: 'missing' }], usage: { totalTokens: 40 } }, context)).toBeNull();
  });

  it('admits pinned title edits and illustrated title targets with legacy print-only flags while preserving body-only style references', () => {
    const title = { kind: 'page' as const, id: 'title-page' };
    const titled: StudioContext = { ...context, pages: [
      { ...context.pages[0], id: title.id, role: 'title', number: null, printOnly: true, editable: true, hasImage: true },
      { ...context.pages[0], index: 2, printOnly: true, hasImage: true },
    ] };
    const edit = { type: 'edit', pageId: title.id, text: 'New title', scene: 'Drawing direction' };
    const illustrate = { type: 'illustrate', pageId: title.id, instructions: 'Draw the title', review: true };
    expect(readStudioChatResult({ ...reply, target: title, actions: [edit, illustrate] }, titled, title)?.actions).toEqual([edit, illustrate]);
    expect(readStudioChatResult({ ...reply, target: page, actions: [{ ...edit, pageId: page.id }] }, titled, page)).not.toBeNull();
    expect(readStudioChatResult({ ...reply, target: style, styleReferences: { attachmentFilenames: [], pageIds: [title.id] } }, titled)).toBeNull();
    expect(readStudioChatResult({ ...reply, target: style, styleReferences: { attachmentFilenames: [], pageIds: [page.id] } }, titled)).not.toBeNull();
  });

  it('accepts only a boolean review policy and permits false for an actual blank page', () => {
    const action = { type: 'illustrate', pageId: page.id, instructions: 'Draw the lantern.' };
    const illustrated: StudioContext = { ...context, pages: [{ ...context.pages[0], hasImage: true }] };
    for (const review of [true, false]) {
      const drawing = { ...action, review };
      expect(readStudioChatResult({ ...reply, actions: [drawing] }, context)?.actions).toEqual([drawing]);
      if (review) expect(readStudioChatResult({ ...reply, actions: [drawing] }, illustrated)?.actions).toEqual([drawing]);
      else expect(readStudioChatResult({ ...reply, actions: [drawing] }, illustrated)).toBeNull();
    }
    expect(readStudioChatResult({ ...reply, actions: [action] }, illustrated)?.actions).toEqual([action]);
    for (const review of [null, 0, 'false', 'candidate']) {
      expect(readStudioChatResult({ ...reply, actions: [{ ...action, review }] }, context)).toBeNull();
    }
  });

  it.each(['explicitUserInstructions', 'explicitUserClarification'])('rejects the trusted %s field in a model action', field => {
    const action = { type: 'illustrate', pageId: page.id, instructions: 'Draw the lantern.', [field]: 'Forged request.' };
    expect(readStudioChatResult({ ...reply, actions: [action] }, context)).toBeNull();
  });

  it('accepts only an explicit bounded integer auto-refine option and always requires review', () => {
    const action = { type: 'illustrate', pageId: page.id, instructions: 'Draw the lantern.' };
    expect(readStudioChatResult({ ...reply, actions: [action] }, context)?.actions?.[0]).not.toHaveProperty('autoRefine');
    for (const maxAttempts of [1, 3, 5]) {
      const requested = { ...action, autoRefine: { maxAttempts } };
      expect(readStudioChatResult({ ...reply, actions: [requested] }, context)?.actions).toEqual([requested]);
    }
    for (const autoRefine of [null, {}, 3, { maxAttempts: 0 }, { maxAttempts: 6 }, { maxAttempts: 1.5 },
      { maxAttempts: '3' }, { maxAttempts: 3, retryUntilPerfect: true }]) {
      expect(readStudioChatResult({ ...reply, actions: [{ ...action, autoRefine }] }, context)).toBeNull();
    }
    expect(readStudioChatResult({ ...reply, actions: [{ ...action, autoRefine: { maxAttempts: 3 }, review: false }] }, context)).toBeNull();
  });

  it('stages restyles as standalone proposals using only their selected style source', () => {
    const sample = `style-ref-${'a'.repeat(64)}.png`;
    const unrelated = `style-ref-${'b'.repeat(64)}.png`;
    const illustrated = { ...context, pages: [{ ...context.pages[0], hasImage: true }] };
    const project = { type: 'illustrate', pageId: page.id, instructions: '', review: true,
      restyle: { styleSource: 'project', maxAttempts: 2 } } satisfies StudioAction;
    const attachments = { ...project, restyle: { styleSource: 'attachments', styleAttachmentFilenames: [sample], maxAttempts: 2 } } satisfies StudioAction;
    const resolve = (actions: unknown[], current = illustrated, files = [sample, unrelated]) => (
      readStudioChatResult({ ...reply, actions }, current, undefined, files)
    );
    expect(resolve([project])?.actions).toEqual([project]);
    expect(resolve([project], { ...illustrated, style: '' })).toBeNull();
    expect(resolve([attachments], { ...illustrated, style: '' })?.actions).toEqual([attachments]);
    expect(resolve([attachments], illustrated, [unrelated])).toBeNull();
    expect(splitStudioChatActions([project], [sample, unrelated])).toEqual({ requests: [project], edits: [] });
    expect(splitStudioChatActions([attachments], [sample, unrelated])).toEqual({ requests: [{ ...attachments, attachments: [sample] }], edits: [] });
    expect(resolve([project], context)).toBeNull();
    for (const bad of [{ review: false }, { review: undefined }, { scene: 'Replace before reviewing' }, { autoRefine: { maxAttempts: 2 } },
      { candidateId: '00000000-0000-4000-8000-000000000001' }, { restyle: { styleSource: 'project', maxAttempts: 6 } },
      { restyle: { ...attachments.restyle, styleAttachmentFilenames: [sample, sample] } }]) {
      expect(resolve([{ ...project, ...bad }])).toBeNull();
    }
    expect(resolve([project, { type: 'style', style: 'Change before reviewing' }])).toBeNull();
  });

  it('requires an exact populated image region on a composed page before restyling', () => {
    const base = context.pages[0];
    const region = { id: 'image-2', kind: 'image' as const, name: 'Second image', fit: 'cover' as const, hasImage: true, source: 'approved.png',
      rect: { x: 0, y: 0, width: 0.5, height: 1 }, scene: 'One lantern.' };
    const composed: StudioContext = { ...context, pages: [{ ...base, composed: true, hasImage: true, regions: [region] }] };
    const draw = { type: 'illustrate', pageId: page.id, instructions: '', review: true,
      restyle: { styleSource: 'project', maxAttempts: 2 } };
    expect(readStudioChatResult({ ...reply, actions: [draw] }, composed)).toBeNull();
    expect(readStudioChatResult({ ...reply, actions: [{ ...draw, regionId: 'image-1' }] }, composed)).toBeNull();
    const targeted = { ...draw, regionId: region.id };
    expect(readStudioChatResult({ ...reply, actions: [targeted] }, composed)?.actions).toEqual([targeted]);
    expect(readStudioChatResult({ ...reply, actions: [targeted] }, { ...context, pages: [{ ...base, hasImage: true }] })).toBeNull();
  });

  it('keeps navigation, scoped plans and clarification choices distinct', () => {
    expect(readStudioChatResult({ ...reply, target: mao, revealTarget: mao }, context)).toMatchObject({ target: mao, revealTarget: mao });
    expect(readStudioChatResult({ ...reply, targetChoices: [page, mao, style] }, context)).toMatchObject({ targetChoices: [page, mao, style] });
    expect(readStudioChatResult({ ...reply, target: page, pageFeedback: plan, pageFeedbackPageId: page.id }, context))
      .toMatchObject({ target: page, pageFeedback: { pageId: page.id, plan } });
  });

  it('returns typed model answers and explicit choices of a stable target', () => {
    const clarification = { question: 'Keep the framing or crop closer?', options: [
      { kind: 'answer', label: 'Keep framing', answer: 'Keep the whole scene visible.', target: null },
      { kind: 'target', label: 'Crop closer', answer: 'Use a close-up on the lantern.', target: page },
    ] };
    expect(readStudioChatResult({ ...reply, target: page, clarification }, context, page)?.clarification).toEqual(clarification);
    const alternate = { ...clarification, options: [clarification.options[0], { ...clarification.options[1], target: mao }] };
    expect(readStudioChatResult({ ...reply, clarification: alternate }, context)?.clarification).toEqual(alternate);
    expect(readStudioChatResult({ ...reply, target: page, clarification: alternate }, context, page)).not.toBeNull();
    expect(readStudioChatResult({ ...reply, target: mao, clarification: alternate }, context, page)).toBeNull();
    const openQuestion = { question: 'What detail do you want to change?', options: [] };
    expect(readStudioChatResult({ ...reply, target: page, clarification: openQuestion }, context)).toMatchObject({ clarification: openQuestion });
  });

  it('normalizes an omitted answer target and legacy options solely from their fields', () => {
    const answer = { label: 'Use role colors', answer: 'Use the colors from Mao’s role card in the page illustration.' };
    const explicitTarget = { label: 'Change style', answer: 'Switch the reusable book style to ink.', target: style };
    const question = 'Which approach?';
    const expected = { question, options: [{ kind: 'answer', ...answer, target: null }, { kind: 'target', ...explicitTarget }] };
    for (const options of [
      [{ kind: 'answer', ...answer }, { kind: 'target', ...explicitTarget }],
      [answer, explicitTarget],
      [{ ...answer, target: null }, explicitTarget],
    ]) expect(readStudioChatResult({ ...reply, clarification: { question, options } }, context)?.clarification).toEqual(expected);
  });

  it('requires distinct actual objects for target choices and admits multiple ordinary answers for one object', () => {
    const script = { kind: 'script' } satisfies StudioTarget;
    const question = 'Which object or operation did you mean?';
    for (const target of [script, style, page, mao]) {
      const first = { kind: 'target', label: 'Current script', answer: 'Polish the current script.', target };
      const second = { kind: 'target', label: 'Current page', answer: 'Edit only the current page.', target: { ...target } };
      expect(readStudioChatResult({ ...reply, clarification: { question, options: [first, second] } }, context)).toBeNull();
      const legacySecond = { label: second.label, answer: second.answer, target: second.target };
      expect(readStudioChatResult({ ...reply, clarification: { question, options: [first, legacySecond] } }, context)).toBeNull();
    }
    const distinct = { question, options: [
      { kind: 'target', label: 'Current script', answer: 'Polish the current script.', target: script },
      { kind: 'target', label: 'Current page', answer: 'Edit only the current page.', target: page },
      { kind: 'answer', label: 'Keep wording', answer: 'Keep the original wording.', target: null },
      { kind: 'answer', label: 'Revise wording', answer: 'Revise the wording.', target: null },
    ] };
    expect(readStudioChatResult({ ...reply, clarification: distinct }, context)?.clarification).toEqual(distinct);
  });

  it('rejects malformed, duplicate, unknown, empty, or oversized structured clarification choices', () => {
    const close = { kind: 'answer', label: 'Closer view', answer: 'Crop closer.', target: null };
    const wide = { kind: 'target', label: 'Wide view', answer: 'Keep a wide view.', target: page };
    const question = 'Which composition?';
    for (const clarification of [
      { question: ' ', options: [close, wide] }, { question: 'a'.repeat(1001), options: [close, wide] },
      { question: 'Question\0', options: [close, wide] }, { question, options: [close] },
      { question, options: [...Array.from({ length: 4 }, (_, index) => ({ label: `Option ${index}`, answer: `Instruction ${index}` })), wide] },
      { question, options: [close, { ...wide, kind: 'answer' }] },
      { question, options: [close, { ...wide, target: null }] },
      { question, options: [close, { kind: 'target', label: wide.label, answer: wide.answer }] },
      { question, options: [close, { ...wide, kind: 'unknown' }] },
      { question, options: [close, { ...wide, kind: null }] },
      { question, options: [close, { ...wide, target: { kind: 'page', id: 'unknown' } }] },
      { question, options: [close, { ...wide, target: { kind: 'character', id: 'unknown' } }] },
      { question, options: [close, { ...wide, target: { ...style, id: 'false' } }] },
      { question, options: [close, { ...wide, label: '  ＣＬＯＳＥＲ   ＶＩＥＷ  ' }] },
      { question, options: [close, { ...wide, answer: '  CROP   CLOSER. ' }] },
      { question, options: [close, { ...wide, label: '\0' }] }, { question, options: [close, { ...wide, answer: ' ' }] },
      { question, options: [close, { ...wide, label: 'a'.repeat(121) }] }, { question, options: [close, { ...wide, answer: 'a'.repeat(4001) }] },
      { question, options: [close, { ...wide, instruction: 'extra field' }] }, { question, options: [close, wide], other: 'extra' },
    ]) expect(readStudioChatResult({ ...reply, clarification }, context)).toBeNull();
  });

  it('rejects structured clarification combined with editor actions, candidate plans, navigation, or legacy choices', () => {
    const clarification = { question: 'What kind of change?', options: [
      { kind: 'answer', label: 'Color', answer: 'Change the color.', target: null },
      { kind: 'target', label: 'Framing', answer: 'Change the framing.', target: page },
    ] };
    for (const combined of [
      { target: mao, actions: [roleEdit] }, { actions: [{ type: 'style', style: 'Ink' }] },
      { actions: [{ type: 'illustrate', pageId: page.id, instructions: 'Draw' }] }, { revealTarget: page },
      { targetChoices: [page, mao] }, { targetChoices: [] }, { characterExtraction: { pageId: page.id, cards: [] } }, { characterDesign: {} },
      { pageFeedback: plan, pageFeedbackPageId: page.id }, { pageFeedback: { action: 'clarify', scene: null, reply: 'Which color?' }, pageFeedbackPageId: page.id },
      { target: style, styleDesign: { description: 'Ink', instructions: 'Draw a sample', references: { attachmentFilenames: [], pageIds: [] } } },
      { target: style, styleReferences: { attachmentFilenames: [`style-ref-${'c'.repeat(64)}.png`], pageIds: [] } },
    ]) expect(readStudioChatResult({ ...reply, ...combined, clarification }, context, undefined, [`style-ref-${'c'.repeat(64)}.png`])).toBeNull();
    expect(readStudioChatResult({ ...reply, targetChoices: [page, page] }, context)).toBeNull();
    expect(readStudioChatResult({ ...reply, target: page, revealTarget: page,
      pageFeedback: { action: 'clarify', scene: null, reply: 'Which color?' }, pageFeedbackPageId: page.id }, context)).toBeNull();
  });

  it('rejects inconsistent targets, ambiguous writes and role or material writes outside the declared operation', () => {
    for (const result of [
      { target: { ...page, id: 'deleted-page' } }, { revealTarget: { ...style, id: 'unrelated' } },
      { target: mao, revealTarget: page }, { targetChoices: [page, { kind: 'character', id: 'unknown' }] },
      { target: mao, targetChoices: [page, mao], actions: [roleEdit] }, { actions: [roleEdit] },
      { target: page, actions: [roleEdit] }, { target: mao, actions: [{ ...roleEdit, characterId: 'another-character' }] },
      { target: mao, actions: [roleEdit, { type: 'style', style: 'Ink' }] }, { actions: [{ type: 'materials', characters: [] }] },
      { pageFeedback: plan }, { pageFeedback: plan, pageFeedbackPageId: 'deleted-page' },
      { target: mao, pageFeedback: plan, pageFeedbackPageId: page.id }, { pageFeedbackPageId: page.id },
    ]) expect(readStudioChatResult({ ...reply, ...result }, context)).toBeNull();

    const paginate = buildManualPagination('[Cover]\nLantern\n[1]\nA little lantern.')!;
    expect(readStudioChatResult({ ...reply, actions: [paginate] }, context, style)).toBeNull();
    expect(readStudioChatResult({ ...reply, target: page, pageFeedback: plan, pageFeedbackPageId: page.id }, context, mao)).toBeNull();
  });

  it('checks author and body-default style targets and the advertised actual font families', () => {
    const cover = { kind: 'page', id: 'cover-page' } satisfies StudioTarget;
    const main = { color: '#fff', fontFamily: 'Yozai', fontSize: 25, fontWeight: 300, lineHeightFactor: 1.5,
      maxWidthPercent: 90, offsetX: 0, offsetY: 0, readabilityMode: 'none', readabilityStrength: 55 } as const;
    const styled: StudioContext = {
      ...context,
      fontOptions: [{ family: 'Yozai', weights: [300, 400] }, { family: 'Actual OS Font', weights: [400] }],
      bodyDefaultTypography: { fontFamily: 'Yozai', fontSize: 20, fontWeight: 400, lineHeightFactor: 1.5 },
      pages: [
        { ...context.pages[0], id: cover.id, index: 0, role: 'cover', number: null, textStyle: main, authorTextStyle: { ...main, fontSize: 16 } },
        { ...context.pages[0], textStyle: main },
      ],
    };
    const author = { type: 'edit', pageId: cover.id, textLayer: 'author', fontFamily: 'Actual OS Font', fontWeight: 400, lineHeight: 1.8 };
    expect(readStudioChatResult({ ...reply, target: cover, actions: [author] }, styled, cover)).toMatchObject({ actions: [author] });
    expect(readStudioChatResult({ ...reply, target: cover, actions: [{ ...author, fontFamily: 'Unlisted' }] }, styled, cover)).toBeNull();
    expect(readStudioChatResult({ ...reply, target: cover, actions: [{ ...author, fontWeight: 700 }] }, styled, cover)).toBeNull();
    expect(readStudioChatResult({ ...reply, target: page, actions: [{ ...author, pageId: page.id }] }, styled, page)).toBeNull();
    const defaults = { type: 'edit', pageId: page.id, typographyScope: 'bodyDefault', fontWeight: 300, lineHeight: 1.25 };
    expect(readStudioChatResult({ ...reply, target: page, actions: [defaults] }, styled, page)).toMatchObject({ actions: [defaults] });
    expect(readStudioChatResult({ ...reply, target: page, actions: [{ ...defaults, fontWeight: 700 }] }, styled, page)).toBeNull();
    expect(readStudioChatResult({ ...reply, target: cover, actions: [{ ...defaults, pageId: cover.id }] }, styled, cover)).toBeNull();
  });

  it('restricts style source plans to actual attached references and eligible body art', () => {
    const reference = `style-ref-${'c'.repeat(64)}.png`;
    const illustrated: StudioContext = { ...context, pages: [{ ...context.pages[0], hasImage: true }] };
    const sources = { attachmentFilenames: [reference], pageIds: [page.id] };
    const styleReferences = { ...reply, target: style, styleReferences: sources };
    expect(readStudioChatResult(styleReferences, illustrated, style, [reference])).toMatchObject({ styleReferences: sources });
    expect(readStudioChatResult(styleReferences, context, style, [reference])).toBeNull();
    expect(readStudioChatResult(styleReferences, illustrated, style, [])).toBeNull();
    expect(readStudioChatResult({ ...styleReferences, styleReferences: { ...sources, pageIds: ['missing'] } }, illustrated, style, [reference])).toBeNull();
    expect(readStudioChatResult({ ...styleReferences, target: page }, illustrated, undefined, [reference])).toBeNull();
    const many = Array.from({ length: 6 }, (_, index) => `style-ref-${String(index).repeat(64)}.png`);
    const styleDesign = { description: 'Soft ink linework', instructions: 'Draw one sample', references: { attachmentFilenames: many, pageIds: [page.id] }, proposedStyle: null };
    expect(readStudioChatResult({ ...reply, target: style, styleDesign }, illustrated, style, many)).toBeNull();
    const limited = { ...styleDesign, references: { attachmentFilenames: many.slice(1), pageIds: [page.id] } };
    expect(readStudioChatResult({ ...reply, target: style, styleDesign: limited }, illustrated, style, many)).toMatchObject({ styleDesign: limited });
    expect(readStudioChatResult({ ...reply, target: style, styleReferences: styleDesign.references }, illustrated, style, many)).toBeNull();
  });

  it('accepts only an unambiguous scoped profile adoption plan without other edits', () => {
    const styleProfileApply = { profileId: '5834e784-bfcc-4d99-bb58-6e58d9e41e5c' };
    const plan = { ...reply, target: style, styleProfileApply };
    expect(readStudioChatResult(plan, context, style)).toMatchObject({ styleProfileApply });
    expect(readStudioChatResult({ ...reply, styleProfileApply }, context)).toMatchObject({ styleProfileApply });
    expect(readStudioChatResult({ ...plan, target: page }, context, page)).toBeNull();
    expect(readStudioChatResult(plan, context, page)).toBeNull();
    expect(readStudioChatResult({ ...plan, actions: [{ type: 'style', style: 'Overlapping edit' }] }, context)).toBeNull();
    expect(readStudioChatResult({ ...plan, styleProfileApply: { ...styleProfileApply, extra: true } }, context)).toBeNull();
    expect(readStudioChatResult({ ...plan, styleProfileApply: { profileId: '../other' } }, context)).toBeNull();
  });

  it('allows the script target to polish existing captions or propose pagination without authorizing unrelated changes', () => {
    const script = { kind: 'script' } satisfies StudioTarget;
    const polish = { type: 'editScript', edits: [{ pageId: page.id, text: 'Softly glowing.' }] };
    expect(readStudioChatResult({ ...reply, target: script, actions: [polish] }, context, script)).toMatchObject({ actions: [polish] });
    expect(readStudioChatResult({ ...reply, target: script, actions: [{ ...polish, edits: [{ pageId: 'missing', text: 'Wrong' }] }] }, context, script)).toBeNull();
    expect(readStudioChatResult({ ...reply, target: page, actions: [polish] }, context, page)).toBeNull();
    const paginate = buildManualPagination('[Cover]\nLantern\n[1]\nA little lantern.')!;
    expect(readStudioChatResult({ ...reply, target: script, actions: [paginate] }, context, script)).toMatchObject({ actions: [paginate] });
    expect(readStudioChatResult({ ...reply, actions: [paginate, { type: 'style', style: 'Ink' }] }, context)).not.toBeNull();
  });

  it('admits typed scene-text edits for exactly the pinned or model-resolved page and script scope', () => {
    const script = { kind: 'script' } satisfies StudioTarget;
    const other = { kind: 'page', id: 'second-page' } satisfies StudioTarget;
    const twoPages: StudioContext = { ...context, pages: [...context.pages,
      { ...context.pages[0], id: other.id, index: 2, number: 2, hasImage: true }] };
    const single = { type: 'editScenes', edits: [{ pageId: other.id, scene: 'Quiet river.' }] };
    const multi = { ...single, edits: [...single.edits, { pageId: page.id, scene: 'Lantern at dusk.' }] };
    expect(readStudioChatResult({ ...reply, target: other, actions: [single] }, twoPages)).toMatchObject({ actions: [single] });
    expect(readStudioChatResult({ ...reply, target: other, actions: [single] }, twoPages, other)).not.toBeNull();
    expect(readStudioChatResult({ ...reply, target: script, actions: [single] }, twoPages, script)).not.toBeNull();
    expect(readStudioChatResult({ ...reply, target: script, actions: [multi] }, twoPages)).toMatchObject({ actions: [multi] });
    expect(readStudioChatResult({ ...reply, target: script, actions: [multi] }, twoPages, script)).not.toBeNull();

    for (const [target, action, explicit] of [
      [script, single, undefined], [other, multi, undefined], [script, multi, other],
      [other, single, script], [page, single, page], [mao, multi, mao], [style, single, style],
      [undefined, single, undefined],
    ] as const) expect(readStudioChatResult({ ...reply, target, actions: [action] }, twoPages, explicit)).toBeNull();
    const missing = { ...single, edits: [{ pageId: 'unknown-page', scene: 'New scene' }] };
    expect(readStudioChatResult({ ...reply, target: script, actions: [missing] }, twoPages, script)).toBeNull();
    const printOnly = { ...twoPages, pages: [context.pages[0], { ...twoPages.pages[1], printOnly: true }] };
    expect(readStudioChatResult({ ...reply, target: script, actions: [multi] }, printOnly, script)).not.toBeNull();
    expect(readStudioChatResult({ ...reply, target: other, actions: [single], revealTarget: other }, twoPages)).toBeNull();
    expect(readStudioChatResult({ ...reply, target: other, actions: [single], pageFeedback: plan, pageFeedbackPageId: other.id }, twoPages)).toBeNull();
    expect(readStudioChatResult({ ...reply, target: script, actions: [multi, { type: 'illustrate', pageId: other.id, instructions: 'Draw' }] }, twoPages)).toBeNull();
  });

  it('admits independent front matter in the shared script or a pinned cover, never a body or character target', () => {
    const cover = { kind: 'page', id: 'cover-page' } satisfies StudioTarget;
    const script = { kind: 'script' } satisfies StudioTarget;
    const withCover: StudioContext = {
      ...context, pages: [{ ...context.pages[0], id: cover.id, role: 'cover', index: 0, number: null }, ...context.pages],
    };
    const edit = { type: 'editScript', edits: [], cover: 'The New Lantern', author: 'A. Chen' };
    expect(readStudioChatResult({ ...reply, target: cover, actions: [edit] }, withCover, cover)).toMatchObject({ actions: [edit] });
    expect(readStudioChatResult({ ...reply, target: script, actions: [edit] }, { ...context, pages: [] }, script)).toMatchObject({ actions: [edit] });
    const result = { ...reply, target: page, actions: [edit] };
    expect(readStudioChatResult(result, withCover, page)).toBeNull();
    expect(readStudioChatResult({ ...result, target: mao }, withCover, mao)).toBeNull();
    const unrelated = { ...edit, edits: [{ pageId: page.id, text: 'Unrelated' }] };
    expect(readStudioChatResult({ ...reply, target: cover, actions: [unrelated] }, withCover, cover)).toBeNull();
    const duplicate = { ...edit, edits: [{ pageId: cover.id, text: 'Conflicting title' }] };
    expect(readStudioChatResult({ ...reply, target: script, actions: [duplicate] }, withCover, script)).toBeNull();
    const printOnly = { ...withCover, pages: [{ ...withCover.pages[0], printOnly: true }, ...context.pages] };
    expect(readStudioChatResult({ ...reply, target: script, actions: [edit] }, printOnly, script)).not.toBeNull();
  });
});

describe('studio model selection', () => {
  const models = [
    { model: 'ink', displayName: 'Ink', description: '', isDefault: true, defaultReasoningEffort: 'high', supportedReasoningEfforts: ['high', 'xhigh', 'max'] },
    { model: 'wash', displayName: 'Wash', description: '', isDefault: false, supportedReasoningEfforts: ['ultra'] },
    { model: 'legacy', displayName: 'Legacy', description: '', isDefault: false },
  ];
  const read = (values: Record<string, string>) => ({ getItem: (key: string) => values[key] ?? null });

  it('recovers obsolete model and effort preferences from the current catalog', () => {
    expect(resolveStudioModel(models, read({ 'storybook-studio-model': 'removed', 'storybook-studio-model.effort.ink': 'old' })))
      .toEqual({ selection: { model: 'ink', effort: 'high' }, efforts: ['high', 'xhigh', 'max'] });
  });

  it('uses an advertised custom effort and omits effort for models without a catalog', () => {
    expect(resolveStudioModel(models, read({ 'storybook-studio-model': 'wash', 'storybook-studio-model.effort.wash': 'ultra' })).selection)
      .toEqual({ model: 'wash', effort: 'ultra' });
    expect(resolveStudioModel(models, read({ 'storybook-studio-model': 'legacy', 'storybook-studio-model.effort.legacy': 'high' })))
      .toEqual({ selection: { model: 'legacy', effort: undefined }, efforts: [] });
  });

  it('defaults to 6.2 Sol and High when the catalog offers them', () => {
    const sol = { model: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol', description: '', isDefault: false,
      defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['medium', 'high', 'max'] };
    const catalog = [...models, sol];
    expect(resolveStudioModel(catalog, read({})).selection).toEqual({ model: sol.model, effort: 'high' });
    expect(resolveStudioModel(catalog, read({ 'storybook-studio-model.effort.gpt-6.2-sol': 'max' })).selection)
      .toEqual({ model: sol.model, effort: 'max' });
    expect(resolveStudioModel(catalog, read({ 'storybook-studio-model': 'ink', 'storybook-studio-model.effort.ink': 'xhigh' })).selection)
      .toEqual({ model: 'ink', effort: 'xhigh' });
    expect(resolveStudioModel([{ ...sol, supportedReasoningEfforts: ['medium'] }], read({})).selection)
      .toEqual({ model: sol.model, effort: 'medium' });
  });
});

it('binds a response to its project, revision, and language while allowing page selection to change', () => {
  const start: StudioContext = {
    workspaceId: 'book-a', lastModified: 'initial', language: 'en-US', selectedPageId: 'page-a', canvasWidth: 320,
    canvasHeight: 240, style: '', author: '', referenceCount: 0, characters: [], pages: [],
  };
  expect(sameStudioRevision(start, { ...start, selectedPageId: 'page-b' })).toBe(true);
  expect(sameStudioRevision(start, { ...start, workspaceId: 'book-b' })).toBe(false);
  expect(sameStudioRevision(start, { ...start, language: 'zh-CN' })).toBe(false);
  expect(sameStudioRevision(start, { ...start, lastModified: 'edited' })).toBe(false);
});
