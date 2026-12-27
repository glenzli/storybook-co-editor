import { invoke } from '@tauri-apps/api/core';
import type { RegionRect } from '../../project/model';
import { isIllustrationLockedRequirements, MAX_ILLUSTRATION_BASELINE_CHANGES, MAX_ILLUSTRATION_CONTINUITY_REQUIREMENTS,
  MAX_ILLUSTRATION_REQUIREMENT_LENGTH } from '../../project/storyboard';
import { isStudioSceneText, MAX_ILLUSTRATION_ATTEMPTS } from '../../storyboard/contract';

export const DEFAULT_AUTO_REFINEMENT_ATTEMPTS = 3;
export const DEFAULT_CONTINUOUS_ATTEMPTS = 2;

export type RestyleDimension = 'structure' | 'style';
export const ILLUSTRATION_BASELINE_ASPECTS = ['composition', 'story', 'identity', 'hands', 'expression', 'pose', 'interaction', 'style'] as const;
type BaselineAspect = typeof ILLUSTRATION_BASELINE_ASPECTS[number];
type CheckStatus = 'pass' | 'fix' | 'uncertain';
const checkSources = ['request', 'locked', 'scene', 'style', 'reference', 'previous', 'inferred'] as const;
export interface IllustrationCheck {
  id: string;
  requirement: string;
  required: boolean;
  dimension?: RestyleDimension;
  source?: typeof checkSources[number];
  quote?: string;
  intent?: 'change' | 'preserve';
}
interface CheckResult { id: string; status: CheckStatus; observation: string; dimension?: RestyleDimension }
interface IllustrationComparison { verdict: 'better' | 'similar' | 'worse' | 'uncertain'; reason: string }
interface BaselineAssessment {
  change: { status: CheckStatus; observation: string };
  aspects: { aspect: BaselineAspect; status: CheckStatus | 'not_applicable'; observation: string }[];
}
export interface IllustrationBaselineHold {
  reason: 'missing' | 'uncertain' | 'change' | 'aspect' | 'requirement' | 'comparison';
  aspect?: BaselineAspect;
}
interface IllustrationReview {
  checks: CheckResult[];
  repairPrompt?: string;
  revisedScene?: string;
  adoptableScene?: string;
  editRect?: RegionRect;
  comparison?: IllustrationComparison;
  baselineAssessment?: BaselineAssessment;
}
export interface IllustrationVariant { candidate: string; generationScene?: string; editRect?: RegionRect; editRects?: RegionRect[] }
interface ReviewedVariant extends IllustrationVariant { attempt: number; review?: IllustrationReview }
export type IllustrationAttempt = IllustrationVariant & { attempt: number } & (
  { status: 'reviewing' }
  | { status: 'interrupted'; reason: StopReason | 'error' }
  | { status: 'reviewed'; review: IllustrationReview; decision: 'eligible' | 'regressed' | 'unconfirmed' | 'not-better' | 'baseline-failed'; regressed: string[] }
);
export interface IllustrationRepair { candidateImage?: string; feedback: string; scene?: string }
export interface IllustrationLocalEdit { rect: RegionRect; instruction: string }
type EditStrategy = 'local' | 'full' | 'hold';
interface SupersededLock { lock: string; quote: string }

interface IllustrationPlan {
  checklist: IllustrationCheck[];
  baselinePassedIds?: string[];
  supersededLocks?: SupersededLock[];
  scene?: string;
  editRect?: RegionRect;
  editStrategy?: EditStrategy;
  localEdits?: IllustrationLocalEdit[];
}

type IllustrationCheckMode = 'ordinary' | 'restyle' | 'continuity';

export interface IllustrationReviewBasis {
  workspaceId: string;
  pageId: string;
  regionId?: string;
  language: string;
  caption: string;
  scene: string;
  instructions: string;
  explicitUserInstructions?: string;
  explicitUserClarification?: string;
  style?: string;
  originalImage?: string;
  draftImage?: string;
}

export interface ReviewRequest extends IllustrationReviewBasis {
  requestId: string;
  expectedLastModified: string;
  model: string;
  effort?: string | null;
}

type ContinuityReviewRequest = ReviewRequest & { protectUnchangedAreas?: boolean; continuityPreview?: 'fullFrame' };

type StopReason = 'stopped' | 'disconnected';
export type RefinementOutcome = StopReason | 'passed' | 'limit' | 'blocked' | 'error';
export interface RefinementProgress {
  phase: 'planning' | 'drawing' | 'reviewing' | 'finished';
  attempt: number;
  reason?: RefinementOutcome;
  best?: ReviewedVariant;
  /** The retained preview when no render qualifies for regular adoption. */
  preferred?: ReviewedVariant;
  attempts?: IllustrationAttempt[];
  checklist?: IllustrationCheck[];
  baselinePassedIds?: string[];
  supersededLocks?: SupersededLock[];
  editScope?: EditStrategy | 'split';
  latest?: { attempt: number; checks: CheckResult[]; regressed: string[] };
  baselineHold?: IllustrationBaselineHold;
}

export const INVALID_ILLUSTRATION_CHECK_REPLY = 'STUDIO_ILLUSTRATION_CHECK_INVALID_REPLY';
const MAX_FEEDBACK_LENGTH = 4000;
const MAX_ADOPTABLE_SCENE_LENGTH = 2000;
const MAX_COMPARISON_REASON_LENGTH = 500;

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function boundedText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && !value.includes('\0');
}

export async function planIllustrationReview(request: ReviewRequest, referenceImages?: string[]): Promise<IllustrationPlan> {
  const result = await invoke<unknown>('storyboard_check_illustration', { request: { ...request, mode: 'plan',
    ...(referenceImages?.length && { referenceImages }) } });
  const checklist = readIllustrationChecklist(result);
  const supersededLocks = readSupersededIllustrationLocks(result, checklist, request);
  return { checklist, ...(supersededLocks.length && { supersededLocks }) };
}

export function readIllustrationEditRect(value: unknown): RegionRect | undefined {
  const rect = readIllustrationEditRectGeometry(value);
  return rect && withinIllustrationEditArea(rect) ? rect : undefined;
}

function readIllustrationEditRectGeometry(value: unknown): RegionRect | undefined {
  if (!record(value)) return undefined;
  const { x, y, width, height } = value;
  if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number'
      || ![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0 || width < .015 || height < .015
      || x + width > 1 || y + height > 1) return undefined;
  return { x, y, width, height };
}

function withinIllustrationEditArea({ width, height }: RegionRect) {
  return width * height <= .25;
}

function normalizedEdgesOverlap(start: number, end: number): boolean {
  // An end computed from the origin and span can round past a shared decimal edge.
  return end - start > end * Number.EPSILON;
}

function readIllustrationLocalEditLayout(value: unknown): IllustrationLocalEdit[] {
  if (!Array.isArray(value) || value.length < 2 || value.length > 4) throw new Error(INVALID_ILLUSTRATION_CHECK_REPLY);
  const edits: IllustrationLocalEdit[] = [];
  for (const item of value) {
    if (!record(item) || !boundedText(item.instruction, 500) || !item.instruction.trim()) throw new Error(INVALID_ILLUSTRATION_CHECK_REPLY);
    const rect = readIllustrationEditRectGeometry(item.rect);
    if (!rect || edits.some(({ rect: other }) => (
      normalizedEdgesOverlap(Math.max(rect.x, other.x), Math.min(rect.x + rect.width, other.x + other.width))
      && normalizedEdgesOverlap(Math.max(rect.y, other.y), Math.min(rect.y + rect.height, other.y + other.height))
    ))) throw new Error(INVALID_ILLUSTRATION_CHECK_REPLY);
    edits.push({ rect, instruction: item.instruction });
  }
  return edits;
}

function withinEditRect(rect: RegionRect, container: RegionRect) {
  return rect.x >= container.x && rect.y >= container.y
    && rect.x + rect.width <= container.x + container.width && rect.y + rect.height <= container.y + container.height;
}

export function readIllustrationChecklist(result: unknown, mode: IllustrationCheckMode = 'ordinary'): IllustrationCheck[] {
  const max = 18;
  if (!record(result) || !Array.isArray(result.checks) || !result.checks.length || result.checks.length > max) throw new Error(INVALID_ILLUSTRATION_CHECK_REPLY);
  const ids = new Set<string>();
  const checks = result.checks.map((item: unknown): IllustrationCheck => {
    if (!record(item) || typeof item.id !== 'string' || !/^check-[1-9]\d?$/.test(item.id) || ids.has(item.id)
      || !boundedText(item.requirement, MAX_ILLUSTRATION_REQUIREMENT_LENGTH) || !item.requirement.trim() || typeof item.required !== 'boolean') {
      throw new Error(INVALID_ILLUSTRATION_CHECK_REPLY);
    }
    const dimension = item.dimension === 'style' || item.dimension === 'structure' ? item.dimension : undefined;
    if (mode !== 'ordinary' && !dimension) throw new Error(INVALID_ILLUSTRATION_CHECK_REPLY);
    const source = checkSources.find(value => value === item.source);
    const quote = source === 'request' && boundedText(item.quote, MAX_ILLUSTRATION_REQUIREMENT_LENGTH) && item.quote.trim()
      ? item.quote : undefined;
    const intent = quote && (item.intent === 'change' || item.intent === 'preserve') ? item.intent : undefined;
    ids.add(item.id);
    return { id: item.id, requirement: item.requirement, required: item.required, ...(mode !== 'ordinary' && dimension && { dimension }),
      ...(source && { source }), ...(quote && { quote }), ...(intent && { intent }) };
  });
  if (mode === 'restyle' && new Set(checks.map(item => item.dimension)).size !== 2) throw new Error(INVALID_ILLUSTRATION_CHECK_REPLY);
  return checks;
}

function matchesLockReplacement(check: IllustrationCheck, quote: string) {
  return check.required && check.source === 'request' && check.dimension !== 'style' && check.quote === quote;
}

export function readSupersededIllustrationLocks(value: unknown, checklist: IllustrationCheck[], request: ReviewRequest): SupersededLock[] {
  if (!record(value) || !Array.isArray(value.supersededLocks) || value.supersededLocks.length > MAX_ILLUSTRATION_CONTINUITY_REQUIREMENTS) return [];
  const seen = new Set<string>();
  return value.supersededLocks.flatMap((entry: unknown) => {
    if (!record(entry)) return [];
    const { lock, quote } = entry;
    if (typeof lock !== 'string' || !isIllustrationLockedRequirements([lock]) || seen.has(lock)
        || !boundedText(quote, MAX_ILLUSTRATION_REQUIREMENT_LENGTH) || !quote.trim()
        || ![request.explicitUserInstructions, request.explicitUserClarification].some(text => text?.includes(quote))
        || checklist.filter(item => matchesLockReplacement(item, quote)).length !== 1) return [];
    seen.add(lock);
    return [{ lock, quote }];
  });
}

export function readBaselinePassedIds(value: unknown, checklist: IllustrationCheck[]): string[] {
  if (!Array.isArray(value) || new Set(value).size !== value.length || !value.every((id: unknown): id is string => (
    typeof id === 'string' && checklist.some(check => check.required && check.id === id)
  ))) throw new Error(INVALID_ILLUSTRATION_CHECK_REPLY);
  return value;
}

export async function reviewIllustrationVariant(request: ReviewRequest, checklist: IllustrationCheck[], candidateImage: string,
  referenceImages?: string[], comparisonImage?: string): Promise<IllustrationReview> {
  const result = await invoke<unknown>('storyboard_check_illustration', { request: { ...request, mode: 'review', checklist, candidateImage,
    ...(referenceImages?.length && { referenceImages }),
    ...(comparisonImage && { comparisonImage }),
  } });
  return readIllustrationReview(result, checklist);
}

function readIllustrationComparison(value: unknown): IllustrationComparison | undefined {
  if (!record(value)) return undefined;
  const { verdict, reason } = value;
  if ((verdict === 'better' || verdict === 'similar' || verdict === 'worse' || verdict === 'uncertain')
    && boundedText(reason, MAX_COMPARISON_REASON_LENGTH) && reason.trim()) return { verdict, reason: reason.trim() };
}

function isCheckStatus(value: unknown): value is CheckStatus {
  return value === 'pass' || value === 'fix' || value === 'uncertain';
}

export function readIllustrationBaselineAssessment(value: unknown): BaselineAssessment | undefined {
  if (!record(value) || !record(value.change) || !Array.isArray(value.aspects)
    || value.aspects.length !== ILLUSTRATION_BASELINE_ASPECTS.length) return;
  const { status, observation } = value.change;
  if (!isCheckStatus(status) || !boundedText(observation, 500) || !observation.trim()) return;
  const aspects = new Map<BaselineAspect, BaselineAssessment['aspects'][number]>();
  for (const item of value.aspects) {
    if (!record(item)) return;
    const aspect = ILLUSTRATION_BASELINE_ASPECTS.find(aspect => aspect === item.aspect);
    if (!aspect || aspects.has(aspect) || (!isCheckStatus(item.status) && item.status !== 'not_applicable')
      || !boundedText(item.observation, 500) || !item.observation.trim()) return;
    aspects.set(aspect, { aspect, status: item.status, observation: item.observation.trim() });
  }
  return { change: { status, observation: observation.trim() }, aspects: [...aspects.values()] };
}

export function readIllustrationReview(result: unknown, checklist: IllustrationCheck[], mode: IllustrationCheckMode = 'ordinary'): IllustrationReview {
  if (!record(result) || !Array.isArray(result.checks) || result.checks.length !== checklist.length) throw new Error(INVALID_ILLUSTRATION_CHECK_REPLY);
  const checks = result.checks.map((item: unknown, index): CheckResult => {
    if (!record(item) || item.id !== checklist[index].id || !boundedText(item.observation, 500) || !item.observation.trim()
      || !isCheckStatus(item.status)
      || (mode !== 'ordinary' && item.dimension !== checklist[index].dimension)) throw new Error(INVALID_ILLUSTRATION_CHECK_REPLY);
    return { id: checklist[index].id, status: item.status, observation: item.observation,
      ...(mode !== 'ordinary' && { dimension: checklist[index].dimension }) };
  });
  const repairPrompt = result.repairPrompt ?? undefined;
  const revisedScene = result.revisedScene ?? undefined;
  if (repairPrompt !== undefined && !boundedText(repairPrompt, MAX_FEEDBACK_LENGTH)
      || revisedScene !== undefined && (mode !== 'ordinary' || !isStudioSceneText(revisedScene) || !revisedScene.trim())) throw new Error(INVALID_ILLUSTRATION_CHECK_REPLY);
  const verifiedStructure = checks.some((check, index) => checklist[index].dimension !== 'style' && check.status === 'pass');
  const unverifiedRequiredStructure = checks.some((check, index) => checklist[index].dimension !== 'style'
    && checklist[index].required && check.status !== 'pass');
  const adoptableScene = boundedText(result.adoptableScene, MAX_ADOPTABLE_SCENE_LENGTH) && verifiedStructure
    && !unverifiedRequiredStructure ? result.adoptableScene.trim() : '';
  const editRect = mode === 'continuity' ? readIllustrationEditRect(result.editRect) : undefined;
  const comparison = readIllustrationComparison(result.comparison);
  const baselineAssessment = readIllustrationBaselineAssessment(result.baselineAssessment);
  return { checks, repairPrompt, revisedScene, ...(adoptableScene && { adoptableScene }), ...(editRect && { editRect }),
    ...(comparison && { comparison }), ...(baselineAssessment && { baselineAssessment }) };
}

export async function planIllustrationContinuity(request: ContinuityReviewRequest, referenceImages?: string[]): Promise<IllustrationPlan & { scene: string }> {
  const result = await invoke<unknown>('storyboard_check_illustration', { request: { ...request, mode: 'plan', continuity: true,
    ...(referenceImages?.length && { referenceImages }) } });
  const checklist = readIllustrationChecklist(result, 'continuity');
  const plan = record(result) && result.continuityPlan;
  if (!record(plan) || !isStudioSceneText(plan.scene) || !plan.scene.trim()) {
    throw new Error(INVALID_ILLUSTRATION_CHECK_REPLY);
  }
  const baselinePassedIds = readBaselinePassedIds(plan.baselinePassedIds, checklist);
  const editRect = readIllustrationEditRectGeometry(plan.editRect);
  const localEdits = plan.localEdits == null ? undefined : readIllustrationLocalEditLayout(plan.localEdits);
  const editStrategy = plan.editStrategy ?? undefined;
  const hasBasis = Boolean(request.draftImage || request.originalImage);
  const protectedEdit = request.protectUnchangedAreas && hasBasis;
  const areaExceeded = Boolean(editRect && !withinIllustrationEditArea(editRect))
    || localEdits?.some(({ rect }) => !withinIllustrationEditArea(rect));
  if (plan.editRect != null && !editRect) throw new Error(INVALID_ILLUSTRATION_CHECK_REPLY);
  if (editStrategy !== undefined && editStrategy !== 'local' && editStrategy !== 'full' && editStrategy !== 'hold'
      || localEdits && (editRect || editStrategy !== 'local')
      || editStrategy === 'local' && !(editRect || localEdits)
      || (editRect || localEdits) && !hasBasis
      || (editStrategy === 'full' || editStrategy === 'hold') && editRect) throw new Error(INVALID_ILLUSTRATION_CHECK_REPLY);
  if (editStrategy === 'hold' || protectedEdit && (areaExceeded || editStrategy !== 'local')
    || request.continuityPreview && !checklist.some(check => {
      const { quote } = check;
      return check.required && check.source === 'request' && check.intent === 'change' && !baselinePassedIds.includes(check.id)
        && quote && [request.explicitUserInstructions, request.explicitUserClarification].some(text => text?.includes(quote));
    })) return { checklist, scene: plan.scene, baselinePassedIds, editStrategy: 'hold' };
  const supersededLocks = readSupersededIllustrationLocks(result, checklist, request);
  const basis = { checklist, scene: plan.scene, baselinePassedIds, ...(supersededLocks.length && { supersededLocks }) };
  return protectedEdit ? { ...basis, editStrategy: 'local', ...(editRect && { editRect }), ...(localEdits && { localEdits }) }
    : { ...basis, editStrategy: 'full' };
}

export async function reviewIllustrationContinuity(request: ContinuityReviewRequest, checklist: IllustrationCheck[], candidateImage: string,
  referenceImages?: string[], comparisonImage?: string) {
  const result = await invoke<unknown>('storyboard_check_illustration', { request: { ...request, mode: 'review', continuity: true, checklist, candidateImage,
    ...(referenceImages?.length && { referenceImages }), ...(comparisonImage && { comparisonImage }) } });
  return readIllustrationReview(result, checklist, 'continuity');
}

export function approvedIllustrationRequirements(progress?: RefinementProgress) {
  const checks = progress?.best?.review?.checks;
  if (!checks || !progress.checklist) return [];
  return [...new Set(progress.checklist.flatMap((item, index) => item.required && item.source !== 'locked'
    && item.dimension === 'structure' && checks[index]?.status === 'pass'
    ? [item.requirement.trim()] : []))].slice(0, MAX_ILLUSTRATION_CONTINUITY_REQUIREMENTS);
}

export function confirmedSupersededLocks(progress?: RefinementProgress) {
  const checks = progress?.best?.review?.checks;
  if (!checks || !progress.checklist || !progress.supersededLocks) return [];
  const checklist = progress.checklist;
  return progress.supersededLocks.flatMap(({ lock, quote }) => {
    const matching = checklist.flatMap((item, index) => matchesLockReplacement(item, quote) ? [checks[index]] : []);
    return matching.length === 1 && matching[0]?.status === 'pass' ? [lock] : [];
  });
}

function baselineHold(checklist: IllustrationCheck[], review: IllustrationReview, needsComparison: boolean): IllustrationBaselineHold | undefined {
  const assessment = readIllustrationBaselineAssessment(review.baselineAssessment);
  const comparison = readIllustrationComparison(review.comparison);
  if (!assessment || !checklist.length || review.checks.length !== checklist.length
    || (needsComparison && !comparison)
    || checklist.some((check, index) => review.checks[index]?.id !== check.id || !isCheckStatus(review.checks[index].status))) {
    return { reason: 'missing' };
  }
  const uncertainAspect = assessment.aspects.find(item => item.status === 'uncertain');
  if (uncertainAspect) return { reason: 'uncertain', aspect: uncertainAspect.aspect };
  if (assessment.change.status === 'uncertain' || comparison?.verdict === 'uncertain'
    || checklist.some((check, index) => check.required && review.checks[index].status === 'uncertain')) return { reason: 'uncertain' };
  if (comparison?.verdict === 'worse') return { reason: 'comparison' };
  if (assessment.change.status === 'fix') return { reason: 'change' };
  const failedAspect = assessment.aspects.find(item => item.status === 'fix');
  if (failedAspect) return { reason: 'aspect', aspect: failedAspect.aspect };
  if (checklist.some((check, index) => check.required && review.checks[index].status === 'fix')) return { reason: 'requirement' };
}

function splitComparisonHold(review: IllustrationReview): IllustrationBaselineHold | undefined {
  const verdict = readIllustrationComparison(review.comparison)?.verdict;
  if (verdict !== 'similar') return { reason: verdict === 'worse' ? 'comparison' : verdict === 'uncertain' ? 'uncertain' : 'missing' };
}

export function hasPassedIllustrationBaseline(progress: RefinementProgress | undefined, candidate: string) {
  const best = progress?.best;
  return Boolean(progress?.phase === 'finished' && progress.reason === 'passed' && progress.checklist?.length
    && best?.candidate === candidate && best.review && !baselineHold(progress.checklist, best.review, best.attempt > 1)
    && (!(progress.editScope === 'split' || best.editRects) || !splitComparisonHold(best.review)));
}

export function acceptedBaselineRequestQuotes(progress: RefinementProgress | undefined, candidate: string,
  input: Pick<IllustrationReviewBasis, 'explicitUserInstructions' | 'explicitUserClarification'>) {
  if (!progress?.checklist || !hasPassedIllustrationBaseline(progress, candidate)) return [];
  const evidence = [input.explicitUserInstructions, input.explicitUserClarification];
  const requestChecks = progress.checklist.filter(check => check.source === 'request' && check.quote);
  const verifiedChange = (check: IllustrationCheck) => check.intent === 'change' && !progress.baselinePassedIds?.includes(check.id)
    && progress.best?.review?.checks.find(result => result.id === check.id)?.status === 'pass';
  const quotes = requestChecks.flatMap(check => {
    const quote = check.quote;
    if (!check.required || !verifiedChange(check) || !quote || !isIllustrationLockedRequirements([quote])
      || requestChecks.some(other => other !== check && other.quote && quote.includes(other.quote)
        && (quote !== other.quote || !verifiedChange(other)))) return [];
    const source = evidence.findIndex(text => text?.includes(quote));
    return source < 0 ? [] : [{ quote: quote.trim(), source, position: evidence[source]!.indexOf(quote) }];
  });
  quotes.sort((left, right) => left.source - right.source || left.position - right.position);
  return [...new Set(quotes.map(entry => entry.quote))].slice(-MAX_ILLUSTRATION_BASELINE_CHANGES);
}

function passed(checklist: IllustrationCheck[], review: IllustrationReview) {
  return checklist.filter((check, index) => check.required && review.checks[index]?.status === 'pass');
}

function fitText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}…`;
}

function repairRequirement(check: IllustrationCheck) {
  return check.source === 'request' && check.quote ? check.quote : check.requirement;
}

function nextRepair(checklist: IllustrationCheck[], review: IllustrationReview, protectedChecks: IllustrationCheck[],
  scene: string, candidateImage?: string, history: string[] = []): IllustrationRepair | undefined {
  if (!review.repairPrompt?.trim() && !review.revisedScene) return;
  const preserved = protectedChecks.map(repairRequirement);
  const unmet = checklist.flatMap((check, index) => check.required && review.checks[index].status === 'fix'
    && !protectedChecks.some(item => item.id === check.id) ? [repairRequirement(check)] : []);
  const direction = 'Repair only the unmet requirements. Preserve what already satisfies the brief.';
  const concrete = [...new Set([...history, review.repairPrompt?.trim() ?? ''].filter(Boolean))];
  const repairBudget = Math.floor(3000 / Math.max(1, concrete.length)) - 2;
  const paragraphs = [direction, ...concrete.map(prompt => fitText(prompt, repairBudget))];
  const unmetHeading = 'Unmet requirements:';
  const keepHeading = 'Keep these requirements satisfied:';
  const contextBudget = MAX_FEEDBACK_LENGTH - paragraphs.join('\n\n').length - unmetHeading.length - keepHeading.length - 6;
  const perItem = Math.floor(contextBudget / (unmet.length + preserved.length)) - 3;
  if (unmet.length) paragraphs.push(`${unmetHeading}\n${unmet.map(requirement => `- ${fitText(requirement, perItem)}`).join('\n')}`);
  if (preserved.length) paragraphs.push(`${keepHeading}\n${preserved.map(requirement => `- ${fitText(requirement, perItem)}`).join('\n')}`);
  const feedback = paragraphs.join('\n\n');
  return { ...(candidateImage && { candidateImage }), feedback, ...(scene.trim() && { scene }) };
}

export async function runIllustrationRefinement({ maxAttempts, scene, plan, draw, review, publish, stopped, continuityInstructions, pinnedBaseline, fullFramePreview }: {
  maxAttempts: number;
  scene: string;
  plan: () => Promise<IllustrationCheck[] | IllustrationPlan>;
  draw: (repair: IllustrationRepair | undefined, scope: { scene: string; editRect?: RegionRect; localEdits?: IllustrationLocalEdit[] }) => Promise<IllustrationVariant>;
  review: (checklist: IllustrationCheck[], candidateFile: string, comparisonFile?: string) => Promise<IllustrationReview>;
  publish: (value: RefinementProgress) => void;
  stopped: () => StopReason | undefined;
  continuityInstructions?: string;
  pinnedBaseline?: boolean;
  fullFramePreview?: boolean;
}): Promise<{ progress: RefinementProgress; error?: unknown }> {
  let progress: RefinementProgress = { phase: 'planning', attempt: 0, attempts: [] };
  const update = (patch: Partial<RefinementProgress>) => {
    progress = { ...progress, ...patch };
    publish(progress);
  };
  const finish = (reason: RefinementOutcome) => ({ progress: { ...progress, phase: 'finished' as const, reason,
    attempts: progress.attempts?.map((attempt): IllustrationAttempt => attempt.status === 'reviewing'
      ? { ...attempt, status: 'interrupted', reason: reason === 'stopped' || reason === 'disconnected' ? reason : 'error' } : attempt),
  } });
  const assertRunning = () => { if (stopped()) throw new Error('STUDIO_ILLUSTRATION_CHECK_STOPPED'); };
  try {
    update({ phase: 'planning' });
    const prepared = await plan();
    assertRunning();
    const { checklist, baselinePassedIds = [], supersededLocks, scene: planScene = scene, editRect: initialRect, editStrategy, localEdits } =
      Array.isArray(prepared) ? { checklist: prepared } : prepared;
    progress = { ...progress, checklist, ...(baselinePassedIds.length && { baselinePassedIds }), ...(supersededLocks?.length && { supersededLocks }),
      ...(editStrategy === 'hold' && { editScope: 'hold' }) };
    if (editStrategy === 'hold') return finish('blocked');
    const baseline = checklist.filter(check => baselinePassedIds.includes(check.id));
    const goal = checklist.filter(item => item.required).length;
    const feedback = continuityInstructions?.trim() ? [continuityInstructions.trim()] : [];
    let editRect = initialRect;
    let repair: IllustrationRepair | undefined;
    const verifiedPinnedChecks = new Set(baseline);
    const limit = Math.min(maxAttempts, MAX_ILLUSTRATION_ATTEMPTS);
    for (let attempt = 1; attempt <= limit; attempt++) {
      update({ phase: 'drawing', attempt,
        ...(continuityInstructions !== undefined && { editScope: localEdits ? 'split' : editRect ? 'local' : 'full' }) });
      const variant: ReviewedVariant = { ...await draw(repair, { scene: planScene, editRect, ...(localEdits && { localEdits }) }), attempt };
      update({ phase: 'reviewing', attempts: [...(progress.attempts ?? []), { ...variant, status: 'reviewing' }] });
      assertRunning();
      const prior = progress.best ?? progress.preferred;
      const comparisonFile = prior?.candidate === variant.candidate ? undefined : prior?.candidate;
      const { comparison, ...reviewDetails } = await review(checklist, variant.candidate, comparisonFile);
      assertRunning();
      const visual = comparisonFile || localEdits ? comparison : undefined;
      const result = { ...reviewDetails, ...(visual && { comparison: visual }) };
      const reviewed = { ...variant, review: result };
      const accepted = passed(checklist, result);
      if (localEdits) {
        const hold = (pinnedBaseline ? baselineHold(checklist, result, true) : undefined) ?? splitComparisonHold(result);
        const verified = goal > 0 && accepted.length === goal && !hold;
        const incomplete = !goal || hold?.reason === 'uncertain' || hold?.reason === 'missing'
          || checklist.some((check, index) => check.required && result.checks[index].status === 'uncertain');
        const regressed = checklist.flatMap((check, index) => baseline.includes(check) && result.checks[index].status === 'fix' ? [check.requirement] : []);
        const decision = verified ? 'eligible' : incomplete ? 'unconfirmed' : regressed.length ? 'regressed' : pinnedBaseline ? 'baseline-failed' : 'not-better';
        update({ best: verified ? reviewed : undefined, preferred: verified ? undefined : reviewed, ...(pinnedBaseline && { baselineHold: hold }),
          latest: { attempt, checks: result.checks, regressed }, attempts: [{ ...reviewed, status: 'reviewed', decision, regressed }] });
        return finish(verified ? 'passed' : 'blocked');
      }
      if (pinnedBaseline) {
        const hold = baselineHold(checklist, result, Boolean(prior));
        const retainsVerified = [...verifiedPinnedChecks].every(check => accepted.includes(check));
        const regressed = checklist.flatMap((check, index) => verifiedPinnedChecks.has(check) && result.checks[index]?.status === 'fix'
          ? [check.requirement] : []);
        const decision = !hold ? 'eligible' : hold.reason === 'uncertain' || hold.reason === 'missing' ? 'unconfirmed'
          : regressed.length ? 'regressed' : 'baseline-failed';
        const improvesPreview = !prior?.review || (retainsVerified && (visual?.verdict === 'better'
          || (visual?.verdict === 'similar' && accepted.length > passed(checklist, prior.review).length)));
        const preferred = hold && improvesPreview ? reviewed : progress.preferred;
        update({ best: hold ? undefined : reviewed, preferred: hold ? preferred : undefined, baselineHold: hold,
          latest: { attempt, checks: result.checks, regressed },
          attempts: progress.attempts?.map(item => item.attempt === attempt ? { ...reviewed, status: 'reviewed', decision, regressed } : item) });
        if (!hold) return finish('passed');
        if (hold.reason === 'missing' || hold.reason === 'uncertain') return finish('blocked');
        if (attempt === limit) return finish('limit');
        accepted.forEach(check => verifiedPinnedChecks.add(check));
        const assessment = result.baselineAssessment!;
        const differences = [
          ...(assessment.change.status === 'fix' ? [`Requested change: ${assessment.change.observation}`] : []),
          ...assessment.aspects.flatMap(item => item.status === 'fix' ? [`Preserve ${item.aspect}: ${item.observation}`] : []),
          ...checklist.flatMap((check, index) => check.required && result.checks[index].status === 'fix'
            ? [`${repairRequirement(check)}: ${result.checks[index].observation}`] : []),
          ...(visual?.verdict === 'worse' ? [`Avoid the visual regression: ${visual.reason}`] : []),
        ];
        // Use verified differences as repair instructions, and keep the existing artwork as the pixel source.
        const repairPrompt = differences.join('\n');
        repair = nextRepair(checklist, { ...result, repairPrompt }, [...verifiedPinnedChecks], planScene, undefined, feedback);
        if (!repair) return finish('blocked');
        feedback.push(repairPrompt);
        continue;
      }
      const protectedChecks = progress.best?.review ? passed(checklist, progress.best.review)
        : [...new Set([...baseline, ...(prior?.review ? passed(checklist, prior.review).filter(check => check.source === 'request') : [])])];
      const regressions = checklist.flatMap((check, index) => protectedChecks.includes(check) && result.checks[index].status === 'fix'
        ? [{ check, observation: result.checks[index].observation }] : []);
      const regressed = regressions.map(({ check }) => check.requirement);
      const unconfirmed = checklist.some((check, index) => check.required && result.checks[index].status === 'uncertain');
      const failedLock = checklist.some((check, index) => check.required && check.source === 'locked' && result.checks[index].status === 'fix');
      const priorPassed = prior?.review ? passed(checklist, prior.review) : [];
      const prefersRender = !prior || visual?.verdict === 'better'
        || (visual?.verdict === 'similar' && accepted.some(check => !priorPassed.includes(check)));
      const qualifies = progress.best !== undefined || accepted.length > baseline.length || accepted.length === goal
        || (continuityInstructions === undefined && baseline.length === 0);
      const eligible = prefersRender && !regressed.length && !unconfirmed && !failedLock && qualifies
        && (!fullFramePreview || accepted.length === goal);
      const best = eligible ? reviewed : progress.best;
      const keepPreview = !prior || (prefersRender && !regressed.length && !unconfirmed && !failedLock);
      const preferred = best ? undefined : keepPreview ? reviewed : progress.preferred;
      const decision = eligible ? 'eligible' : regressed.length ? 'regressed' : unconfirmed ? 'unconfirmed' : 'not-better';
      update({ best, preferred, latest: { attempt, checks: result.checks, regressed },
        attempts: progress.attempts?.map(item => item.attempt === attempt ? { ...reviewed, status: 'reviewed', decision, regressed } : item) });
      if (eligible && accepted.length === goal) return finish('passed');
      const needsRepair = (review: IllustrationReview) => checklist.some((check, index) => check.required && review.checks[index].status === 'fix');
      if (unconfirmed && !needsRepair(result)) return finish('blocked');
      const repairFrom = best?.review ?? result;
      if (!regressed.length && !needsRepair(repairFrom)) return finish('blocked');
      if (attempt === limit) return finish('limit');
      if (initialRect && eligible && result.editRect && withinEditRect(result.editRect, initialRect)) editRect = result.editRect;
      const repairChecks = best?.review ? passed(checklist, best.review) : baseline;
      const repairedScene = continuityInstructions === undefined ? repairFrom.revisedScene ?? best?.generationScene ?? planScene : planScene;
      if (regressions.length) {
        const failures = regressions.map(({ check, observation }) => `${repairRequirement(check)}: ${observation}`);
        feedback.push(`Avoid this regression from the rejected attempt:\n${failures.join('\n')}`);
      }
      if (visual?.verdict === 'worse') feedback.push(`Avoid this visual regression from the rejected attempt:\n${visual.reason}`);
      repair = nextRepair(checklist, repairFrom, repairChecks, repairedScene, best?.candidate, feedback);
      if (!repair) return finish('blocked');
      if (continuityInstructions !== undefined && repairFrom.repairPrompt?.trim()) feedback.push(repairFrom.repairPrompt.trim());
    }
    return finish('limit');
  } catch (error) {
    const reason = stopped();
    if (!reason && pinnedBaseline && progress.attempts?.length) progress = { ...progress, baselineHold: { reason: 'missing' } };
    return reason ? finish(reason) : { ...finish('error'), error };
  }
}
