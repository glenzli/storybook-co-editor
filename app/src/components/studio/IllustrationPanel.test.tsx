import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { enUS } from '../../i18n/locales/en-US';
import { zhCN } from '../../i18n/locales/zh-CN';
import { createWorkspaceAssets } from '../../project/instance';
import type { StudioContext, StudioImageRegionContext, StudioPageContext } from '../../storyboard/contract';
import { ArtworkPreview, ArtworkPreviewDialog, AutoRefinementControl, AutoRefinementFeedback, IllustrationProcessDialog, PageIllustrations, UnavailableIllustrations } from './IllustrationPanel';
import { ILLUSTRATION_BASELINE_ASPECTS, type IllustrationAttempt, type IllustrationCheck } from './illustrationRefinement';
import { DirectionField, StudioStoryboardPanel } from './StudioPanels';
import type { IllustrationJob, useIllustrationQueue } from './useIllustrationQueue';

const language = vi.hoisted(() => ({ selected: 'en-US' }));
vi.mock('../../i18n', () => ({ default: { t: (key: string) => key }, localizeAppError: String }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, opts?: { count?: number; scale?: number; image?: string; number?: number; detail?: string }) => {
  const locale = language.selected === 'en-US' ? enUS : zhCN;
  const studio = locale.studio;
  const labels = studio.autoRefine;
  if (key === 'studio.autoRefine.limitImages') {
    const form = language.selected === 'en-US' && opts?.count === 1 ? enUS.studio.autoRefine.limitImages_one : labels.limitImages_other;
    return form.replace('{{count}}', String(opts?.count));
  }
  const field = key.slice(key.lastIndexOf('.') + 1);
  if (key.startsWith('studio.autoRefine.check.')) return labels.check[field as keyof typeof labels.check] ?? key;
  if (key.startsWith('studio.autoRefine.source.')) return labels.source[field as keyof typeof labels.source] ?? key;
  if (key.startsWith('studio.illustrationLocks.')) {
    return studio.illustrationLocks[field as keyof typeof studio.illustrationLocks]?.replace('{{detail}}', opts?.detail ?? '') ?? key;
  }
  if (key.startsWith('studio.illustrationBaseline.')) {
    const baseline = studio.illustrationBaseline;
    if (key.includes('.hold.')) return baseline.hold[field as keyof typeof baseline.hold] ?? key;
    if (key.includes('.aspect.')) return baseline.aspect[field as keyof typeof baseline.aspect] ?? key;
    const value = baseline[field as keyof typeof baseline];
    return typeof value === 'string' ? value : key;
  }
  if (key.startsWith('studio.restyle.dimension.')) return studio.restyle.dimension[field as keyof typeof studio.restyle.dimension] ?? key;
  if (key.startsWith('studio.restyle.source.')) return studio.restyle.source[field as keyof typeof studio.restyle.source] ?? key;
  if (key === 'studio.continuous.budgetShort') return studio.continuous.budgetShort.replace('{{count}}', String(opts?.count));
  if (key === 'studio.continuous.budgetLabel') return studio.continuous.budgetLabel;
  if (key === 'studio.continuous.budgetHint') return studio.continuous.budgetHint;
  if (key === 'studio.continuous.protectUnchangedAreas') return studio.continuous.protectUnchangedAreas;
  if (key === 'studio.continuous.protectHint') return studio.continuous.protectHint;
  if (key.startsWith('studio.continuous.holdRecovery.')) return studio.continuous.holdRecovery[field as keyof typeof studio.continuous.holdRecovery] ?? key;
  if (key.startsWith('studio.continuous.scope.')) return studio.continuous.scope[field as keyof typeof studio.continuous.scope] ?? key;
  if (key.startsWith('studio.continuous.splitReview.')) return studio.continuous.splitReview[field as keyof typeof studio.continuous.splitReview] ?? key;
  if (key === 'studio.illustrationAttempts.rendered') {
    const form = language.selected === 'en-US' && opts?.count === 1 ? enUS.studio.illustrationAttempts.rendered_one : studio.illustrationAttempts.rendered_other;
    return form.replace('{{count}}', String(opts?.count));
  }
  if (key === 'studio.illustrationAttempts.process') return studio.illustrationAttempts.process;
  if (key === 'studio.illustrationAttempts.number') return studio.illustrationAttempts.number.replace('{{number}}', String(opts?.number));
  if (key === 'studio.illustrationAttempts.manualAdopt') return studio.illustrationAttempts.manualAdopt;
  if (key === 'studio.illustrationAttempts.manualHint') return studio.illustrationAttempts.manualHint;
  if (key === 'studio.illustrationAttempts.status.manuallyAdopted') return studio.illustrationAttempts.status.manuallyAdopted;
  if (key.startsWith('studio.illustrationAttempts.comparison.')) {
    return studio.illustrationAttempts.comparison[field as keyof typeof studio.illustrationAttempts.comparison] ?? key;
  }
  if (key === 'studio.enlargeImage') return studio.enlargeImage.replace('{{image}}', opts?.image ?? '');
  if (key === 'editor.fitWindow') return locale.editor.fitWindow;
  if (key.startsWith('studio.artworkPreview.')) {
    return studio.artworkPreview[field as keyof typeof studio.artworkPreview].replace('{{scale}}', String(opts?.scale));
  }
  if (key === 'studio.stopIllustration') return studio.stopIllustration;
  if (key === 'studio.stoppingIllustration') return studio.stoppingIllustration;
  if (key === 'studio.stoppedIllustration') return studio.stoppedIllustration;
  if (key === 'studio.candidateUnavailable') return studio.candidateUnavailable;
  if (key === 'studio.reloadCandidatePreview') return studio.reloadCandidatePreview;
  if (key === 'studio.redrawCandidate') return studio.redrawCandidate;
  if (key === 'studio.viewThisPage') return studio.viewThisPage;
  return labels[key.replace('studio.autoRefine.', '') as keyof typeof labels] ?? key;
} }) }));

function renderControl(enabled = false) {
  return renderToStaticMarkup(<AutoRefinementControl enabled={enabled} limit={3} onToggle={vi.fn()} onLimitChange={vi.fn()} />);
}

type Queue = ReturnType<typeof useIllustrationQueue>;
const baselineFor: Queue['baselineFor'] = () => undefined;
const emptyQueue = { notice: '', baselineFor, baselinePending: () => false, protectsUnchangedAreas: () => false } as unknown as Queue;

describe('auto-refine controls', () => {
  it.each(['en-US', 'zh-CN'] as const)('links the opt-in to a real localized cost tooltip in %s', lang => {
    language.selected = lang;
    const defaults = renderControl();
    const tooltipId = /aria-describedby="([^"]+)"/.exec(defaults)?.[1];
    const labels = (lang === 'en-US' ? enUS : zhCN).studio.autoRefine;
    expect(defaults).toContain(labels.label);
    expect(defaults).toContain(`<span id="${tooltipId}" class="studio-auto-refine-tooltip" role="tooltip"`);
    expect(defaults).toContain(labels.hint);
    expect(defaults).not.toContain('data-studio-auto-refine-limit');
    const active = renderControl(true);
    expect(active).toContain(labels.limitLabel);
    expect(active).toMatch(/<option value="3" selected="">/);
    expect(active.match(/<option /g)).toHaveLength(5);
  });

  it.each(['en-US', 'zh-CN'] as const)('shows an always-reviewed candidate budget with a linked localized quota hint in %s', lang => {
    language.selected = lang;
    const markup = renderToStaticMarkup(<AutoRefinementControl mode="reviewed" limit={2} onLimitChange={vi.fn()} />);
    const tooltipId = /aria-describedby="([^"]+)"/.exec(markup)?.[1];
    const labels = (lang === 'en-US' ? enUS : zhCN).studio.continuous;
    expect(markup).toContain('data-studio-continuous-budget');
    expect(markup).not.toContain('type="checkbox"');
    expect(markup).toContain(labels.budgetLabel);
    expect(markup).toContain(labels.budgetHint);
    expect(markup).toContain(`<span id="${tooltipId}" class="studio-auto-refine-tooltip" role="tooltip"`);
    expect(markup).toContain('<option value="2" selected="">');
    expect(markup.match(/<option /g)).toHaveLength(5);
  });
});

describe('notification preview navigation', () => {
  it('keeps the native modal closed until the exact preview asset has loaded', () => {
    const markup = renderToStaticMarkup(<ArtworkPreview src="asset://candidate.png" label="Earlier candidate" notificationPreview={{
      workspaceId: 'workspace', jobId: 'earlier-job', pageId: 'page-1', regionId: 'image-2', language: 'en-US',
      request: 7, kind: 'candidate', image: 'candidate.png',
    }} />);
    expect(markup).toContain('asset://candidate.png');
    expect(markup).toContain('type="button"');
    expect(markup).toContain('data-studio-open-artwork-preview');
    expect(markup).not.toContain('<dialog');
  });

  it.each(['en-US', 'zh-CN'] as const)('renders an exact single image with localized fit and window controls in %s', lang => {
    language.selected = lang;
    const locale = lang === 'en-US' ? enUS : zhCN;
    const image = { src: 'asset://attempt-2.png', label: 'Second candidate', aspectRatio: 1.5 };
    const markup = renderToStaticMarkup(<ArtworkPreviewDialog image={image} close={vi.fn()} />);
    expect(markup).toContain('aria-label="Second candidate" data-studio-illustration-zoom');
    expect(markup).toContain('data-studio-preview-scale="100"');
    expect(markup).toContain('data-studio-preview-expanded="false"');
    expect(markup).toContain('data-studio-preview-zoom-out');
    expect(markup).toContain('data-studio-preview-zoom-in');
    expect(markup).toContain('data-studio-preview-fit="true">100%');
    expect(markup).toContain('data-studio-preview-expand');
    expect(markup).toContain(`title="${locale.editor.fitWindow}"`);
    expect(markup).toContain(`aria-label="${locale.studio.artworkPreview.expand}"`);
    expect(markup).toContain(`aria-label="${locale.studio.artworkPreview.zoomIn}"`);
    expect(markup).toContain('tabindex="0" data-studio-preview-scroll');
    expect(markup).toContain('src="asset://attempt-2.png" alt="Second candidate"');
    expect(markup).toContain('--studio-preview-aspect:1.5');
    expect(markup).not.toContain('data-studio-illustration-process-dialog');
  });

  it('restores a controlled direction draft when the page field is remounted', () => {
    const draft = { base: 'Saved scene', text: 'Unsaved scene changes' };
    const render = (value: string, stored: typeof draft | null) => renderToStaticMarkup(<DirectionField value={value} label="Scene"
      maxLength={4000} conflict="Conflict" saveLabel="Save" save={vi.fn()} draftControl={{ draft: stored, setDraft: vi.fn() }} />);
    expect(render('Saved scene', draft)).toContain('Unsaved scene changes');
    expect(render('Another page', null)).toContain('Another page');
    expect(render('Saved scene', draft)).toContain('Unsaved scene changes');
  });
});

describe('working illustration order', () => {
  const workspaceId = 'book';
  const page: StudioPageContext = { id: 'page-1', index: 1, role: 'body', scene: 'Saved full direction', text: 'Caption',
    number: 1, hasImage: true, isBackCover: false, printOnly: false, editable: true, imageAdjustments: {} as StudioPageContext['imageAdjustments'] };
  const assets = createWorkspaceAssets('http://127.0.0.1:18642', workspaceId);
  const draft = { base: page.scene, text: 'A long unsaved illustration direction' };

  it.each(['en-US', 'zh-CN'] as const)('adds a page link only when the unavailable task still has a page in %s', lang => {
    language.selected = lang;
    const labels = (lang === 'en-US' ? enUS : zhCN).studio;
    const job: IllustrationJob = { id: 'old-layout', page, workspaceId, language: lang, status: 'failed', instructions: '', variant: 1 };
    const removedJob = { ...job, id: 'deleted', page: { ...page, id: 'deleted-page' } };
    const markup = renderToStaticMarkup(<UnavailableIllustrations dismiss={vi.fn()} openPage={vi.fn()} jobs={[
      { job, page: { ...page, composed: true }, message: labels.illustrationLayoutChanged },
      { job: removedJob, page: undefined, message: labels.illustrationPageMissing },
    ]} />);
    expect(markup).toContain(labels.illustrationLayoutChanged);
    expect(markup).toContain(labels.illustrationPageMissing);
    expect(markup).toContain(labels.viewThisPage);
    expect(markup.match(/data-studio-open-job-page="[^"]+"/g)).toEqual(['data-studio-open-job-page="page-1"']);
  });

  it('places the illustrated page workflow before its fields while preserving the same controlled scene draft', () => {
    const context: StudioContext = { workspaceId, lastModified: 'revision', language: 'en-US', selectedPageId: page.id,
      canvasWidth: 640, canvasHeight: 480, author: '', style: '', referenceCount: 0, characters: [], pages: [page] };
    const render = (artworkFirst: boolean) => renderToStaticMarkup(<StudioStoryboardPanel context={context} page={page}
      artworkFirst={artworkFirst} showPageSelector={false} selectPage={vi.fn()} onEditCaption={vi.fn()}
      saveScene={vi.fn()} sceneDraftRef={{ current: null }} getSceneDraft={() => ({ draft, setDraft: vi.fn() })}>
      <div data-illustration-workflow />
    </StudioStoryboardPanel>);
    const illustrated = render(true);
    expect(illustrated).toContain(draft.text);
    expect(illustrated.indexOf('data-illustration-workflow')).toBeLessThan(illustrated.indexOf('data-studio-storyboard-fields'));
    const firstFill = render(false);
    expect(firstFill.indexOf('data-illustration-workflow')).toBeGreaterThan(firstFill.indexOf('data-studio-storyboard-fields'));
  });

  it.each(['en-US', 'zh-CN'] as const)('renders one exact illustration Stop and no book-level actions in %s', lang => {
    language.selected = lang;
    const studio = (lang === 'en-US' ? enUS : zhCN).studio;
    const drawing: IllustrationJob = { id: 'drawing-job', page, workspaceId, language: lang, status: 'drawing', instructions: '', variant: 1 };
    const waiting: IllustrationJob = { ...drawing, id: 'waiting-job', status: 'queued', variant: 2 };
    const queue = { ...emptyQueue, paused: true, notice: 'Book-level service notice' };
    const render = (job: IllustrationJob) => renderToStaticMarkup(<PageIllustrations page={page} assets={assets}
      artwork="stored.png" jobs={[job, waiting]} queue={queue} ready busy={false} focusFeedback={vi.fn()} draw={vi.fn()} />);

    const markup = render(drawing);
    expect(markup.match(/data-studio-stop-illustration=/g)).toHaveLength(1);
    expect(markup).toContain('data-studio-stop-illustration="drawing-job"');
    expect(markup).toContain(studio.stopIllustration);
    expect(markup).not.toContain('Book-level service notice');
    expect(markup).not.toContain('studio.resumeIllustration');
    expect(markup).not.toContain('studio.paused');
    const stopping = render({ ...drawing, stopState: 'stopping' });
    expect(stopping).toContain(`data-studio-illustration-stop-state="stopping">${studio.stoppingIllustration}`);
    expect(stopping).toContain('disabled="" data-studio-stop-illustration="drawing-job"');

    const stopped = render({ ...drawing, status: 'failed', stopState: 'stopped' });
    expect(stopped).toContain(`data-studio-illustration-stop-state="stopped">${studio.stoppedIllustration}`);
    expect(stopped).toContain('data-studio-retry-current-page');
    expect(stopped).toContain('studio.dismissVersion');
    expect(stopped).not.toContain('data-studio-stop-illustration');
    expect(render({ ...drawing, status: 'applying' })).not.toContain('data-studio-stop-illustration');
  });

  it('places an existing image frame’s reviewing card above its long unsaved direction', () => {
    const region: StudioImageRegionContext = { kind: 'image', id: 'image-2', name: 'Frame', fit: 'contain',
      rect: { x: 0, y: 0, width: .5, height: 1 }, scene: page.scene, hasImage: true, source: 'approved.png' };
    const job: IllustrationJob = { id: 'active', page, region, workspaceId, language: 'en-US', status: 'drawing', instructions: 'Feedback',
      variant: 1, continuity: { maxAttempts: 2 }, autoProgress: { phase: 'reviewing', attempt: 1 } };
    const markup = renderToStaticMarkup(<PageIllustrations page={page} region={region} assets={assets} artwork={region.source} jobs={[job]}
      queue={emptyQueue} ready busy focusFeedback={vi.fn()} draw={vi.fn()}
      sceneDraftControl={{ draft, setDraft: vi.fn() }} />);
    expect(markup).toContain('data-studio-continuous-phase="reviewing"');
    expect(markup).toContain(draft.text);
    expect(markup.indexOf('data-studio-continuous-phase="reviewing"')).toBeLessThan(markup.indexOf(draft.text));
  });

  it.each(['en-US', 'zh-CN'] as const)('shows only current-image locks behind the local disclosure in %s', lang => {
    language.selected = lang;
    const labels = (lang === 'en-US' ? enUS : zhCN).studio.illustrationLocks;
    const region: StudioImageRegionContext = { kind: 'image', id: 'image-2', name: 'Frame', fit: 'contain',
      rect: { x: 0, y: 0, width: .5, height: 1 }, scene: page.scene, hasImage: true, source: 'approved.png' };
    const lockedDetails = { [page.id]: {
      'image-1': { image: 'sibling.png', requirements: [], locked_requirements: ['Sibling lock'] },
      'image-2': { image: 'approved.png', requirements: ['Old model hint'], locked_requirements: ['Keep the amber glow'] },
    } };
    const queue = { ...emptyQueue, lockedDetails, setIllustrationLocks: vi.fn() };
    const render = (artwork?: string) => renderToStaticMarkup(<PageIllustrations page={page} region={region} assets={assets} artwork={artwork}
      jobs={[]} queue={queue} ready={false} busy={false} focusFeedback={vi.fn()} draw={vi.fn()} />);
    const markup = render(region.source);
    expect(markup).toContain(`<details><summary>${labels.label}</summary>`);
    expect(markup).toContain(`aria-label="${labels.detail}"`);
    expect(markup).toContain(labels.add);
    expect(markup).toContain(labels.remove.replace('{{detail}}', 'Keep the amber glow'));
    expect(markup).not.toContain('Old model hint');
    expect(markup).not.toContain('Sibling lock');
    expect(render('replacement.png')).not.toContain('Keep the amber glow');
    expect(render()).not.toContain('data-studio-illustration-locks');
  });

  it.each(['en-US', 'zh-CN'] as const)('shows scoped reference controls and previews with or without current artwork in %s', lang => {
    language.selected = lang;
    const labels = (lang === 'en-US' ? enUS : zhCN).studio.illustrationBaseline;
    const reference = `style-ref-${'a'.repeat(64)}.png`;
    const queue = { ...emptyQueue, baselineFor: () => ({ reference }) };
    const render = (artwork?: string) => renderToStaticMarkup(<PageIllustrations page={page} assets={assets} artwork={artwork}
      jobs={[]} queue={queue} ready={false} busy={false} focusFeedback={vi.fn()} draw={vi.fn()} />);
    const filled = render('stored.png');
    expect(filled).toContain(`aria-label="${labels.replaceCurrent}" data-studio-pin-current="true"`);
    expect(filled).toContain('data-studio-illustration-locks');
    for (const markup of [filled, render()]) {
      expect(markup).toContain('data-studio-baseline-reference="true"');
      expect(markup).toContain(assets.image(reference));
      expect(markup).toContain(`aria-label="${labels.clear}" data-studio-clear-baseline="true"`);
      expect(markup).not.toContain('data-studio-auto-refine="true"');
    }
  });
});

describe('rendered illustration attempts', () => {
  const assets = createWorkspaceAssets('http://127.0.0.1:18642', 'attempt-book');
  const requirement = { id: 'check-1', requirement: 'Keep the lantern centered', required: true, dimension: 'structure' as const };
  const observed = 'The lantern moved to the right edge of the bridge.';
  const page: StudioPageContext = { id: 'page-3', index: 3, role: 'body', scene: 'The lantern is centered beneath the arch.',
    text: 'Caption', number: 3, hasImage: true, isBackCover: false, printOnly: false, editable: true,
    imageAdjustments: {} as StudioPageContext['imageAdjustments'] };
  const rejected = (attempt: number): Extract<IllustrationAttempt, { status: 'reviewed' }> => ({ candidate: `attempt-${attempt}.png`, attempt, status: 'reviewed',
    decision: 'regressed', regressed: [requirement.requirement], review: { checks: [
      { id: requirement.id, dimension: requirement.dimension, status: 'fix', observation: observed },
    ] } });
  const job: IllustrationJob = { id: 'job-1', workspaceId: assets.workspaceId, language: 'en-US', variant: 1, status: 'failed',
    instructions: '', page, original: 'original.png', restyle: { styleSource: 'project', maxAttempts: 2 },
    autoProgress: { phase: 'finished', attempt: 2, reason: 'limit', checklist: [requirement], attempts: [rejected(1), rejected(2)] } };
  const renderCard = (jobs: IllustrationJob[], ready = true) => renderToStaticMarkup(<PageIllustrations page={page} assets={assets}
    artwork={job.original} jobs={jobs} queue={emptyQueue}
    ready={ready} busy={false} focusFeedback={vi.fn()} draw={vi.fn()} />);

  it.each(['en-US', 'zh-CN'] as const)('labels held plans and split candidates accurately in %s', lang => {
    language.selected = lang;
    const studio = (lang === 'en-US' ? enUS : zhCN).studio;
    const run: IllustrationJob = { ...job, restyle: undefined, continuity: { maxAttempts: 4 },
      explicitUserInstructions: 'Redraw the winding path.',
      autoProgress: { phase: 'finished', attempt: 0, reason: 'blocked', checklist: [requirement], editScope: 'hold', attempts: [] } };
    const held = renderToStaticMarkup(<AutoRefinementFeedback job={run} />);
    expect(held).toContain(`data-studio-continuous-scope="hold">${studio.continuous.scope.hold}`);
    const card = renderCard([run]);
    expect(card).toContain(studio.continuous.holdRecovery.notDrawn);
    expect(card).not.toContain(studio.continuous.holdRecovery.preview);
    expect(card).not.toContain(studio.continuous.holdRecovery.protectedArea);
    expect(card).not.toContain('data-studio-try-full-frame-preview');
    expect(card).toContain('data-studio-clarify-illustration-edit');
    expect(card).not.toContain('data-studio-retry-current-page');
    expect(card).toContain(studio.continuous.protectUnchangedAreas);
    const protectSwitch = card.match(/<input[^>]*data-studio-protect-unchanged-areas[^>]*>/)?.[0];
    expect(protectSwitch).toContain('role="switch"');
    expect(protectSwitch).not.toContain('checked');
    const protectedRun = { ...run, continuity: { ...run.continuity!, protectUnchangedAreas: true } };
    const protectedCard = renderCard([protectedRun]);
    expect(protectedCard).toContain(studio.continuous.holdRecovery.protectedArea);
    expect(protectedCard).toContain(studio.continuous.holdRecovery.preview);
    expect(protectedCard).toContain('data-studio-try-full-frame-preview');
    const stillHeld = renderCard([{ ...protectedRun, continuity: { ...protectedRun.continuity, maxAttempts: 1, fullFramePreview: true } }]);
    expect(stillHeld).toContain(studio.continuous.holdRecovery.stillHeld);
    expect(stillHeld).not.toContain(studio.continuous.holdRecovery.protectedArea);
    expect(stillHeld).not.toContain('data-studio-try-full-frame-preview');
    const missingOutput = renderCard([{ ...run, autoProgress: { ...run.autoProgress!, reason: 'error', editScope: 'full' } }]);
    expect(missingOutput).toContain('data-studio-retry-current-page');
    expect(missingOutput).not.toContain('data-studio-illustration-scope-hold');
    const attempt = rejected(1);
    attempt.editRects = [{ x: .12, y: .12, width: .15, height: .15 }, { x: .7, y: .7, width: .15, height: .15 }];
    attempt.review.comparison = { verdict: 'uncertain', reason: 'One seam is difficult to see.' };
    const split = { ...run, autoProgress: { ...run.autoProgress!, attempt: 1, editScope: 'split' as const, attempts: [attempt] } };
    const process = renderToStaticMarkup(<IllustrationProcessDialog assets={assets} job={split} runs={[split]} initialAttempt={1} close={vi.fn()} />);
    expect(process).toContain(studio.illustrationBaseline.reviewKeptArtwork);
    expect(process).toContain(`data-studio-continuous-scope="split">${studio.continuous.scope.split}`);
    expect(process).toContain(studio.continuous.splitReview.uncertain);
    expect(process).toContain(attempt.review.comparison.reason);
  });

  it.each(['en-US', 'zh-CN'] as const)('shows the hold reason and exposes evidence and the selected rejected attempt pin in %s', lang => {
    language.selected = lang;
    const labels = (lang === 'en-US' ? enUS : zhCN).studio.illustrationBaseline;
    const second = rejected(2);
    second.review.baselineAssessment = { change: { status: 'pass', observation: 'The requested lantern changed.' },
      aspects: ILLUSTRATION_BASELINE_ASPECTS.map(aspect => ({ aspect, status: aspect === 'expression' ? 'uncertain' : 'pass',
        observation: 'The distant face is indistinct.' })) };
    const anchored = { ...job, baseline: { reference: `style-ref-${'a'.repeat(64)}.png` }, autoProgress: { ...job.autoProgress!,
      baselineHold: { reason: 'uncertain' as const, aspect: 'expression' as const }, attempts: [rejected(1), second] } };
    const card = renderCard([anchored]);
    expect(card).toContain('data-studio-baseline-hold="uncertain"');
    expect(card).toContain(labels.keptArtwork);
    expect(card).not.toContain('data-studio-adopt-image');
    const laterAnchor = { ...anchored, id: 'repinned-run', variant: 2, baseline: { reference: `style-ref-${'b'.repeat(64)}.png` } };
    const process = renderToStaticMarkup(<IllustrationProcessDialog assets={assets} job={anchored} runs={[anchored, laterAnchor]} initialAttempt={2}
      close={vi.fn()} pin={{ pinned: true, pending: false, apply: vi.fn() }} />);
    expect(process).toContain(`aria-label="${labels.replaceAttempt}" disabled="" data-studio-pin-attempt="2"`);
    expect(process).toContain(assets.image(anchored.baseline.reference));
    expect(process).not.toContain(assets.image(laterAnchor.baseline.reference));
    expect(process).not.toContain(assets.image(job.original!));
    expect(process).toContain(`<figcaption>${labels.label}</figcaption>`);
    expect(process).toMatch(/aria-pressed="false" aria-controls="[^"]+" data-studio-compare-start="true"/);
    expect(process).toContain(`>${labels.startingArtwork}</button>`);
    expect(process).toContain('data-studio-process-comparison-source="baseline"');
    expect(process).toContain(`<summary>${labels.reviewKeptArtwork}</summary>`);
    expect(process.match(/data-studio-open-artwork-preview="true"/g)).toHaveLength(2);
    expect(process.match(/data-studio-baseline-aspect=/g)).toHaveLength(8);
    expect(process).toContain('data-studio-baseline-aspect="expression"');
    expect(process).toContain('The distant face is indistinct.');
    const emptySlot = { ...anchored, original: undefined };
    const fromReference = renderToStaticMarkup(<IllustrationProcessDialog assets={assets} job={emptySlot} runs={[emptySlot]}
      initialAttempt={2} close={vi.fn()} />);
    expect(fromReference).toContain(assets.image(anchored.baseline.reference));
    expect(fromReference).toContain('data-studio-process-comparison-source="baseline"');
    expect(fromReference).not.toContain('data-studio-compare-start');
    expect(fromReference).not.toContain(labels.reviewKeptArtwork);
  });

  it('shows an actual rejected thumbnail with compact choices and details available through a comparison dialog', () => {
    language.selected = 'zh-CN';
    const card = renderCard([job]);
    expect(card).toContain('data-studio-rendered-attempts="2"');
    expect(card).toContain('data-studio-illustration-attempt-preview="1"');
    expect(card).toContain(assets.generated('attempt-1.png'));
    expect(card).toMatch(/data-studio-open-artwork-preview="true"[^>]*><img src="[^"]+\/generated-images\/attempt-1\.png"/);
    const process = zhCN.studio.illustrationAttempts.process;
    expect(card).toContain(`class="studio-icon-button" data-studio-view-illustration-process="true" title="${process}" aria-label="${process}"`);
    expect(card).toContain('lucide-workflow');
    expect(card).not.toContain(`>${process}</button>`);
    expect(card).toContain('data-studio-illustration-attempt-select');
    expect(card).toContain('已出图 2 次');
    expect(card).not.toContain(zhCN.studio.autoRefine.limit);
    expect(card).not.toContain('data-studio-illustration-attempt-verdict');
    expect(card).not.toContain('data-studio-adopt-image');
    expect(card).not.toContain(observed);
    expect(card).not.toContain('<dialog');

    const comparison = renderToStaticMarkup(<IllustrationProcessDialog assets={assets} job={job} runs={[job]}
      initialAttempt={1} close={vi.fn()} />);
    expect(comparison).toContain('data-studio-illustration-process-dialog');
    expect(comparison).toContain('data-studio-illustration-process-comparison');
    expect(comparison).toContain(assets.image('original.png'));
    expect(comparison).toContain(assets.generated('attempt-1.png'));
    expect(comparison.match(/data-studio-open-artwork-preview="true"/g)).toHaveLength(2);
    expect(comparison).not.toContain(assets.generated('attempt-2.png'));
    expect(comparison).toContain('data-studio-illustration-attempt-choice="1" aria-pressed="true"');
    expect(comparison).toContain('data-studio-illustration-attempt-choice="2" aria-pressed="false"');
    expect(comparison).toContain('<details data-studio-illustration-attempt-review="true">');
    expect(comparison).toContain(zhCN.studio.autoRefine.limit);
    expect(comparison).toContain(observed);
    expect(comparison).not.toContain('data-studio-adopt-image');
  });

  it('offers the same direct preview for a rendered image still undergoing visual review', () => {
    const reviewing: IllustrationJob = { ...job, status: 'drawing',
      autoProgress: { phase: 'reviewing', attempt: 1, attempts: [{ attempt: 1, candidate: 'working.png', status: 'reviewing' }] } };
    const card = renderCard([reviewing]);
    expect(card).toMatch(/data-studio-open-artwork-preview="true"[^>]*><img src="[^"]+\/generated-images\/working\.png"/);
    expect(card).toContain(`data-studio-stop-illustration="${reviewing.id}"`);
    expect(card).not.toContain('data-studio-adopt-image');
    expect(card).not.toContain('data-studio-adopt-attempt');
  });

  it.each(['en-US', 'zh-CN'] as const)('offers the same localized asset recovery on plain and reviewed cards in %s', lang => {
    language.selected = lang;
    const studio = (lang === 'en-US' ? enUS : zhCN).studio;
    const first = rejected(1);
    const second = rejected(2);
    const missing: IllustrationJob = { ...job, status: 'review', candidate: first.candidate,
      candidatePreviews: { [first.candidate]: { revision: 3, status: 'unavailable' } } };
    const reviewed = { ...missing, autoProgress: { ...job.autoProgress!, preferred: first, attempts: [first, second] } };
    const plain = { ...missing, restyle: undefined, autoProgress: undefined };
    for (const candidate of [plain, reviewed]) {
      const card = renderCard([candidate]);
      expect(card).toContain(assets.generated(first.candidate) + '?preview=3');
      expect(card).toContain(`role="alert" data-studio-candidate-unavailable="true">${studio.candidateUnavailable}`);
      expect(card).toContain(`data-studio-reload-candidate-preview="true">${studio.reloadCandidatePreview}`);
      expect(card).toContain(`data-studio-redraw-candidate="true">${studio.redrawCandidate}`);
    }
    const reviewWithTransientFailure = { ...reviewed, candidatePreviews: undefined, error: 'Could not save this image.' };
    expect(renderCard([reviewWithTransientFailure]))
      .toContain('role="alert" data-studio-adopt-image-error="true">Could not save this image.');
    expect(renderCard([reviewWithTransientFailure])).not.toContain('data-studio-redraw-candidate');
    const process = (attempt: number) => renderToStaticMarkup(<IllustrationProcessDialog assets={assets}
      job={reviewed} runs={[reviewed]} initialAttempt={attempt} close={vi.fn()} queue={emptyQueue} />);
    expect(process(1)).toContain('data-studio-reload-candidate-preview');
    expect(process(2)).toContain(assets.generated(second.candidate));
    expect(process(2)).not.toContain('data-studio-reload-candidate-preview');
  });

  it.each(['en-US', 'zh-CN'] as const)('offers a local image-only choice and exact modal action in %s', lang => {
    language.selected = lang;
    const labels = (lang === 'en-US' ? enUS : zhCN).studio.illustrationAttempts;
    const first = rejected(1);
    const second = rejected(2);
    const reason = 'The composition is less balanced and the lantern edges are blurry.';
    const actionable = { ...job, manualAdoptionAvailable: true, autoProgress: { ...job.autoProgress!, preferred: first,
      attempts: [first, { ...second, review: { ...second.review, comparison: { verdict: 'worse' as const, reason } } }] } };
    const card = renderCard([actionable], false);
    expect(card).toContain('data-studio-adopt-attempt="1" disabled="" aria-describedby=');
    expect(card).toContain(`title="${labels.manualHint}">${labels.manualAdopt}</button>`);
    expect(card).toMatch(/<option value="2">/);
    expect(card).not.toContain('data-studio-adopt-image');
    expect(renderCard([job])).not.toContain('data-studio-adopt-attempt');
    const latest = { ...actionable, id: 'job-2', variant: 2 };
    const comparison = renderToStaticMarkup(<IllustrationProcessDialog assets={assets} job={actionable} runs={[actionable, latest]}
      initialAttempt={2} close={vi.fn()} adoptAttempt={vi.fn()} />);
    expect(comparison).toContain('data-studio-adopt-attempt="2"');
    expect(comparison).not.toContain('data-studio-adopt-attempt="1"');
    expect(comparison).toContain('data-studio-illustration-run');
    expect(comparison).toContain(assets.generated('attempt-2.png'));
    expect(comparison).toContain(`data-studio-illustration-comparison="worse">${labels.comparison.worse} · ${reason}`);
  });

  it('opens the retained preview when it differs from the first or last render', () => {
    const preferred = rejected(2);
    const run = { ...job, autoProgress: { ...job.autoProgress!, attempt: 3, preferred, attempts: [rejected(1), preferred, rejected(3)] } };
    expect(renderCard([run])).toContain('data-studio-illustration-attempt-preview="2"');
    const comparison = renderToStaticMarkup(<IllustrationProcessDialog assets={assets} job={run} runs={[run]}
      initialAttempt={0} close={vi.fn()} />);
    expect(comparison).toContain('data-studio-illustration-attempt-choice="2" aria-pressed="true"');
  });

  it('marks only the manually adopted ordinal when two rendered rounds share an image', () => {
    language.selected = 'zh-CN';
    const first = rejected(1);
    const second = { ...rejected(2), candidate: first.candidate };
    const applied: IllustrationJob = { ...job, status: 'applied', candidate: first.candidate, manualAdoptedAttempt: 1,
      autoProgress: { ...job.autoProgress!, attempts: [first, second] } };
    const card = renderCard([applied]);
    expect(card).toContain('data-studio-manual-adopted-attempt="1"');
    expect(card).toContain('data-studio-illustration-attempt-preview="1"');
    expect(card).toContain('第 1 次 · 已手动采用');
    expect(card).not.toContain('第 2 次 · 已手动采用');
    const comparison = renderToStaticMarkup(<IllustrationProcessDialog assets={assets} job={applied}
      runs={[applied]} initialAttempt={1} close={vi.fn()} />);
    expect(comparison).toContain('data-studio-illustration-attempt-verdict="manuallyAdopted"');
    expect(comparison).toContain(observed);
    expect(comparison).not.toContain('data-studio-adopt-attempt');
  });

  it('starts with the eligible best ahead of a newer rejection and labels an adopted past version accurately', () => {
    const review = { checks: [{ id: requirement.id, dimension: requirement.dimension, status: 'pass' as const, observation: 'In place.' }] };
    const best = { attempt: 1, candidate: 'attempt-1.png', review };
    const first: IllustrationAttempt = { ...best, status: 'reviewed', decision: 'eligible', regressed: [] };
    const ready: IllustrationJob = { ...job, status: 'review', candidate: first.candidate, manualAdoptionAvailable: true,
      autoProgress: { ...job.autoProgress!, best, attempts: [first, rejected(2)] } };
    const card = renderCard([ready]);
    expect(card).toContain('data-studio-illustration-attempt-preview="1"');
    expect(card).toContain('studio.illustrationAttempts.status.best');
    expect(card).toContain('data-studio-adopt-image');
    expect(card).not.toContain('data-studio-adopt-attempt');
    expect(card).toMatch(/<option value="2">/);
    const rejectedSelection = renderToStaticMarkup(<IllustrationProcessDialog assets={assets} job={ready}
      runs={[ready]} initialAttempt={2} close={vi.fn()} adoptAttempt={vi.fn()} />);
    expect(rejectedSelection).toContain('data-studio-adopt-attempt="2"');
    expect(rejectedSelection).not.toContain('data-studio-adopt-image');

    const past = renderCard([{ ...ready, status: 'applied' }]);
    expect(past).toContain('data-studio-past-illustration-runs');
    expect(past).toContain('data-studio-illustration-attempt-preview="1"');
    expect(past).not.toContain('data-studio-adopt-image');
    const comparison = renderToStaticMarkup(<IllustrationProcessDialog assets={assets} job={{ ...ready, status: 'applied' }} runs={[]}
      initialAttempt={1} close={vi.fn()} />);
    expect(comparison).toContain('data-studio-illustration-attempt-verdict="applied"');
    expect(comparison).toContain(assets.image('attempt-1.png'));
  });

  it.each(['en-US', 'zh-CN'] as const)('uses a neutral completion and differences for an advisory-only review in %s', lang => {
    language.selected = lang;
    const labels = (lang === 'en-US' ? enUS : zhCN).studio.autoRefine;
    const reviewed = rejected(1);
    const checklist = [{ ...requirement, required: false, source: 'reference' as const }];
    const run = { ...job, autoProgress: { ...job.autoProgress!, reason: 'passed' as const, checklist, attempts: [reviewed] } };
    const markup = renderToStaticMarkup(<IllustrationProcessDialog assets={assets} job={run} runs={[run]}
      initialAttempt={1} close={vi.fn()} />);
    expect(markup).toContain(labels.finished);
    expect(markup).toContain(labels.difference);
    expect(markup).toContain(`${labels.source.reference} · ${labels.advisory}`);
    expect(markup).not.toContain(labels.passed);
    expect(markup).not.toContain(labels.check.fix);
  });
});

it.each(['en-US', 'zh-CN'] as const)('explains a grounded hard check and an advisory difference in review details in %s', lang => {
  language.selected = lang;
  const labels = (lang === 'en-US' ? enUS : zhCN).studio.autoRefine;
  const quote = 'Keep the lantern round.';
  const checklist: IllustrationCheck[] = [
    { id: 'check-1', source: 'request', requirement: 'Round lantern frame', required: true, quote },
    { id: 'check-2', source: 'previous', requirement: 'Amber scarf', required: false },
  ];
  const job: IllustrationJob = {
    id: 'job-provenance', workspaceId: 'book', language: lang, variant: 1, status: 'review', instructions: '',
    page: { id: 'page-1', index: 1, role: 'body', scene: '', text: '', number: 1, hasImage: true, isBackCover: false,
      printOnly: false, editable: true, imageAdjustments: {} as IllustrationJob['page']['imageAdjustments'] },
    autoProgress: { phase: 'finished', attempt: 1, reason: 'blocked', checklist, latest: { attempt: 1, regressed: [], checks: [
      { id: 'check-1', status: 'uncertain', observation: 'The frame is hidden.' },
      { id: 'check-2', status: 'fix', observation: 'The scarf is red.' },
    ] } },
  };
  const markup = renderToStaticMarkup(<AutoRefinementFeedback job={job} />);
  expect(markup).toContain(`<details><summary>${labels.feedback}</summary>`);
  expect(markup).toContain(`data-studio-check-source="request" data-studio-check-priority="required">${labels.source.request} · ${labels.required}`);
  expect(markup).toContain(`data-studio-check-quote="true">${quote}</q>`);
  expect(markup).toContain(labels.check.uncertain);
  expect(markup).toContain(`data-studio-check-source="previous" data-studio-check-priority="advisory">${labels.source.previous} · ${labels.advisory}`);
  expect(markup).toContain(labels.difference);
  expect(markup).not.toContain('data-studio-continuous-rollback');
  expect(markup).not.toContain(labels.check.fix);
});

it.each(['en-US', 'zh-CN'] as const)('shows independent verdicts for the retained restyle candidate in %s', lang => {
  language.selected = lang;
  const studio = (lang === 'en-US' ? enUS : zhCN).studio;
  const checks = [
    { id: 'check-1', requirement: 'Keep the lantern on the bridge', required: true, dimension: 'structure' as const },
    { id: 'check-2', requirement: 'Match the chalk texture', required: true, dimension: 'style' as const },
  ];
  const job: IllustrationJob = {
    id: 'job', workspaceId: 'book', language: lang, variant: 1, status: 'review', instructions: '',
    page: { id: 'page-1', index: 1, role: 'body', scene: '', text: '', number: 1, hasImage: true, isBackCover: false,
      printOnly: false, editable: true, imageAdjustments: {} as IllustrationJob['page']['imageAdjustments'] },
    restyle: { styleSource: 'project', maxAttempts: 2 },
    autoProgress: { phase: 'finished', attempt: 2, reason: 'limit', checklist: checks,
      best: { candidate: 'latest-best.png', attempt: 1, review: { checks: [
        { id: 'check-1', status: 'pass', observation: 'Lantern is in place', dimension: 'structure' },
        { id: 'check-2', status: 'fix', observation: 'The texture is glossy', dimension: 'style' },
      ] } } },
  };
  const markup = renderToStaticMarkup(<AutoRefinementFeedback job={job} />);
  expect(markup).toMatch(/data-studio-restyle-dimension="structure"[^]*?data-check-status="pass"/);
  expect(markup).toMatch(/data-studio-restyle-dimension="style"[^]*?data-check-status="fix"/);
  expect(markup).toContain(studio.restyle.dimension.structure);
  expect(markup).toContain(studio.restyle.dimension.style);
  expect(markup).toContain(studio.restyle.source.project);
  expect(markup).toContain('<details>');
  expect(markup).toContain('The texture is glossy');
});
