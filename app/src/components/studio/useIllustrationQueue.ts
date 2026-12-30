import { invoke } from '@tauri-apps/api/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { localizeAppError } from '../../i18n';
import { subscribeExternalProjectUpdates } from '../../project/externalUpdates';
import { sameProjectValue } from '../../project/history';
import { resolveProjectLanguageState } from '../../project/languages';
import type { IllustrationBaseline, ProjectState, RegionRect } from '../../project/model';
import { getIllustrationBaseline, getIllustrationContinuity, getStoryboard, isIllustrationLockedRequirements,
  isStoryboardReferenceFilename, storyboardStyleReferences } from '../../project/storyboard';
import {
  getStudioImageRegion, isIllustrationAutoRefine, isIllustrationRestyle, isStudioAttachments, isStudioGeneratedImageFilename, isStudioImageFilename, isStudioSceneText,
  validStudioRestylePlan, type IllustrationAutoRefine, type IllustrationRestyle, type StudioAction, type StudioContext, type StudioDockProps,
  type StudioImageRegionContext, type StudioPageContext,
} from '../../storyboard/contract';
import { codexModelParams, type CodexStudioSelection } from './studioModels';
import { boundedExplicitUserInstructions, hasTurnStyleReferences, storyIllustrationReferences,
  type IllustrationRequest, type IllustrationUserInput } from './studioRequests';
import { buildStoryPages, layoutStoryPageText } from '../../utils/storyPageRenderer';
import { notifyIllustrationReady, type IllustrationNotificationTarget, type NotifiedIllustrationView } from './illustrationNotifications';
import { drawIllustrationRestyle, planIllustrationRestyle, reviewIllustrationRestyle, type IllustrationRestylePlan, type RestyleSceneDraft } from './illustrationRestyle';
import {
  acceptedBaselineRequestQuotes, approvedIllustrationRequirements, confirmedSupersededLocks, DEFAULT_CONTINUOUS_ATTEMPTS, hasPassedIllustrationBaseline,
  planIllustrationContinuity, planIllustrationReview, readIllustrationEditRect,
  reviewIllustrationContinuity, reviewIllustrationVariant, runIllustrationRefinement,
  type IllustrationAttempt, type IllustrationLocalEdit, type IllustrationReviewBasis, type IllustrationVariant, type RefinementProgress,
} from './illustrationRefinement';

type JobStatus = 'queued' | 'drawing' | 'applying' | 'review' | 'applied' | 'kept' | 'failed';
type CandidatePreviewEvent = 'loaded' | 'failed' | 'reload';
type CandidatePreviewState = { revision: number; status: 'ready' | 'unavailable' | 'reloading' };
const SERVICE_ERRORS = new Set([
  'CODEX_LOGIN_REQUIRED', 'CODEX_ISOLATION_UNAVAILABLE', 'CODEX_MODEL_INVALID', 'CODEX_MODELS_UNAVAILABLE',
  'CODEX_NOT_FOUND', 'CODEX_TOOL_BLOCKED', 'CODEX_IMAGE_PERMISSION_REQUIRED', 'CODEX_IMAGE_OUTPUT_MISSING',
]);
const PROMOTION_ASSET_ERRORS = new Set([
  'CODEX_IMAGE_SOURCE_MISSING', 'CODEX_IMAGE_VARIANT_INVALID', 'CODEX_IMAGE_INVALID', 'CODEX_IMAGE_SIZE_INVALID',
  'CODEX_IMAGE_DIMENSIONS_INVALID',
]);
class CandidateAssetError extends Error {}

export interface IllustrationJob extends IllustrationUserInput {
  id: string;
  workspaceId: string;
  language: string;
  page: StudioPageContext;
  region?: StudioImageRegionContext;
  /** The stored page source, including its blank or storyboard-placeholder marker. */
  pageSource?: string;
  original?: string;
  baseline?: IllustrationBaseline;
  baselineInvalidated?: boolean;
  transferInvalidated?: boolean;
  instructions: string;
  review?: boolean;
  originRequestId?: string;
  retryRootId?: string;
  decisionRevision?: string;
  attachments?: string[];
  references?: string[];
  variant: number;
  selection?: CodexStudioSelection;
  plannedScene?: string;
  refinement?: { scene: string; candidateId?: string; candidateImage?: string; preparedScene?: string; preparedSceneIsDraft?: boolean };
  autoRefine?: IllustrationAutoRefine;
  continuity?: { maxAttempts: number; draft?: RestyleSceneDraft; protectUnchangedAreas?: boolean; fullFramePreview?: boolean };
  restyle?: IllustrationRestyle;
  restyleDraft?: RestyleSceneDraft;
  autoProgress?: RefinementProgress;
  recordedAttemptCount?: number;
  status: JobStatus;
  stopState?: 'stopping' | 'stopped';
  startedAt?: number;
  candidate?: string;
  candidatePreviews?: Record<string, CandidatePreviewState>;
  proposedScene?: string;
  manualAdoptingAttempt?: number;
  manualAdoptedAttempt?: number;
  manualAdoptionError?: { attempt: number; message: string };
  manualAdoptionAvailable?: boolean;
  appearance?: string;
  stale?: boolean;
  error?: string;
}

export function renderedIllustrationAttemptCount(job: Pick<IllustrationJob, 'autoProgress' | 'recordedAttemptCount'>) {
  return job.autoProgress?.attempts?.length ?? job.recordedAttemptCount ?? 0;
}

export function illustrationScopeHeld(job: IllustrationJob) {
  return job.status === 'failed' && Boolean(job.continuity) && job.autoProgress?.reason === 'blocked'
    && job.autoProgress.editScope === 'hold' && job.autoProgress.attempt === 0;
}

export function canTryFullFrameIllustrationPreview(job: IllustrationJob) {
  return illustrationScopeHeld(job) && job.continuity?.protectUnchangedAreas === true && !job.continuity.fullFramePreview
    && Boolean((job.original || job.refinement?.candidateImage)
    && (job.explicitUserInstructions || job.explicitUserClarification));
}

export function illustrationJobForResult(jobs: readonly IllustrationJob[], originRequestId: string,
  target: { workspaceId: string; language: string; pageId: string; regionId?: string }) {
  const matching = jobs.filter(job => job.originRequestId === originRequestId && job.workspaceId === target.workspaceId
    && job.language === target.language && job.page.id === target.pageId && (target.regionId === undefined || job.region?.id === target.regionId));
  matching.reverse();
  return matching.find(manuallyAdopted)
    ?? matching.find(job => renderedIllustrationAttemptCount(job) > 0 || job.status === 'review' && job.candidate)
    ?? matching[0];
}

function isCompletedJob(job: IllustrationJob) {
  return job.status === 'applied' || job.status === 'kept';
}

function manuallyAdopted(job: IllustrationJob) {
  return job.status === 'applied' && job.manualAdoptedAttempt !== undefined;
}

function retainReplacedJob(job: IllustrationJob) {
  return renderedIllustrationAttemptCount(job) > 0 ? [{ ...job, status: 'kept' as const }] : [];
}

type IllustrationCandidate = Pick<IllustrationVariant, 'candidate'>;
type IllustrationAdoption = IllustrationCandidate & { manualAttempt?: number };
type IllustrationPinSource = { filename: string; jobId?: string; attempt?: number };

function previewBlocksCandidate(job: IllustrationJob, filename?: string) {
  const status = filename && job.candidatePreviews?.[filename]?.status;
  return status === 'unavailable' || status === 'reloading';
}

function hasCandidate(job: IllustrationJob, filename: string) {
  return job.candidate === filename || job.autoProgress?.attempts?.some(attempt => attempt.candidate === filename);
}

function unavailableCandidatePreview(job: IllustrationJob, filename: string) {
  const revision = job.candidatePreviews?.[filename]?.revision ?? 0;
  return { ...job.candidatePreviews, [filename]: { revision, status: 'unavailable' as const } };
}

export function canAdoptReviewedAttempt(job: IllustrationJob, attempt: IllustrationAttempt) {
  return job.status === 'review' && !job.stale && attempt.status === 'reviewed' && attempt.decision === 'eligible'
    && job.autoProgress?.best?.attempt === attempt.attempt && job.candidate === attempt.candidate
    && (!job.baseline || hasPassedIllustrationBaseline(job.autoProgress, attempt.candidate));
}

export function sceneForIllustrationAdoption(job: IllustrationJob, filename = job.candidate): string | undefined {
  if (!filename) return undefined;
  if (job.autoRefine || job.continuity || job.restyle || job.autoProgress) {
    const best = job.autoProgress?.best;
    return best?.candidate === filename ? best.review?.adoptableScene : undefined;
  }
  // A first draw may use the author's explicit draft or the standalone tool scene.
  if (job.original || job.refinement?.candidateId || job.refinement?.candidateImage) return undefined;
  const explicit = job.plannedScene ?? (job.refinement?.preparedSceneIsDraft ? job.refinement.preparedScene : undefined);
  return isStudioSceneText(explicit) && explicit.trim() ? explicit : undefined;
}

function stagedIllustration(job: IllustrationJob, { candidate }: IllustrationCandidate) {
  return { candidate, proposedScene: sceneForIllustrationAdoption(job, candidate) };
}

export interface IllustrationSnapshot {
  project: ProjectState;
  context: StudioContext;
}

type IllustrationEditor = Pick<StudioDockProps, 'context' | 'project' | 'apply' | 'enabled'>
  & Partial<Pick<StudioDockProps, 'getProjectSnapshot' | 'prepareGeneration'>>;

type NotifiedIllustration = IllustrationNotificationTarget & { image: string; applied: boolean };

interface RunningJob {
  id: string;
  pageId: string;
  regionId?: string;
  requestId: string;
  cancelled: boolean;
  sent: boolean;
  phase: 'drawing' | 'applying';
  stopReason?: 'stopped' | 'disconnected' | 'requested';
}

function readStudioContext(props: Pick<StudioDockProps, 'context'>) {
  try {
    return props.context();
  } catch {
    return null;
  }
}

type IllustrationTargetResolution = { page: StudioPageContext; region?: StudioImageRegionContext; error?: never }
  | { page?: StudioPageContext; error: 'studio.illustrationPageMissing' | 'studio.illustrationRegionMissing' | 'studio.illustrationLayoutChanged'
    | 'studio.targetUnavailable' | 'studio.illustrationRetryLanguage' };

function resolveIllustrationTarget(context: StudioContext, pageId: string, regionId?: string): IllustrationTargetResolution {
  const page = context.pages.find(candidate => candidate.id === pageId);
  if (!page) return { error: 'studio.illustrationPageMissing' };
  const region = getStudioImageRegion(context, pageId, regionId);
  if (regionId !== undefined && !region) return { page, error: 'studio.illustrationRegionMissing' };
  if (regionId === undefined && page.composed) return { page, error: 'studio.illustrationLayoutChanged' };
  return { page, region };
}

function resolveJobIllustrationTarget(job: Pick<IllustrationJob, 'workspaceId' | 'language' | 'page' | 'region'>, context: StudioContext): IllustrationTargetResolution {
  if (job.workspaceId !== context.workspaceId) return { error: 'studio.targetUnavailable' };
  if (job.language !== context.language) return { error: 'studio.illustrationRetryLanguage' };
  return resolveIllustrationTarget(context, job.page.id, job.region?.id);
}

function captureJob(
  project: ProjectState, context: StudioContext, request: IllustrationRequest, selection: CodexStudioSelection, protectUnchangedAreas = false,
): Omit<IllustrationJob, 'variant'> | null {
  const target = resolveIllustrationTarget(context, request.pageId, request.regionId);
  if (target.error || (request.attachments !== undefined && !isStudioAttachments(request.attachments))) return null;
  const { page, region } = target;
  const original = region ? region.source : page.hasImage ? project.visible_images[page.index] : undefined;
  if (original !== undefined && !isStudioImageFilename(original)) return null;
  const baseline = getIllustrationBaseline(getStoryboard(project), page.id, region?.id);
  const autoRefine = request.autoRefine;
  if (autoRefine !== undefined && (!isIllustrationAutoRefine(autoRefine) || request.review === false)) return null;
  if (request.review === false && region && original) return null;
  const restyle = request.restyle;
  const continuous = !restyle && Boolean(original || request.candidateId || baseline);
  if (restyle !== undefined && (!isIllustrationRestyle(restyle) || !validStudioRestylePlan([request]) || !original
      || !hasTurnStyleReferences(restyle, request.attachments)
      || (restyle.styleSource === 'project' && !context.style.trim()
        && !storyboardStyleReferences(getStoryboard(project)).some(file => file !== original && isStudioImageFilename(file))))) return null;
  const explicitUserInstructions = boundedExplicitUserInstructions(request.explicitUserInstructions);
  const explicitUserClarification = boundedExplicitUserInstructions(request.explicitUserClarification);
  const job: Omit<IllustrationJob, 'variant'> = {
    id: crypto.randomUUID(),
    workspaceId: context.workspaceId,
    language: context.language,
    page,
    region,
    pageSource: region ? undefined : project.visible_images[page.index],
    original,
    ...(baseline && { baseline }),
    instructions: request.instructions,
    ...(explicitUserInstructions && { explicitUserInstructions }),
    ...(explicitUserClarification && { explicitUserClarification }),
    review: request.review,
    originRequestId: request.originRequestId,
    ...(request.attachments?.length && { attachments: [...request.attachments] }),
    references: storyIllustrationReferences(project, page.index, original, region?.id).references,
    plannedScene: request.proposedScene ?? request.scene,
    selection: selection.model ? { ...selection } : undefined,
    ...(!continuous && autoRefine && { autoRefine: { maxAttempts: autoRefine.maxAttempts } }),
    ...(continuous && { continuity: { maxAttempts: autoRefine?.maxAttempts ?? DEFAULT_CONTINUOUS_ATTEMPTS,
      ...(protectUnchangedAreas && { protectUnchangedAreas }),
      ...(request.preparedSceneIsDraft && request.proposedScene !== undefined
        && { draft: { base: region?.scene ?? page.scene, text: request.proposedScene } }) } }),
    ...(restyle && { restyle: structuredClone(restyle) }),
    ...(restyle && request.preparedSceneIsDraft && request.proposedScene !== undefined
      && { restyleDraft: { base: region?.scene ?? page.scene, text: request.proposedScene } }),
    status: 'queued',
  };
  if (region || autoRefine || restyle || continuous) job.appearance = illustrationAppearance(job, { project, context }, page.index);
  return job;
}

function targetKey(job: Pick<IllustrationJob, 'page' | 'region'>) {
  return JSON.stringify([job.page.id, job.region?.id]);
}

function sameTarget(job: Pick<IllustrationJob, 'page' | 'region'>, pageId: string, regionId?: string) {
  return job.page.id === pageId && job.region?.id === regionId;
}

function illustrationMutationKey(workspaceId: string, pageId: string, regionId?: string) {
  return JSON.stringify([workspaceId, pageId, regionId]);
}

function baselineBasis(baseline?: IllustrationBaseline) {
  return JSON.stringify([baseline?.reference, baseline?.accepted_changes ?? [], baseline?.accepted_restyle === true]);
}

function regionAspect(region: StudioImageRegionContext, context: Pick<StudioContext, 'canvasWidth' | 'canvasHeight'>) {
  return region.rect.width * context.canvasWidth / (region.rect.height * context.canvasHeight);
}

function sameRegionBasis(left: StudioImageRegionContext, right: StudioImageRegionContext) {
  return left.id === right.id && left.source === right.source && left.scene === right.scene
    && Math.abs(left.rect.width / left.rect.height - right.rect.width / right.rect.height) <= 1e-9;
}

function illustrationAppearance(job: Pick<IllustrationJob, 'attachments' | 'page' | 'region' | 'autoRefine' | 'restyle' | 'continuity'>,
  snapshot: IllustrationSnapshot, pageIndex: number) {
  const { context, project } = snapshot;
  const board = getStoryboard(project);
  const savedDetails = getIllustrationContinuity(board, job.page.id, job.region?.id);
  const anchor = baselineBasis(getIllustrationBaseline(board, job.page.id, job.region?.id));
  if (job.restyle) return JSON.stringify([
    context.canvasWidth, context.canvasHeight,
    job.restyle.styleSource === 'project' ? [context.style, board.preset_style_sample, storyboardStyleReferences(board)] : job.restyle.styleAttachmentFilenames,
    board.characters, savedDetails, anchor,
  ]);
  // Neighboring art is snapshotted as a reference when the request is created.
  // Adopting a new illustration elsewhere must not change this job's basis.
  return JSON.stringify([context.style, storyboardStyleReferences(board), board.characters,
    job.region && !job.autoRefine && !job.continuity ? regionAspect(job.region, context) : [context.canvasWidth, context.canvasHeight],
    !job.region && context.pages[pageIndex]?.role === 'cover' ? context.author : '', job.attachments ?? [], board.preset_style_sample,
    job.continuity ? savedDetails : undefined, anchor]);
}

function illustrationCaption(page: StudioPageContext, region?: StudioImageRegionContext) {
  return region ? (page.regions ?? []).flatMap(item => item.kind === 'text' ? [item.text] : [])
    .filter(Boolean).join('\n\n').slice(0, 8000) : page.text;
}

function illustrationTextLayout(page: StudioPageContext) {
  return [page.hideText, page.textStyle, page.authorTextStyle, page.regions?.filter(region => region.kind === 'text')];
}

function illustrationTargetMatches(job: Pick<IllustrationJob, 'workspaceId' | 'language' | 'page' | 'region' | 'original' | 'pageSource' | 'appearance'
  | 'attachments' | 'autoRefine' | 'restyle' | 'continuity' | 'baseline' | 'baselineInvalidated' | 'transferInvalidated'>,
  snapshot: IllustrationSnapshot) {
  const { context, project } = snapshot;
  const target = resolveJobIllustrationTarget(job, context);
  if (target.error) return false;
  const { page, region } = target;
  if (job.transferInvalidated || job.baselineInvalidated
    || baselineBasis(job.baseline) !== baselineBasis(getIllustrationBaseline(getStoryboard(project), page.id, job.region?.id))) return false;
  const reviewed = job.autoRefine || job.restyle || job.continuity;
  if (reviewed && !sameProjectValue(illustrationTextLayout(job.page), illustrationTextLayout(page))) return false;
  if (job.region) {
    if (!region) return false;
    const originalRegion = job.region;
    return sameRegionBasis(originalRegion, region)
      && (!(job.restyle || job.continuity) || (['x', 'y', 'width', 'height'] as const).every(field => region.rect[field] === originalRegion.rect[field]))
      && (!reviewed || illustrationCaption(job.page, originalRegion) === illustrationCaption(page, region))
      && (!job.appearance || job.appearance === illustrationAppearance(job, snapshot, page.index));
  }
  const image = page.hasImage ? project.visible_images[page.index] : undefined;
  return image === job.original && page.role === job.page.role && page.isBackCover === job.page.isBackCover
    && (job.pageSource === undefined || project.visible_images[page.index] === job.pageSource)
    && page.scene === job.page.scene && page.text === job.page.text
    && (!job.appearance || job.appearance === illustrationAppearance(job, snapshot, page.index));
}

function readIllustrationSnapshot(live: IllustrationEditor): IllustrationSnapshot | null {
  const context = readStudioContext(live);
  const project = live.getProjectSnapshot ? live.getProjectSnapshot() : context && { workspace_id: context.workspaceId, state: live.project };
  if (!context || project?.workspace_id !== context.workspaceId || context.lastModified !== project.state.last_modified) return null;
  return { project: project.state, context };
}

function matchingLiveContext(job: IllustrationJob, live: IllustrationEditor) {
  const snapshot = readIllustrationSnapshot(live);
  return snapshot && illustrationTargetMatches(job, snapshot) ? snapshot.context : null;
}

function findCapturedReviewCandidate(jobs: IllustrationJob[], base: IllustrationJob) {
  const source = jobs.find(item => item.id === base.id && item.status === 'review' && item.page.id === base.page.id
    && item.region?.id === base.region?.id
    && item.workspaceId === base.workspaceId && item.language === base.language && item.variant === base.variant);
  return source?.candidate && !source.transferInvalidated && source.candidate === base.candidate && source.proposedScene === base.proposedScene
    && !previewBlocksCandidate(source, source.candidate)
    ? source : undefined;
}

function findReviewCandidate(jobs: IllustrationJob[], base: IllustrationJob, snapshot: IllustrationSnapshot) {
  const source = findCapturedReviewCandidate(jobs, base);
  return source && illustrationTargetMatches(source, snapshot) ? source : undefined;
}

const isWorking = (job: IllustrationJob) => job.status === 'queued' || job.status === 'drawing' || job.status === 'applying';

function otherWorkAtIllustrationTarget(job: IllustrationJob, jobs: IllustrationJob[]) {
  return jobs.some(item => item.id !== job.id && item.workspaceId === job.workspaceId
    && sameTarget(item, job.page.id, job.region?.id) && isWorking(item));
}

function refinementSourceAvailable(job: Omit<IllustrationJob, 'variant'>, jobs: IllustrationJob[]) {
  const { candidateId, candidateImage } = job.refinement ?? {};
  if (!candidateImage) return true;
  return jobs.some(source => source.id === candidateId && source.status === 'review'
    && !source.transferInvalidated
    && source.workspaceId === job.workspaceId && source.language === job.language
    && sameTarget(source, job.page.id, job.region?.id) && source.candidate === candidateImage
    && !previewBlocksCandidate(source, candidateImage));
}

function drawingTargetMatches(job: Omit<IllustrationJob, 'variant'>, snapshot: IllustrationSnapshot, jobs: IllustrationJob[]) {
  return illustrationTargetMatches(job, snapshot) && refinementSourceAvailable(job, jobs);
}

function blocksPage(job: IllustrationJob, snapshot: IllustrationSnapshot, jobs: IllustrationJob[], includeReview = false) {
  return job.workspaceId === snapshot.context.workspaceId && (
    job.status === 'drawing' || job.status === 'applying'
      || (job.status === 'queued' && drawingTargetMatches(job, snapshot, jobs))
      || (includeReview && job.status === 'review' && illustrationTargetMatches(job, snapshot))
  );
}

export function requiresStudioIllustrationReview(job: Pick<IllustrationJob, 'review' | 'original' | 'refinement' | 'autoRefine' | 'restyle' | 'baseline'>): boolean {
  return job.review === true || Boolean(job.refinement || job.original || job.autoRefine || job.restyle || job.baseline);
}

function pageTextReadingRegions(project: ProjectState, language: string, pageIndex: number, imageRegion?: StudioImageRegionContext) {
  if (typeof document === 'undefined') return [];
  try {
    const page = buildStoryPages(resolveProjectLanguageState(project, language))[pageIndex];
    if (!page?.textLayers.length || !(page.width > 0) || !(page.height > 0)) return [];
    const ctx = document.createElement('canvas').getContext('2d');
    if (!ctx) return [];
    const frame = imageRegion?.rect ?? { x: 0, y: 0, width: 1, height: 1 };
    const regions = layoutStoryPageText(ctx, page).flatMap(({ id, sourceText, bounds }) => {
      if (!sourceText.trim()) return [];
      const left = Math.max(frame.x, bounds.x / page.width);
      const top = Math.max(frame.y, bounds.y / page.height);
      const right = Math.min(frame.x + frame.width, (bounds.x + bounds.width) / page.width);
      const bottom = Math.min(frame.y + frame.height, (bounds.y + bounds.height) / page.height);
      if (![left, top, right, bottom].every(Number.isFinite) || right <= left || bottom <= top) return [];
      return [{ layer: imageRegion ? `region/${id === 'main' ? 'text-1' : id}` : id,
        x: (left - frame.x) / frame.width, y: (top - frame.y) / frame.height,
        width: (right - left) / frame.width, height: (bottom - top) / frame.height }];
    });
    return imageRegion ? regions.sort((a, b) => b.width * b.height - a.width * a.height).slice(0, 16) : regions;
  } catch {
    // Illustration generation still works when a layout-measurement canvas is unavailable.
    return [];
  }
}

function matchingEditRect(expected: RegionRect, value: unknown) {
  const actual = readIllustrationEditRect(value);
  return actual && (['x', 'y', 'width', 'height'] as const).every(axis => expected[axis] === actual[axis]) ? actual : undefined;
}

export async function drawStudioIllustration(
  job: IllustrationJob & { selection: CodexStudioSelection }, snapshot: IllustrationSnapshot,
  pageIndex: number, requestId: string, invalidReply: string,
  continuous?: { editRect?: RegionRect; localEdits?: IllustrationLocalEdit[]; protectUnchangedAreas?: boolean },
): Promise<IllustrationVariant> {
  const { project, context } = snapshot;
  const frame = job.region && (getStudioImageRegion(context, job.page.id, job.region.id) ?? job.region);
  const textRegions = pageTextReadingRegions(project, job.language, pageIndex, frame);
  const scene = job.region?.scene ?? job.page.scene;
  const caption = illustrationCaption(job.page, job.region);
  const regionTarget = frame && { pageId: job.page.id, regionId: frame.id,
    source: frame.source, rect: frame.rect, scene: frame.scene };
  const illustrations = storyIllustrationReferences(project, pageIndex, job.original, job.region?.id);
  const params = {
    workspaceId: job.workspaceId,
    requestId,
    pageId: job.page.id,
    ...codexModelParams(job.selection),
    language: job.language,
    width: frame ? Math.max(1, Math.round(context.canvasWidth * frame.rect.width)) : context.canvasWidth,
    height: frame ? Math.max(1, Math.round(context.canvasHeight * frame.rect.height)) : context.canvasHeight,
    references: job.references ?? illustrations.references,
    characters: illustrations.characters,
    ...(job.attachments?.length && { attachments: [...job.attachments] }),
    ...(textRegions.length && { textRegions }),
    ...(regionTarget && { regionTarget }),
    ...((job.baseline || continuous && !continuous.editRect && !continuous.localEdits)
      && { explicitUserInstructions: job.explicitUserInstructions, explicitUserClarification: job.explicitUserClarification }),
  };
  if (job.refinement) {
    const { scene, candidateImage, preparedScene } = job.refinement;
    if (Boolean(continuous?.protectUnchangedAreas) !== Boolean(continuous?.editRect || continuous?.localEdits)) {
      throw new Error('ILLUSTRATION_LOCAL_EDIT_INVALID');
    }
    const expectedScene = preparedScene ?? (job.instructions ? undefined : scene);
    const image = await invoke<{ filename: string; scene: string; editRect?: unknown; editRects?: unknown }>('storyboard_refine_page', {
      request: {
        ...params,
        scene,
        caption,
        style: context.style,
        feedback: job.instructions,
        sourceImage: candidateImage ? undefined : job.original,
        candidateImage,
        ...(preparedScene !== undefined ? { preparedScene } : {}),
        expectedLastModified: context.lastModified,
        ...(continuous && {
          ...(continuous.editRect && { editRect: continuous.editRect }),
          ...(continuous.localEdits && { localEdits: continuous.localEdits }),
          ...(continuous.protectUnchangedAreas && { protectUnchangedAreas: true }) }),
      },
    });
    if (!isStudioImageFilename(image?.filename) || !isStudioSceneText(image.scene)
      || (expectedScene !== undefined && image.scene !== expectedScene)
      || (continuous && (!isStudioGeneratedImageFilename(image.filename) || image.filename === job.original || image.filename === candidateImage))) {
      throw new Error(invalidReply);
    }
    const requestedEdits = continuous?.localEdits;
    const receiptRects = image.editRects;
    if (requestedEdits) {
      const actualRects = Array.isArray(receiptRects) && receiptRects.length === requestedEdits.length
        ? requestedEdits.map(({ rect }, index) => matchingEditRect(rect, receiptRects[index])) : [];
      if (image.editRect != null || !actualRects.length || !actualRects.every(rect => rect !== undefined)) {
        throw new Error('ILLUSTRATION_LOCAL_EDIT_UNCONFIRMED');
      }
      return { candidate: image.filename, generationScene: image.scene, editRects: actualRects };
    }
    const requestedRect = continuous?.editRect;
    const actualRect = requestedRect && matchingEditRect(requestedRect, image.editRect);
    if (requestedRect && (!actualRect || receiptRects != null)) {
      throw new Error('ILLUSTRATION_LOCAL_EDIT_UNCONFIRMED');
    }
    if (continuous && !requestedRect && (image.editRect != null || receiptRects != null)) throw new Error(invalidReply);
    return { candidate: image.filename, generationScene: image.scene,
      ...(actualRect && { editRect: actualRect }) };
  }
  const direction = job.plannedScene ?? scene;
  const instructions = [
    context.style && `Art direction:\n${context.style}`,
    job.page.isBackCover ? 'Page role: back cover (configured final page).' : job.page.role === 'title' && 'Page role: title page (front matter).',
    job.region && `Illustrate only the individual image region "${job.region.name}". It is one art asset placed independently in a multi-region page. Do not draw the surrounding layout or neighboring panels.`,
    direction && `Scene:\n${direction}`,
    caption && `Page caption for context only. Do not letter it into the illustration:\n${caption}`,
    job.instructions || (job.region ? 'Illustrate this image region.' : 'Illustrate this picture-book page.'),
  ].filter(Boolean).join('\n\n');
  const image = await invoke<{ filename: string }>('storyboard_illustrate', {
    ...params, expectedLastModified: context.lastModified, instructions, sourceImage: job.original,
  });
  if (!isStudioImageFilename(image?.filename)) throw new Error(invalidReply);
  return { candidate: image.filename, generationScene: job.plannedScene };
}

/** Publish the inputs for native work, or synchronize the latest workspace before a local write. */
async function withPreparedArtwork<Editor extends IllustrationEditor, T>(getProps: () => Editor,
  readTarget: (live: Editor) => IllustrationSnapshot,
  run: (live: Editor, fresh: IllustrationSnapshot) => T | Promise<T>,
  revision: 'exact' | 'latest' = 'exact',
): Promise<T> {
  // Another target may keep advancing the revision while this one remains valid.
  let rejectedRevision: string | undefined;
  for (;;) {
    const live = getProps();
    const before = readTarget(live);
    let attemptedRevision = before.context.lastModified;
    try {
      const expected = revision === 'exact' ? attemptedRevision : undefined;
      await live.prepareGeneration?.(before.context.workspaceId, expected);
      const current = getProps();
      const fresh = readTarget(current);
      if (expected !== undefined && expected !== fresh.context.lastModified) throw new Error('STALE_PROJECT_STATE');
      attemptedRevision = fresh.context.lastModified;
      return await run(current, fresh);
    } catch (error) {
      if ((error instanceof Error ? error.message : error) !== 'STALE_PROJECT_STATE') throw error;
      // Synchronization can discover a newer revision while rejecting the one it was asked to publish.
      if (rejectedRevision === attemptedRevision && readTarget(getProps()).context.lastModified === attemptedRevision) throw error;
      rejectedRevision = attemptedRevision;
    }
  }
}

export async function promoteStudioIllustration(
  job: IllustrationJob, { candidate, manualAttempt }: IllustrationAdoption,
  getProps: () => IllustrationEditor, mayApply: (live: IllustrationEditor) => boolean, staleMessage: string,
) {
  if (job.baseline && manualAttempt === undefined && !hasPassedIllustrationBaseline(job.autoProgress, candidate)) {
    throw new Error(staleMessage);
  }
  const readTarget = (live: IllustrationEditor) => {
    const snapshot = mayApply(live) ? readIllustrationSnapshot(live) : null;
    if (!snapshot || !illustrationTargetMatches(job, snapshot)) throw new Error(staleMessage);
    return snapshot;
  };
  await withPreparedArtwork(getProps, readTarget, () => undefined, 'latest');
  const filename = await invoke<string>('storyboard_promote', { workspaceId: job.workspaceId, filename: candidate }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (PROMOTION_ASSET_ERRORS.has(message.split('|', 1)[0])) throw new CandidateAssetError(message);
    throw error;
  });
  if (filename !== candidate) throw new Error('CODEX_IMAGE_VARIANT_INVALID');
  const actions: StudioAction[] = [];
  const proposedScene = manualAttempt === undefined ? sceneForIllustrationAdoption(job, candidate) : undefined;
  const approved = manualAttempt === undefined && job.autoProgress?.best?.candidate === candidate ? job.autoProgress : undefined;
  const requirements = approvedIllustrationRequirements(approved);
  const supersededLocks = confirmedSupersededLocks(approved);
  const quotes = job.baseline ? acceptedBaselineRequestQuotes(approved, candidate, job) : [];
  const acceptedRestyle = !!(job.restyle && approved);
  const continuity = { ...(requirements.length && { continuityRequirements: requirements }), ...(supersededLocks.length && { supersededLocks }),
    ...(job.baseline && (quotes.length || acceptedRestyle) && { baselineChanges: { reference: job.baseline.reference, quotes,
      ...(acceptedRestyle && { acceptedRestyle: true as const }) } }) };
  if (job.region) actions.push({ type: 'regionArtwork', pageId: job.page.id, regionId: job.region.id, filename,
    ...(proposedScene !== undefined && { scene: proposedScene }), ...continuity });
  else {
    if (proposedScene !== undefined) actions.push({ type: 'edit', pageId: job.page.id, scene: proposedScene });
    actions.push({ type: 'artwork', pageId: job.page.id, filename, ...continuity });
  }
  // Check the target and commit synchronously to the same live state. Two candidate
  // promotions may finish together, so never carry a revision across this boundary.
  await withPreparedArtwork(getProps, readTarget, (live, fresh) => live.apply(actions, fresh.context.lastModified), 'latest');
}

export function useIllustrationQueue(
  getProps: () => StudioDockProps, selection: CodexStudioSelection, connected: boolean, snapshot: IllustrationSnapshot,
) {
  const { t } = useTranslation();
  const [jobs, setJobs] = useState<IllustrationJob[]>([]);
  const liveJobs = useRef<IllustrationJob[]>([]);
  const jobOutcomes = useRef(new Map<string, IllustrationJob[]>());
  const [paused, setPaused] = useState(false);
  const [pausedForService, setPausedForService] = useState(false);
  const [notice, setNotice] = useState<{ text: string; success?: boolean }>({ text: '' });
  const [baselinePending, setBaselinePending] = useState<string[]>([]);
  const [protectedTargets, setProtectedTargets] = useState<ReadonlySet<string>>(new Set());
  const liveProtectedTargets = useRef(protectedTargets);
  const inflight = useRef(new Map<string, RunningJob>());
  const promoting = useRef(new Set<string>());
  // Keep the notification binding even when later enqueues retire completed queue rows.
  const notificationResults = useRef(new Map<string, NotifiedIllustration>());
  const variants = useRef(new Map<string, number>());
  const mounted = useRef(false);

  const captureForTarget = useCallback((project: ProjectState, context: StudioContext, request: IllustrationRequest, selection: CodexStudioSelection) =>
    captureJob(project, context, request, selection,
      liveProtectedTargets.current.has(illustrationMutationKey(context.workspaceId, request.pageId, request.regionId))), []);

  const targetError = useCallback((job: IllustrationJob, context: StudioContext) => {
    const target = resolveJobIllustrationTarget(job, context);
    if (target.error) return t(target.error, { language: job.language });
    if (job.transferInvalidated) return t('studio.illustrationArtworkTransferred');
    if (job.baselineInvalidated) return t('studio.illustrationBaseline.changed');
    return t('studio.staleImage');
  }, [t]);

  const replaceJobs = useCallback((next: IllustrationJob[]) => {
    const record = (job: IllustrationJob) => {
      if (!job.originRequestId) return;
      const outcomes = jobOutcomes.current.get(job.originRequestId) ?? [];
      const earlier = outcomes.find(item => targetKey(item) === targetKey(job));
      if (earlier && !manuallyAdopted(job) && (earlier.variant > job.variant || (manuallyAdopted(earlier) && isCompletedJob(job)))) return;
      // Retrying the same requested region replaces its earlier outcome; other
      // regions from the same conversation retain their own records.
      const summary = { ...job, autoProgress: undefined, recordedAttemptCount: renderedIllustrationAttemptCount(job) };
      jobOutcomes.current.set(job.originRequestId, [...outcomes.filter(item => targetKey(item) !== targetKey(job)), summary]);
    };
    const retained = new Set(next.map(job => job.id));
    for (const job of liveJobs.current) {
      if (job.originRequestId && !retained.has(job.id) && job.status !== 'applied' && job.status !== 'kept') {
        record({ ...job, status: 'kept', decisionRevision: getProps().getProjectSnapshot()?.state.last_modified });
      }
    }
    for (const job of next) record(job);
    if (jobOutcomes.current.size > 64) {
      const oldest = jobOutcomes.current.keys().next().value;
      if (oldest !== undefined) jobOutcomes.current.delete(oldest);
    }
    liveJobs.current = next;
    setJobs(next);
  }, [getProps]);

  const updateJob = useCallback((jobId: string, updates: Partial<IllustrationJob>, expected?: JobStatus) => {
    replaceJobs(liveJobs.current.map(job => job.id === jobId && (!expected || job.status === expected) ? { ...job, ...updates } : job));
  }, [replaceJobs]);

  const assignVariant = useCallback((job: Omit<IllustrationJob, 'variant'>): IllustrationJob => {
    const key = JSON.stringify([job.workspaceId, targetKey(job), job.language]);
    const variant = (variants.current.get(key) ?? 0) + 1;
    variants.current.set(key, variant);
    return { ...job, variant };
  }, []);

  const enqueue = useCallback((actions: IllustrationRequest[], selection: CodexStudioSelection) => {
    const live = getProps();
    setNotice({ text: '' });
    if (!live.enabled || !live.models.canUse(selection)) {
      setNotice({ text: t('studio.unavailableQueue') });
      return 0;
    }
    if (!validStudioRestylePlan(actions) || (actions.length !== 1 && actions.some(action => action.autoRefine !== undefined))) return 0;
    if (actions.some(action => action.candidateId)) {
      setNotice({ text: t('studio.feedbackCandidateUnavailable') });
      return 0;
    }
    const current = readIllustrationSnapshot(live);
    const additions = current ? actions.map(action => captureForTarget(current.project, current.context, action, selection)).filter(job => job !== null) : [];
    if (!current || additions.length === 0) {
      if (actions.length === 1 && current) {
        const [action] = actions;
        setNotice({ text: t(resolveIllustrationTarget(current.context, action.pageId, action.regionId).error ?? 'studio.noJobsAdded') });
      } else if (actions.length > 0) setNotice({ text: t('studio.noJobsAdded') });
      return 0;
    }
    const outstanding = liveJobs.current.filter(job => !isCompletedJob(job));
    // A page's illustration is shared across content languages.
    const nextByTarget = new Map(additions.map(item => [targetKey(item), item]));
    const activePages = new Set(outstanding.filter(job => {
      const incoming = nextByTarget.get(targetKey(job));
      return blocksPage(job, current, outstanding, !(incoming?.restyle || incoming?.continuity));
    }).map(targetKey));
    const next = additions.filter(job => {
      const key = targetKey(job);
      if (activePages.has(key)) return false;
      activePages.add(key);
      return true;
    });
    if (!next.length) {
      setNotice({ text: t('studio.alreadyQueued') });
      return 0;
    }
    replaceJobs([...liveJobs.current.flatMap(job => {
      if (isCompletedJob(job)) return renderedIllustrationAttemptCount(job) ? [job] : [];
      const replaced = job.status === 'failed' && job.workspaceId === current.context.workspaceId
        && job.language === current.context.language && next.some(newJob => targetKey(newJob) === targetKey(job));
      return replaced ? retainReplacedJob(job) : [job];
    }), ...next.map(assignVariant)]);
    return next.length;
  }, [assignVariant, captureForTarget, getProps, replaceJobs, t]);

  const isReviewCandidate = useCallback((base: IllustrationJob) => {
    const live = getProps();
    const context = readStudioContext(live);
    const project = live.getProjectSnapshot();
    return Boolean(context && project?.workspace_id === context.workspaceId && context.lastModified === project.state.last_modified
      && findReviewCandidate(liveJobs.current, base, { project: project.state, context }));
  }, [getProps]);

  const refine = useCallback((pageId: string, feedback: string, base?: IllustrationJob, preparedScene?: string, attachments?: string[],
    options?: IllustrationUserInput & { regionId?: string; originRequestId?: string; selection?: CodexStudioSelection; capturedBasis?: boolean; preparedSceneIsDraft?: boolean;
      autoRefine?: IllustrationAutoRefine; capturedDraft?: RestyleSceneDraft }) => {
    const live = getProps();
    const chosen = options?.selection ?? selection;
    setNotice({ text: '' });
    if (!live.enabled || !live.models.canUse(chosen)) {
      setNotice({ text: t('studio.unavailableQueue') });
      return false;
    }
    const context = readStudioContext(live);
    const project = live.getProjectSnapshot();
    const regionId = options?.regionId ?? base?.region?.id;
    const explicitUserInstructions = options && 'explicitUserInstructions' in options ? options.explicitUserInstructions : feedback;
    const job = context && project?.workspace_id === context.workspaceId && captureForTarget(project.state, context, { type: 'illustrate', pageId, regionId, instructions: feedback.trim(), attachments,
      explicitUserInstructions, explicitUserClarification: options?.explicitUserClarification,
      candidateId: base?.id, originRequestId: options?.originRequestId, autoRefine: options?.autoRefine,
      proposedScene: preparedScene, preparedSceneIsDraft: options?.preparedSceneIsDraft }, chosen);
    if (!job || !context || !project || context.lastModified !== project.state.last_modified) {
      const target = context && resolveIllustrationTarget(context, pageId, regionId);
      setNotice({ text: t(target?.error ?? 'studio.noJobsAdded') });
      return false;
    }
    if (preparedScene !== undefined && (!isStudioSceneText(preparedScene) || !preparedScene.trim())) {
      setNotice({ text: t('studio.invalidReply') });
      return false;
    }
    const draft = options?.capturedDraft;
    if (job.continuity && draft?.base === (job.region?.scene ?? job.page.scene) && isStudioSceneText(draft.text) && draft.text.trim()) {
      job.continuity.draft = { ...draft };
    }
    const retained = liveJobs.current;
    const snapshot = { project: project.state, context };
    if (retained.some(item => sameTarget(item, pageId, regionId) && blocksPage(item, snapshot, retained))) {
      setNotice({ text: t('studio.alreadyQueued') });
      return false;
    }
    // A common tool transaction can update a caption or formatting immediately before staging the
    // already verified candidate. Its artwork and committed scene must still be the captured ones.
    const source = base && sameTarget(base, pageId, regionId) && base.workspaceId === job.workspaceId && base.language === job.language
      ? options?.capturedBasis && base.original === job.original && base.pageSource === job.pageSource
        && !base.baselineInvalidated && baselineBasis(base.baseline) === baselineBasis(job.baseline)
        && (base.region && job.region ? sameRegionBasis(base.region, job.region) : base.page.scene === job.page.scene)
      ? findCapturedReviewCandidate(retained, base) : findReviewCandidate(retained, base, snapshot) : undefined;
    if (base && !source) {
      setNotice({ text: t('studio.staleImage') });
      return false;
    }
    replaceJobs([...retained.flatMap(item => sameTarget(item, pageId, regionId) && item.status === 'failed'
      && item.workspaceId === job.workspaceId && item.language === job.language ? retainReplacedJob(item) : [item]), assignVariant({
      ...job,
      appearance: illustrationAppearance(job, snapshot, job.page.index),
      refinement: { scene: source?.proposedScene ?? job.region?.scene ?? job.page.scene, candidateId: source?.id, candidateImage: source?.candidate, preparedScene,
        ...(options?.preparedSceneIsDraft && { preparedSceneIsDraft: true }) },
    })]);
    return true;
  }, [assignVariant, captureForTarget, getProps, replaceJobs, selection, t]);

  const getReviewCandidate = useCallback((pageId: string, id: string, regionId?: string) => {
    const live = getProps();
    const context = readStudioContext(live);
    const project = live.getProjectSnapshot();
    const base = liveJobs.current.find(job => job.id === id && sameTarget(job, pageId, regionId) && job.status === 'review');
    if (!context || project?.workspace_id !== context.workspaceId || !base || !isStudioGeneratedImageFilename(base.candidate)
        || context.lastModified !== project.state.last_modified) return undefined;
    return findReviewCandidate(liveJobs.current, base, { project: project.state, context });
  }, [getProps]);

  const prepareRequests = useCallback((actions: IllustrationRequest[], chosen: CodexStudioSelection, projected?: IllustrationSnapshot): (() => number) | null => {
    if (!actions.length) return () => 0;
    if (!validStudioRestylePlan(actions) || (actions.length !== 1 && actions.some(action => action.autoRefine !== undefined))) return null;
    if (actions.every(action => action.regionId !== undefined)) {
      if (actions.some(action => action.pageId !== actions[0].pageId)
          || new Set(actions.map(action => action.regionId)).size !== actions.length) return null;
      const live = getProps();
      const current = readIllustrationSnapshot(live);
      if (!live.enabled || !live.models.canUse(chosen) || !current) return null;
      const draft = projected ?? current;
      const retained = liveJobs.current;
      const additions: Omit<IllustrationJob, 'variant'>[] = [];
      for (const request of actions) {
        const job = captureForTarget(draft.project, draft.context, request, chosen);
        if (!job || retained.some(item => sameTarget(item, request.pageId, request.regionId)
            && blocksPage(item, draft, retained, !request.candidateId && !job.restyle && !job.continuity))) return null;
        if (request.candidateId) {
          const base = getReviewCandidate(request.pageId, request.candidateId, request.regionId);
          if (!base || !illustrationTargetMatches(base, draft)) return null;
          job.refinement = { scene: base.proposedScene ?? job.region!.scene, candidateId: base.id,
            candidateImage: base.candidate, preparedScene: request.proposedScene ?? request.scene,
            ...(request.preparedSceneIsDraft && { preparedSceneIsDraft: true }) };
        }
        additions.push(job);
      }
      // The caller has already verified and committed all structural edits.
      // Check every projected region against the actual snapshot before adding any jobs.
      return () => {
        const fresh = getProps();
        const actual = readIllustrationSnapshot(fresh);
        const outstanding = liveJobs.current;
        if (!actual || !fresh.enabled || !fresh.models.canUse(chosen)) return 0;
        if (additions.some(job => !drawingTargetMatches(job, actual, outstanding)
            || outstanding.some(item => targetKey(item) === targetKey(job) && blocksPage(item, actual, outstanding, !job.refinement && !job.restyle && !job.continuity)))) return 0;
        setNotice({ text: '' });
        replaceJobs([...outstanding.flatMap(item => item.status === 'failed' && item.workspaceId === actual.context.workspaceId
          && item.language === actual.context.language && additions.some(job => targetKey(job) === targetKey(item))
          ? retainReplacedJob(item) : [item]),
        ...additions.map(assignVariant)]);
        return additions.length;
      };
    }
    if (actions.length !== 1) return null;
    const request = actions[0];
    const live = getProps();
    const context = readStudioContext(live);
    const project = live.getProjectSnapshot();
    if (!live.enabled || !live.models.canUse(chosen) || !context || project?.workspace_id !== context.workspaceId
        || project.state.last_modified !== context.lastModified) return null;
    const checked = captureForTarget(project.state, context, request, chosen);
    if (!checked) return null;
    const snapshot = { project: project.state, context };
    const retained = liveJobs.current;
    if (request.candidateId) {
      const base = getReviewCandidate(request.pageId, request.candidateId);
      if (!base || retained.some(job => sameTarget(job, request.pageId) && blocksPage(job, snapshot, retained))) return null;
      return () => refine(request.pageId, request.instructions, base, request.proposedScene, request.attachments,
        { selection: chosen, capturedBasis: true, originRequestId: request.originRequestId, autoRefine: request.autoRefine,
          explicitUserInstructions: request.explicitUserInstructions, explicitUserClarification: request.explicitUserClarification }) ? 1 : 0;
    }
    if (retained.some(job => sameTarget(job, request.pageId) && blocksPage(job, snapshot, retained, !checked.restyle && !checked.continuity))) return null;
    return () => enqueue(actions, chosen);
  }, [assignVariant, captureForTarget, enqueue, getProps, getReviewCandidate, refine, replaceJobs]);

  const getJobOutcomes = useCallback((originRequestId: string) => {
    const jobs = jobOutcomes.current.get(originRequestId) ?? [];
    const current = readIllustrationSnapshot(getProps());
    return jobs.map((job): IllustrationJob => {
      if (job.status === 'failed' && job.stopState === 'stopped' && !renderedIllustrationAttemptCount(job)) {
        // Conversation receipts count a stopped request within the existing declined outcome.
        return { ...job, status: 'kept', error: undefined };
      }
      return job.status === 'review' && (!current || !illustrationTargetMatches(job, current))
        ? { ...job, status: 'failed', error: current ? targetError(job, current.context) : t('studio.staleImage') } : job;
    });
  }, [getProps, t, targetError]);
  const getJobOutcome = useCallback((originRequestId: string) => {
    const outcomes = getJobOutcomes(originRequestId);
    return outcomes[outcomes.length - 1];
  }, [getJobOutcomes]);
  const getPendingJobs = useCallback(() => {
    const live = getProps();
    const context = readStudioContext(live);
    const project = live.getProjectSnapshot();
    if (!context || project?.workspace_id !== context.workspaceId || context.lastModified !== project.state.last_modified) return [];
    return liveJobs.current.filter(job => (job.status === 'review' || isWorking(job))
      && illustrationTargetMatches(job, { project: project.state, context })
      && (job.status !== 'review' || (isStudioGeneratedImageFilename(job.candidate) && !previewBlocksCandidate(job, job.candidate))));
  }, [getProps]);

  const cancelDrawing = useCallback((reason: NonNullable<RunningJob['stopReason']> = 'stopped', jobId?: string) => {
    let cancelled = false;
    for (const current of inflight.current.values()) {
      if (current.phase !== 'drawing' || current.cancelled || jobId !== undefined && current.id !== jobId) continue;
      current.cancelled = true;
      current.stopReason = reason;
      if (current.sent) void invoke('storyboard_cancel', { requestId: current.requestId }).catch(() => {});
      cancelled = true;
    }
    return cancelled;
  }, []);

  const pause = useCallback(() => {
    setPaused(true);
    // Keep the interrupted job in the queue, with its original position and target.
    cancelDrawing();
  }, [cancelDrawing]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      cancelDrawing();
    };
  }, [cancelDrawing]);

  useEffect(() => {
    if (!connected) cancelDrawing('disconnected');
  }, [connected, cancelDrawing]);

  useEffect(() => subscribeExternalProjectUpdates(({ workspace_id, artworkTransfer }) => {
    if (!artworkTransfer) return;
    const affected = liveJobs.current.filter(job => job.workspaceId === workspace_id && !job.transferInvalidated
      && job.status !== 'applied' && job.status !== 'kept'
      && [artworkTransfer.from, artworkTransfer.to].some(location => location.pageId === job.page.id
        && (!location.regionId || !job.region || location.regionId === job.region.id)));
    if (!affected.length) return;
    const affectedIds = new Set(affected.map(job => job.id));
    replaceJobs(liveJobs.current.map(job => affectedIds.has(job.id) ? { ...job, transferInvalidated: true } : job));
  }), [replaceJobs]);

  const promote = useCallback(async (job: IllustrationJob, candidate: IllustrationAdoption, automatic = false, isCurrent?: () => boolean) => {
    const key = illustrationMutationKey(job.workspaceId, job.page.id, job.region?.id);
    if (promoting.current.has(key)) throw new Error(t('studio.alreadyQueued'));
    promoting.current.add(key);
    try {
      await promoteStudioIllustration(job, candidate, getProps,
        live => mounted.current && (!automatic || live.enabled) && (!isCurrent || isCurrent())
          && !liveJobs.current.find(item => item.id === job.id)?.transferInvalidated, t('studio.staleImage'));
    } finally {
      promoting.current.delete(key);
    }
  }, [getProps, t]);

  const finishApplying = useCallback((job: IllustrationJob, adoption: IllustrationAdoption) => {
    const { candidate, manualAttempt } = adoption;
    const sameSlot = (item: IllustrationJob) => item.workspaceId === job.workspaceId && targetKey(item) === targetKey(job);
    for (const item of liveJobs.current) {
      if (item.id !== job.id && inflight.current.has(item.id) && sameSlot(item)) cancelDrawing('stopped', item.id);
    }
    const notified = notificationResults.current.get(job.id);
    if (notified?.image === candidate) notified.applied = true;
    const decisionRevision = getProps().getProjectSnapshot()?.state.last_modified;
    const next = liveJobs.current.map((item): IllustrationJob => {
      if (item.id === job.id) {
        const candidatePreviews = { ...item.candidatePreviews };
        delete candidatePreviews[candidate];
        const selection = manualAttempt === undefined ? stagedIllustration(job, adoption) : {
          candidate, proposedScene: undefined, manualAdoptingAttempt: undefined, manualAdoptedAttempt: manualAttempt, manualAdoptionError: undefined,
        };
        return { ...item, ...selection, status: 'applied', candidatePreviews, stopState: undefined, decisionRevision, error: undefined };
      }
      if (sameSlot(item) && item.status !== 'applied' && item.status !== 'kept') {
        return { ...item, status: 'kept', decisionRevision, error: undefined, manualAdoptionError: undefined };
      }
      return item;
    });
    // The selected run becomes the conversation result even if a later retry exists.
    const applied = manualAttempt === undefined ? undefined : next.find(item => item.id === job.id);
    replaceJobs(applied ? [...next.filter(item => item.id !== job.id), applied] : next);
  }, [cancelDrawing, getProps, replaceJobs]);

  const notifyCompletion = useCallback((id: string, status: 'review' | 'applied') => {
    if (notificationResults.current.has(id)) return;
    const job = liveJobs.current.find(item => item.id === id && item.status === status);
    if (!job || !isStudioGeneratedImageFilename(job.candidate) || job.autoProgress?.reason === 'stopped') return;
    const current = readIllustrationSnapshot(getProps());
    if (!current) return;
    const target = resolveJobIllustrationTarget(job, current.context);
    if (target.error) return;
    const { page, region } = target;
    const available = status === 'review' ? illustrationTargetMatches(job, current)
      : region ? region.source === job.candidate : current.project.visible_images[page.index] === job.candidate;
    if (!available) return;
    notificationResults.current.set(id, { workspaceId: job.workspaceId, jobId: id, pageId: job.page.id, regionId: job.region?.id,
      language: job.language, image: job.candidate, applied: status === 'applied' });
    void notifyIllustrationReady(t, { workspaceId: job.workspaceId, jobId: id, language: job.language,
      bookName: current.project.project_name, page, region, status });
  }, [getProps, t]);

  const resolveNotifiedIllustration = useCallback((target: IllustrationNotificationTarget): NotifiedIllustrationView | 'pending' | undefined => {
    const stored = notificationResults.current.get(target.jobId);
    if (!stored || stored.workspaceId !== target.workspaceId || stored.pageId !== target.pageId
        || stored.regionId !== target.regionId || stored.language !== target.language) return;
    const current = readIllustrationSnapshot(getProps());
    if (!current || current.context.workspaceId !== target.workspaceId || current.context.language !== target.language) return;
    const resolved = resolveIllustrationTarget(current.context, target.pageId, target.regionId);
    if (resolved.error) return;
    const { page, region } = resolved;
    if (stored.applied) {
      const image = region ? region.source : current.project.visible_images[page.index];
      if (image === stored.image) return { kind: 'artwork', image };
      return;
    }
    const job = liveJobs.current.find(item => item.id === stored.jobId);
    if (!job || job.candidate !== stored.image) return;
    if (job.status === 'applying') return 'pending';
    if (job.status === 'review') return { kind: 'candidate', image: stored.image };
  }, [getProps]);

  useEffect(() => {
    const live = getProps();
    const drawingSnapshot = readIllustrationSnapshot(live);
    if (!drawingSnapshot) return;
    const { context } = drawingSnapshot;
    const retained = liveJobs.current;
    // Outdated requests are individual failures. A moved, removed or changed page must
    // never stop the rest of the queue, including work in the now-active language.
    const stale = retained.filter(item => item.status === 'queued' && !drawingTargetMatches(item, drawingSnapshot, retained));
    if (stale.length) {
      const invalid = new Set(stale.map(item => item.id));
      replaceJobs(retained.map(item => invalid.has(item.id)
        ? { ...item, status: 'failed', error: targetError(item, context) } : item));
      return;
    }
    if (!connected || paused) return;
    const active = [...inflight.current.values()];
    // A frame reserves only its own artwork. A whole-page draw overlaps its frames.
    const queued = retained.find(item => item.status === 'queued' && item.language === context.language
      && !promoting.current.has(illustrationMutationKey(item.workspaceId, item.page.id, item.region?.id))
      && !active.some(job => job.pageId === item.page.id && (!job.regionId || !item.region || job.regionId === item.region.id)));
    if (!queued) return;
    const chosen = queued.selection ?? selection;
    if (!live.models.canUse(chosen)) {
      updateJob(queued.id, { status: 'failed', error: localizeAppError('CODEX_MODEL_INVALID') });
      return;
    }
    const pageIndex = context.pages.find(page => page.id === queued.page.id)!.index;
    const job = { ...queued, selection: chosen, appearance: illustrationAppearance(queued, drawingSnapshot, pageIndex) };
    const reviewedWorkflow = job.continuity ?? job.restyle ?? job.autoRefine;
    const current: RunningJob = { id: job.id, pageId: job.page.id, regionId: job.region?.id,
      requestId: crypto.randomUUID(), cancelled: false, sent: false, phase: 'drawing' };
    inflight.current.set(job.id, current);
    updateJob(job.id, { status: 'drawing', startedAt: performance.now(), selection: chosen, appearance: job.appearance, error: undefined });

    void (async () => {
      let updates: Partial<IllustrationJob> | undefined;
      let candidate: IllustrationCandidate | undefined;
      let applied = false;
      const assertActive = (live: StudioDockProps) => {
        if (current.cancelled || !mounted.current) throw new Error('STUDIO_ILLUSTRATION_CHECK_STOPPED');
        if (!live.enabled || !live.models.canUse(chosen)) throw new Error('CODEX_MODEL_INVALID');
        if (liveJobs.current.find(item => item.id === job.id)?.transferInvalidated) {
          throw new Error(t('studio.illustrationArtworkTransferred'));
        }
        const snapshot = readIllustrationSnapshot(live);
        if (!snapshot || !drawingTargetMatches(job, snapshot, liveJobs.current)) throw new Error(t('studio.staleImage'));
        return snapshot;
      };
      const dispatch = <Value>(run: (fresh: IllustrationSnapshot, requestId: string) => Promise<Value>, keepRendered = false) =>
        withPreparedArtwork(getProps, assertActive, async (_live, fresh) => {
          current.requestId = crypto.randomUUID();
          current.sent = true;
          try {
            const result = await run(fresh, current.requestId);
            if (!keepRendered && (job.restyle || job.continuity || job.baseline)) assertActive(getProps());
            return result;
          } finally {
            current.sent = false;
          }
        });
      const pauseForService = (error: unknown) => {
        if (!error || !mounted.current || current.cancelled) return;
        const code = String(error instanceof Error ? error.message : error).split('|', 1)[0];
        if (SERVICE_ERRORS.has(code)) {
          setPausedForService(true);
          setPaused(true);
        }
      };
      try {
        if (reviewedWorkflow) {
          const scene = job.refinement?.preparedScene ?? job.refinement?.scene ?? job.plannedScene ?? job.region?.scene ?? job.page.scene;
          const caption = illustrationCaption(job.page, job.region);
          const { explicitUserInstructions, explicitUserClarification } = job;
          const userInput = { ...(explicitUserInstructions && { explicitUserInstructions }), ...(explicitUserClarification && { explicitUserClarification }) };
          const basis: IllustrationReviewBasis = {
            workspaceId: job.workspaceId, pageId: job.page.id, regionId: job.region?.id, language: job.language,
            caption, scene, originalImage: job.original, ...userInput,
            instructions: job.instructions || 'Illustrate the requested scene. Preserve the unaffected subjects, story details, and established art direction.',
          };
          const modelRequest = (fresh: IllustrationSnapshot, requestId: string) => ({
            workspaceId: basis.workspaceId, pageId: basis.pageId, regionId: basis.regionId, language: basis.language,
            caption, ...codexModelParams(chosen), requestId, expectedLastModified: fresh.context.lastModified,
          });
          const fullFramePreview = job.continuity?.fullFramePreview;
          const protectUnchangedAreas = !fullFramePreview && job.continuity?.protectUnchangedAreas && Boolean(job.original || job.refinement?.candidateImage);
          const checkRequest = (fresh: IllustrationSnapshot, requestId: string) => ({
            ...basis, ...modelRequest(fresh, requestId), style: context.style?.slice(0, 8000), draftImage: job.refinement?.candidateImage,
            ...(protectUnchangedAreas && { protectUnchangedAreas }),
            ...(fullFramePreview && { continuityPreview: 'fullFrame' as const }),
          });
          const lifecycle = {
            maxAttempts: reviewedWorkflow.maxAttempts, scene, pinnedBaseline: Boolean(job.baseline),
            publish: (autoProgress: RefinementProgress) => {
              if (mounted.current && !current.cancelled) updateJob(job.id, { autoProgress }, 'drawing');
            },
            stopped: () => current.stopReason === 'requested' ? 'stopped' as const : current.stopReason,
          };
          const restyle = job.restyle;
          const originalImage = job.original;
          if (restyle && !originalImage) throw new Error('STUDIO_RESTYLE_ORIGINAL_REQUIRED');
          let restylePlan: IllustrationRestylePlan;
          let sceneForReview = scene;
          const result = restyle && originalImage ? await runIllustrationRefinement({
            ...lifecycle,
            plan: () => dispatch(async (fresh, requestId) => {
              const planned = await planIllustrationRestyle({ ...modelRequest(fresh, requestId), scene, instructions: job.instructions,
                originalImage, restyle, ...userInput });
              restylePlan = planned.restylePlan;
              return planned;
            }),
            draw: repair => dispatch((fresh, requestId) => {
              const index = fresh.context.pages.find(page => page.id === job.page.id)!.index;
              const frame = job.region;
              const width = frame ? Math.max(1, Math.round(fresh.context.canvasWidth * frame.rect.width)) : fresh.context.canvasWidth;
              const height = frame ? Math.max(1, Math.round(fresh.context.canvasHeight * frame.rect.height)) : fresh.context.canvasHeight;
              const textRegions = pageTextReadingRegions(fresh.project, job.language, index, frame);
              return drawIllustrationRestyle({ ...modelRequest(fresh, requestId), width, height, originalImage, restyle,
                ...(job.baseline && userInput),
                ...(textRegions.length && { textRegions }) }, restylePlan, repair?.feedback);
            }, true),
            review: (checklist, image, comparison) => dispatch((fresh, requestId) => reviewIllustrationRestyle({ ...modelRequest(fresh, requestId),
              scene, instructions: job.instructions, originalImage, restyle, ...userInput }, checklist, image, restylePlan, comparison)),
          }) : job.continuity ? await runIllustrationRefinement({
            ...lifecycle,
            continuityInstructions: job.instructions,
            fullFramePreview,
            plan: () => dispatch(async (fresh, requestId) => {
              const plan = await planIllustrationContinuity({ ...checkRequest(fresh, requestId), instructions: job.instructions }, job.attachments);
              sceneForReview = plan.scene;
              return plan;
            }),
            draw: (repair, scope) => dispatch((fresh, requestId) => {
              const index = fresh.context.pages.find(page => page.id === job.page.id)!.index;
              const initialDraft = job.refinement?.candidateImage;
              const candidateImage = scope.localEdits ? initialDraft : scope.editRect ? repair?.candidateImage ?? initialDraft
                : repair && job.original && !job.baseline ? undefined : initialDraft;
              const edit = { ...job, instructions: repair?.feedback ?? job.instructions,
                refinement: { scene, candidateImage, preparedScene: scope.scene } };
              return drawStudioIllustration(edit, fresh, index, requestId, t('studio.invalidReply'),
                { editRect: scope.editRect, localEdits: scope.localEdits, protectUnchangedAreas });
            }, true),
            review: (checklist, image, comparison) => dispatch((fresh, requestId) => reviewIllustrationContinuity({ ...checkRequest(fresh, requestId),
              scene: sceneForReview, instructions: job.instructions }, checklist, image, job.attachments, comparison)),
          }) : await runIllustrationRefinement({
            ...lifecycle,
            plan: () => dispatch((fresh, requestId) => planIllustrationReview(checkRequest(fresh, requestId), job.attachments)),
            draw: repair => dispatch((fresh, requestId) => {
              const index = fresh.context.pages.find(page => page.id === job.page.id)!.index;
              const draft = repair ? { ...job, instructions: repair.feedback,
                refinement: { scene, candidateImage: repair.candidateImage, preparedScene: repair.scene } } : job;
              return drawStudioIllustration(draft, fresh, index, requestId, t('studio.invalidReply'));
            }),
            review: (checklist, image, comparison) => dispatch((fresh, requestId) => reviewIllustrationVariant(checkRequest(fresh, requestId), checklist, image,
              job.attachments, comparison)),
          });
          pauseForService(result.error);
          const best = result.progress.best;
          updates = { status: best ? 'review' : 'failed', autoProgress: result.progress,
            ...(best && stagedIllustration({ ...job, autoProgress: result.progress }, best)),
            error: result.error ? localizeAppError(result.error) : undefined };
          return;
        }
        candidate = await dispatch((fresh, requestId) => {
          const index = fresh.context.pages.find(page => page.id === job.page.id)!.index;
          return drawStudioIllustration(job, fresh, index, requestId, t('studio.invalidReply'));
        }, true);
        if (current.cancelled || !mounted.current) return;
        if (liveJobs.current.find(item => item.id === job.id)?.transferInvalidated) {
          throw new Error(t('studio.illustrationArtworkTransferred'));
        }
        if (requiresStudioIllustrationReview(job)) {
          updates = { status: 'review', ...stagedIllustration(job, candidate) };
        } else {
          current.phase = 'applying';
          updateJob(job.id, { status: 'applying' });
          await promote(job, candidate, true);
          applied = true;
        }
      } catch (error) {
        pauseForService(error);
        const unavailable = error instanceof CandidateAssetError;
        updates = {
          status: candidate ? 'review' : 'failed',
          ...(candidate && stagedIllustration(job, candidate)),
          ...(candidate && unavailable && { candidatePreviews: unavailableCandidatePreview(job, candidate.candidate) }),
          error: unavailable ? undefined : localizeAppError(error),
        };
      } finally {
        if (inflight.current.get(job.id) === current) inflight.current.delete(job.id);
        if (mounted.current) {
          if (applied && candidate) {
            finishApplying(job, candidate);
            notifyCompletion(job.id, 'applied');
          } else if (current.stopReason === 'requested') {
            // Keep reviewed results and drop any late plain result before the next job starts.
            updateJob(job.id, { status: 'failed', ...(reviewedWorkflow && updates), stopState: 'stopped' }, 'drawing');
          } else if (updates && (reviewedWorkflow || !current.cancelled)) {
            updateJob(job.id, updates, current.phase);
            if (updates.status === 'review') notifyCompletion(job.id, 'review');
          } else if (current.cancelled) updateJob(job.id, { status: 'queued', appearance: queued.appearance }, 'drawing');
        }
      }
    })();
  }, [baselinePending, connected, finishApplying, getProps, jobs, notifyCompletion, paused, promote, replaceJobs, selection, snapshot.context.language, snapshot.project, t, targetError, updateJob]);

  const updateCandidatePreview = (displayed: IllustrationJob, filename: string, event: CandidatePreviewEvent) => {
    const job = liveJobs.current.find(item => item.id === displayed.id);
    if (!mounted.current || !job || !hasCandidate(job, filename)) return;
    const isPromoted = (item: IllustrationJob) => item.status === 'applied' && item.candidate === filename;
    if (isPromoted(job) !== isPromoted(displayed)) return;
    const preview = job.candidatePreviews?.[filename];
    const revision = preview?.revision ?? 0;
    if (revision !== (displayed.candidatePreviews?.[filename]?.revision ?? 0)) return;

    let next: CandidatePreviewState;
    if (event === 'reload' && preview?.status === 'unavailable') {
      next = { revision: revision + 1, status: 'reloading' };
    } else if (event === 'loaded' && preview?.status === 'reloading') {
      next = { revision, status: 'ready' };
    } else if (event === 'failed' && preview?.status !== 'unavailable') {
      next = { revision, status: 'unavailable' };
    } else return;
    updateJob(job.id, { candidatePreviews: { ...job.candidatePreviews, [filename]: next } });
  };

  const retry = (previous: IllustrationJob, unavailableCandidate?: string, tryFullFramePreview = false) => {
    const redraw = unavailableCandidate !== undefined;
    const job = liveJobs.current.find(item => item.id === previous.id
      && (item.status === 'failed' || (item.status === 'review' && (redraw || previous.stale || item.stopState === 'stopped')
        && item.candidate === previous.candidate)));
    if (!mounted.current || !job || (redraw && (!hasCandidate(job, unavailableCandidate)
      || job.candidatePreviews?.[unavailableCandidate]?.status !== 'unavailable'
      || promoting.current.has(illustrationMutationKey(job.workspaceId, job.page.id, job.region?.id))))) return;
    if (tryFullFramePreview ? !canTryFullFrameIllustrationPreview(job) : illustrationScopeHeld(job)) return;
    const live = getProps();
    const current = readIllustrationSnapshot(live);
    const chosen = job.selection ?? selection;
    if (!live.enabled || !live.models.canUse(chosen)) {
      setNotice({ text: t(live.enabled && live.models.codexAvailable ? 'studio.illustrationModelUnavailable' : 'studio.unavailableQueue', { model: chosen.model }) });
      return;
    }
    if (!current) {
      updateJob(job.id, { error: t('studio.staleImage') });
      return;
    }
    const target = resolveJobIllustrationTarget(job, current.context);
    if (target.error) {
      updateJob(job.id, { error: t(target.error, { language: job.language }) });
      return;
    }
    const retained = liveJobs.current;
    if (retained.some(item => item.id !== job.id && targetKey(item) === targetKey(job) && blocksPage(item, current, retained))) {
      setNotice({ text: t('studio.alreadyQueued') });
      return;
    }
    const continuity = job.continuity;
    if (continuity && (tryFullFramePreview || (continuity.fullFramePreview && !renderedIllustrationAttemptCount(job)))) {
      if (!drawingTargetMatches(job, current, retained)) {
        updateJob(job.id, { error: targetError(job, current.context) });
        return;
      }
      updateJob(job.id, { status: 'queued', continuity: { ...continuity, maxAttempts: 1, fullFramePreview: true },
        autoProgress: undefined, error: undefined, stopState: undefined }, 'failed');
      setNotice({ text: '' });
      if (job.stopState !== 'stopped') {
        setPausedForService(false);
        setPaused(false);
      }
      return;
    }
    const rebased = (job.status === 'review' && previous.stale) || !drawingTargetMatches(job, current, retained);
    const { page: latestPage, region: latestRegion } = target;
    const latestSource = current.project.visible_images[latestPage.index];
    const directionUnchanged = !job.transferInvalidated && (job.region ? latestRegion?.scene === job.region.scene : latestPage.scene === job.page.scene
      && !(latestSource.startsWith('blank://empty-') && latestSource !== job.pageSource));
    const retainedDraft = !redraw && job.continuity && illustrationTargetMatches(job, current) && refinementSourceAvailable(job, retained)
      ? job.refinement : undefined;
    const sceneDraft = directionUnchanged ? job.restyleDraft ?? job.continuity?.draft : undefined;
    const capturedScene = !rebased || directionUnchanged ? job.plannedScene : undefined;
    const candidateBasedRedraw = redraw && Boolean(job.refinement?.candidateImage);
    const next = captureJob(current.project, current.context, {
      type: 'illustrate', pageId: job.page.id, regionId: job.region?.id, instructions: job.instructions,
      review: redraw || Boolean(job.restyle) || rebased || job.review,
      explicitUserInstructions: job.explicitUserInstructions, explicitUserClarification: job.explicitUserClarification,
      proposedScene: sceneDraft?.text ?? (candidateBasedRedraw ? undefined : capturedScene),
      attachments: job.attachments, originRequestId: job.originRequestId, restyle: job.restyle,
      preparedSceneIsDraft: Boolean(sceneDraft), candidateId: retainedDraft?.candidateId,
      ...(job.continuity ? { autoRefine: { maxAttempts: job.continuity.maxAttempts } } : job.autoRefine && { autoRefine: job.autoRefine }),
    }, chosen, continuity?.protectUnchangedAreas);
    if (!next || (!redraw && job.continuity && !next.continuity && !job.baseline)) {
      const hasCurrentArtwork = latestRegion ? latestRegion.hasImage : latestPage.hasImage;
      const originalMissing = !hasCurrentArtwork && (job.continuity || job.restyle);
      updateJob(job.id, { error: t(originalMissing ? 'studio.illustrationOriginalMissing' : 'studio.noJobsAdded') });
      return;
    }
    if (job.refinement) {
      // The old candidate and planned scene cannot be input to a retry after the basis changed.
      // A direction explicitly drafted by the user is still their requested direction.
      next.refinement = retainedDraft ?? (redraw || rebased ? {
        scene: next.region?.scene ?? next.page.scene,
        ...(directionUnchanged && job.refinement.preparedSceneIsDraft
          && { preparedScene: job.refinement.preparedScene, preparedSceneIsDraft: true }),
      } : job.refinement);
      next.appearance = illustrationAppearance(next, current, next.page.index);
    }
    if (job.status === 'review' || renderedIllustrationAttemptCount(job) > 0) {
      const retainRecommendation = redraw && job.status === 'review' && job.candidate !== unavailableCandidate
        && !previewBlocksCandidate(job, job.candidate);
      // A new candidate must not inherit an obsolete candidate's ID or be reachable through an old pin.
      replaceJobs([...retained.map(item => item.id === job.id && !retainRecommendation ? { ...item, status: 'kept' as const,
        decisionRevision: current.context.lastModified } : item), assignVariant({ ...next, retryRootId: job.retryRootId ?? job.id })]);
    } else {
      updateJob(job.id, { ...next, id: job.id, appearance: next.appearance, refinement: next.refinement,
        restyleDraft: next.restyleDraft, candidate: undefined, proposedScene: undefined, continuity: next.continuity, stale: undefined, stopState: undefined, error: undefined,
        baseline: next.baseline, baselineInvalidated: undefined, transferInvalidated: undefined, autoRefine: next.autoRefine, autoProgress: undefined });
    }
    setNotice({ text: rebased ? t('studio.retryUsingLatestPage') : '', success: rebased });
    if (job.stopState !== 'stopped') {
      setPausedForService(false);
      setPaused(false);
    }
  };

  const accept = async (reviewed: IllustrationJob) => {
    const job = liveJobs.current.find(item => item.id === reviewed.id && item.status === 'review');
    if (!job?.candidate || job.candidate !== reviewed.candidate
      || previewBlocksCandidate(job, job.candidate)
      || promoting.current.has(illustrationMutationKey(job.workspaceId, job.page.id, job.region?.id))) return false;
    if ((job.autoRefine || job.continuity || job.restyle) && (job.autoProgress?.best?.candidate !== job.candidate || !job.autoProgress.best.review)) return false;
    if (job.baseline && !hasPassedIllustrationBaseline(job.autoProgress, job.candidate)) return false;
    if (!matchingLiveContext(job, getProps())) {
      updateJob(job.id, { error: t('studio.staleImage') });
      return false;
    }
    const candidate = { candidate: job.candidate };
    updateJob(job.id, { status: 'applying', startedAt: performance.now(), error: undefined });
    try {
      await promote(job, candidate, false, () => liveJobs.current.some(item => item.id === job.id
        && item.status === 'applying' && item.candidate === candidate.candidate));
      if (mounted.current) finishApplying(job, candidate);
      return true;
    } catch (error) {
      const active = liveJobs.current.find(item => item.id === job.id && item.status === 'applying' && item.candidate === candidate.candidate);
      if (mounted.current && active) updateJob(job.id, { status: 'review',
        ...(error instanceof CandidateAssetError
          ? { candidatePreviews: unavailableCandidatePreview(active, candidate.candidate) } : { error: localizeAppError(error) }),
      }, 'applying');
      return false;
    }
  };

  const acceptRenderedAttempt = async (jobId: string, attemptNumber: number, filename: string) => {
    const findAttempt = (job?: IllustrationJob) => job?.autoProgress?.attempts?.find(
      attempt => attempt.attempt === attemptNumber && attempt.candidate === filename);
    const job = liveJobs.current.find(item => item.id === jobId);
    const selected = findAttempt(job);
    if (!mounted.current || !job || !selected || !isStudioGeneratedImageFilename(filename) || selected.status === 'reviewing'
        || previewBlocksCandidate(job, filename)
        || job.autoProgress?.phase !== 'finished' || isWorking(job) || canAdoptReviewedAttempt(job, selected)
        || otherWorkAtIllustrationTarget(job, liveJobs.current)
        || promoting.current.has(illustrationMutationKey(job.workspaceId, job.page.id, job.region?.id))) return false;

    const applyError = (error: string) => ({ attempt: attemptNumber, message: t('studio.illustrationAttempts.manualError', { error }) });
    if (!matchingLiveContext(job, getProps())) {
      updateJob(job.id, { manualAdoptionError: applyError(t('studio.staleImage')) });
      return false;
    }
    const adoption = { candidate: filename, manualAttempt: attemptNumber };
    updateJob(job.id, { status: 'applying', startedAt: performance.now(), manualAdoptingAttempt: attemptNumber, manualAdoptionError: undefined });
    try {
      await promote(job, adoption, false, () => {
        const active = liveJobs.current.find(item => item.id === jobId);
        return active?.status === 'applying' && active.manualAdoptingAttempt === attemptNumber
          && findAttempt(active) === selected && !otherWorkAtIllustrationTarget(job, liveJobs.current);
      });
      if (mounted.current) finishApplying(job, adoption);
      return true;
    } catch (error) {
      const active = liveJobs.current.find(item => item.id === job.id && item.status === 'applying'
        && item.manualAdoptingAttempt === attemptNumber && findAttempt(item) === selected);
      if (mounted.current && active) updateJob(job.id, { status: job.status, manualAdoptingAttempt: undefined,
        ...(error instanceof CandidateAssetError
          ? { candidatePreviews: unavailableCandidatePreview(active, filename) } : { manualAdoptionError: applyError(localizeAppError(error)) }),
      }, 'applying');
      return false;
    }
  };

  const stopJob = (id: string) => {
    if (inflight.current.has(id) && liveJobs.current.some(job => job.id === id && job.status === 'drawing')
      && cancelDrawing('requested', id)) {
      updateJob(id, { stopState: 'stopping' }, 'drawing');
    }
  };

  const setIllustrationLocks = (pageId: string, regionId: string | undefined, image: string, locks: string[]) => {
    const live = getProps();
    const current = readIllustrationSnapshot(live);
    const page = current?.context.pages.find(item => item.id === pageId);
    const displayed = snapshot.context;
    const source = current && page && (regionId ? getStudioImageRegion(current.context, pageId, regionId)?.source
      : page.hasImage && !page.composed ? current.project.visible_images[page.index] : undefined);
    if (!current || displayed.workspaceId !== current.context.workspaceId || displayed.language !== current.context.language
        || displayed.lastModified !== current.context.lastModified || current.context.selectedPageId !== pageId
        || source !== image || !isStudioImageFilename(image) || !isIllustrationLockedRequirements(locks)) {
      setNotice({ text: t('studio.illustrationLocks.changed') });
      return false;
    }
    try {
      live.apply([{ type: 'illustrationLocks', pageId, ...(regionId && { regionId }), image, locks }], current.context.lastModified);
      setNotice({ text: '' });
      return true;
    } catch (error) {
      setNotice({ text: localizeAppError(error) });
      return false;
    }
  };

  const setIllustrationBaseline = async (pageId: string, regionId: string | undefined, source: IllustrationPinSource | null) => {
    const initial = readIllustrationSnapshot(getProps());
    const displayed = snapshot.context;
    const changed = t('studio.illustrationBaseline.changed');
    if (!initial || initial.context.lastModified !== displayed.lastModified || initial.context.workspaceId !== displayed.workspaceId
      || initial.context.language !== displayed.language || initial.context.selectedPageId !== pageId) {
      setNotice({ text: changed });
      return false;
    }
    const key = illustrationMutationKey(displayed.workspaceId, pageId, regionId);
    if (promoting.current.has(key)) return false;
    const prior = getIllustrationBaseline(getStoryboard(initial.project), pageId, regionId);

    const verify = () => {
      const live = getProps();
      const current = readIllustrationSnapshot(live);
      const page = current?.context.pages.find(item => item.id === pageId);
      const region = current && getStudioImageRegion(current.context, pageId, regionId);
      if (!mounted.current || !current || !page || (regionId ? !region : page.composed)
        || current.context.workspaceId !== displayed.workspaceId || current.context.language !== displayed.language
        || current.context.selectedPageId !== pageId
        || baselineBasis(prior) !== baselineBasis(getIllustrationBaseline(getStoryboard(current.project), pageId, regionId))) throw new Error(changed);
      let generated = false;
      if (source) {
        const { filename, jobId, attempt } = source;
        if (!isStudioImageFilename(filename)) throw new Error(changed);
        if (jobId) {
          const job = liveJobs.current.find(item => item.id === jobId && item.workspaceId === displayed.workspaceId
            && item.language === displayed.language && sameTarget(item, pageId, regionId));
          const available = attempt === undefined ? job?.candidate === filename
            : job?.autoProgress?.attempts?.some(item => item.attempt === attempt && item.candidate === filename);
          if (!job || job.transferInvalidated || !available || !isStudioGeneratedImageFilename(filename)
            || previewBlocksCandidate(job, filename)) throw new Error(changed);
          generated = job.status !== 'applied' || job.candidate !== filename;
        } else {
          const artwork = region ? region.source : page.hasImage ? current.project.visible_images[page.index] : undefined;
          if (artwork !== filename) throw new Error(changed);
        }
      }
      return { live, current, generated };
    };

    promoting.current.add(key);
    setBaselinePending(keys => [...keys, key]);
    try {
      let reference = null;
      if (source) {
        await withPreparedArtwork(getProps, () => verify().current, () => undefined, 'latest');
        const { generated } = verify();
        reference = await invoke<string>('storyboard_pin_illustration_baseline', { workspaceId: displayed.workspaceId,
          filename: source.filename, generated });
        if (!isStoryboardReferenceFilename(reference)) throw new Error('STUDIO_ILLUSTRATION_CHECK_INVALID_REPLY');
      }
      const { live, current } = verify();
      if (reference === (prior?.reference ?? null)) return true;
      live.apply([{ type: 'illustrationBaseline', pageId, ...(regionId && { regionId }), reference }], current.context.lastModified);
      const affected = (job: IllustrationJob) => job.workspaceId === displayed.workspaceId && sameTarget(job, pageId, regionId)
        && !isCompletedJob(job);
      for (const job of liveJobs.current) {
        if (affected(job) && inflight.current.has(job.id)) cancelDrawing('stopped', job.id);
      }
      if (liveJobs.current.some(affected)) replaceJobs(liveJobs.current.map(job => affected(job) ? { ...job, baselineInvalidated: true } : job));
      setNotice({ text: '' });
      return true;
    } catch (error) {
      if (mounted.current) setNotice({ text: localizeAppError(error) });
      return false;
    } finally {
      promoting.current.delete(key);
      if (mounted.current) setBaselinePending(keys => keys.filter(item => item !== key));
    }
  };

  const board = getStoryboard(snapshot.project);
  const unavailableJobs = jobs.flatMap(job => {
    if (isCompletedJob(job)) return [];
    const target = resolveJobIllustrationTarget(job, snapshot.context);
    return target.error ? [{ job, page: target.page, message: t(target.error, { language: job.language }) }] : [];
  });
  return {
    unavailableJobs,
    jobs: jobs.map(job => {
      const hasAttempts = job.autoProgress?.phase === 'finished' && renderedIllustrationAttemptCount(job) > 0;
      if (job.status !== 'review' && !hasAttempts) return job;
      const matches = illustrationTargetMatches(job, snapshot);
      if (job.status === 'review' && !matches) return { ...job, stale: true, error: targetError(job, snapshot.context) };
      return matches && hasAttempts && !isWorking(job) && !otherWorkAtIllustrationTarget(job, jobs)
        ? { ...job, manualAdoptionAvailable: true } : job;
    }),
    lockedDetails: board.illustration_continuity, setIllustrationLocks, setIllustrationBaseline,
    protectsUnchangedAreas: (pageId: string, regionId?: string) => protectedTargets.has(illustrationMutationKey(snapshot.context.workspaceId, pageId, regionId)),
    setProtectUnchangedAreas: (pageId: string, regionId: string | undefined, protect: boolean) => {
      const key = illustrationMutationKey(snapshot.context.workspaceId, pageId, regionId);
      const next = new Set(liveProtectedTargets.current);
      if (protect) next.add(key);
      else next.delete(key);
      liveProtectedTargets.current = next;
      setProtectedTargets(next);
    },
    baselineFor: (pageId: string, regionId?: string) => getIllustrationBaseline(board, pageId, regionId),
    baselinePending: (pageId: string, regionId?: string) => baselinePending.includes(illustrationMutationKey(snapshot.context.workspaceId, pageId, regionId)),
    paused, pausedForService, notice: notice.text, noticeSuccess: notice.success, enqueue, refine, isReviewCandidate, prepareRequests, getReviewCandidate, getJobOutcome, getJobOutcomes, getPendingJobs,
    pause, stopJob, retry, tryFullFramePreview: (job: IllustrationJob) => retry(job, undefined, true),
    updateCandidatePreview, accept, acceptRenderedAttempt, resolveNotifiedIllustration,
    resume: (useCurrentModel = false) => {
      if (useCurrentModel && selection.model) {
        const language = readStudioContext(getProps())?.language;
        replaceJobs(liveJobs.current.map(job => job.status === 'queued' && job.language === language
          ? { ...job, selection: { ...selection } } : job));
      }
      setPausedForService(false);
      setPaused(false);
    },
    keep: (job: IllustrationJob) => updateJob(job.id, { status: 'kept', error: undefined,
      decisionRevision: getProps().getProjectSnapshot()?.state.last_modified }, 'review'),
    dismiss: (job: IllustrationJob) => replaceJobs(liveJobs.current.filter(item => item.id !== job.id
      || item.status === 'drawing' || item.status === 'applying')),
  };
}
