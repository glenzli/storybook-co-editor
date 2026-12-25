import { invoke } from '@tauri-apps/api/core';
import type { ProjectState } from '../../project/model';
import { getStoryboard } from '../../project/storyboard';
import type { StudioContext, StudioDockProps } from '../../storyboard/contract';
import { modelEfforts, type CodexStudioSelection, type StudioCatalogOption } from './studioModels';

export interface StyleProfileSummary {
  id: string;
  name: string;
  revision: number;
  status: string;
  previewAvailable: boolean;
  promptSha256: string;
  createdAt: string;
  updatedAt: string;
}

export interface StyleProfileDetail extends StyleProfileSummary {
  prompt: string;
  generator: Record<string, unknown> | null;
  validation: Record<string, unknown> | null;
}

export const STYLE_PROFILE_NAME_LIMIT = 120;
export const STYLE_FIT_MAX_ROUNDS = 12;
export const STYLE_FIT_MAX_VALIDATION_IMAGES = 4;
export const STYLE_FIT_DEFAULT_ROUNDS = 4;
export const STYLE_FIT_DEFAULT_VALIDATION_IMAGES = 2;
export const STYLE_FIT_DEFAULT_THRESHOLD = 80;

export interface StyleFitConfig {
  generatorModel: string;
  generatorEffort?: string | null;
  criticModel: string;
  criticEffort?: string | null;
  maxRounds: number;
  validationImages: number;
  threshold: number;
}

export interface StyleFitStartOptions extends StyleFitConfig {
  name?: string;
  instructions?: string;
  referenceFilenames: string[];
}

export interface StyleFitReference {
  id: string;
  filename: string;
  role: 'generationReference' | 'heldOutEvaluationReference';
  sha256: string;
}

export const STYLE_FIT_DIMENSIONS = ['materials', 'lines', 'forms', 'color', 'composition'] as const;
export type StyleFitDimension = typeof STYLE_FIT_DIMENSIONS[number];

export interface StyleFitEvaluation {
  score: number;
  contentPass: boolean;
  dimensions: Record<StyleFitDimension, number>;
  observations: string | string[];
  improvements: string | string[];
}

export interface StyleFitFailure {
  at: number;
  phase: StyleFitJob['phase'];
  error: string;
}

export interface StyleFitCallUsage {
  elapsedMs: number;
  tokenUsage?: Record<string, unknown>;
  codexUserAgent?: string;
  reportedModel?: string;
}

export interface StyleFitRound {
  id: string;
  index: number;
  kind: 'fit' | 'validation';
  condition: 'references' | 'textOnly';
  scene: string;
  prompt: string;
  status: 'generating' | 'evaluating' | 'completed' | 'failed' | 'cancelled';
  assetId?: string | null;
  evaluation?: StyleFitEvaluation | null;
  error?: string | null;
  startedAt: number;
  completedAt?: number | null;
  generationUsage?: StyleFitCallUsage | null;
  criticUsage?: StyleFitCallUsage | null;
  failures?: StyleFitFailure[];
}

export interface StyleFitJob {
  id: string;
  name: string;
  status: 'running' | 'completed' | 'exhausted' | 'cancelled' | 'failed';
  phase: 'analyzing' | 'generating' | 'evaluating' | 'revising' | 'verifying' | 'idle';
  createdAt: number;
  updatedAt: number;
  config: StyleFitConfig;
  references: StyleFitReference[];
  rounds: StyleFitRound[];
  bestRoundId?: string | null;
  validationPassed: boolean;
  error?: string | null;
  failures?: StyleFitFailure[];
  usage?: { reportedTotalTokens: number; elapsedMs: number; completedCalls: number; callsWithUsage: number } | null;
}

type StyleWorkspace = Pick<StudioContext, 'workspaceId' | 'lastModified' | 'language'>;
type StyleWorkspaceHost = Pick<StudioDockProps, 'context' | 'getProjectSnapshot' | 'prepareGeneration' | 'workspaceId'>;

export const listStyleProfiles = () => invoke<StyleProfileSummary[]>('style_profiles_list');
export const getStyleProfile = (profileId: string) => invoke<StyleProfileDetail>('style_profile_get', { profileId });
export const getStyleProfilePreview = (profileId: string) =>
  invoke<string>('style_profile_asset', { profileId, assetId: 'preview' });
export const importStyleProfile = (path: string) => invoke<StyleProfileSummary>('style_profile_import', { path });
export const exportStyleProfile = (profileId: string, path: string) =>
  invoke<void>('style_profile_export', { profileId, path });
export const removeStyleProfile = (profileId: string) => invoke<void>('style_profile_remove', { profileId });

function requireStyleWorkspace(getProps: () => StyleWorkspaceHost, basis: StyleWorkspace) {
  const live = getProps();
  const context = live.context();
  const snapshot = live.getProjectSnapshot();
  if (live.workspaceId !== basis.workspaceId || context.workspaceId !== basis.workspaceId
      || snapshot?.workspace_id !== basis.workspaceId) throw new Error('PROJECT_WORKSPACE_CHANGED');
  if (context.lastModified !== basis.lastModified || snapshot.state.last_modified !== basis.lastModified
      || context.language !== basis.language) throw new Error('STALE_PROJECT_STATE');
  return { live, snapshot };
}

async function prepareStyleWorkspace(getProps: () => StyleWorkspaceHost, basis = getProps().context()) {
  const { live } = requireStyleWorkspace(getProps, basis);
  await live.prepareGeneration(basis.workspaceId, basis.lastModified);
  const { snapshot } = requireStyleWorkspace(getProps, basis);
  return { scope: { workspaceId: basis.workspaceId, expectedLastModified: basis.lastModified }, snapshot };
}

export async function saveCurrentStyleProfile(getProps: () => StyleWorkspaceHost, name: string) {
  const { scope, snapshot } = await prepareStyleWorkspace(getProps);
  if (!getStoryboard(snapshot.state).style.trim()) throw new Error('STYLE_PROFILE_EMPTY');
  return invoke<StyleProfileSummary>('style_profile_save_current', { request: { ...scope, name } });
}

function sameStyleReferences(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((reference, index) => reference === right[index]);
}

// Native application emits the ordinary external update, so history receives one
// project change. Wait for that notification before returning a chat receipt.
export async function applyStyleProfile(getProps: () => StyleWorkspaceHost, profileId: string,
  basis = getProps().context(), stillActive = () => true): Promise<ProjectState | undefined> {
  const { scope, snapshot: before } = await prepareStyleWorkspace(getProps, basis);
  if (!stillActive()) return;
  const existingReferences = getStoryboard(before.state).references;
  const state = await invoke<ProjectState>('style_profile_apply', { request: { ...scope, profileId } });
  const applied = getStoryboard(state);
  if (!sameStyleReferences(existingReferences, applied.references)) throw new Error('STYLE_PROFILE_REFERENCES_CHANGED');
  const deadline = Date.now() + 5000;
  for (;;) {
    if (!stillActive()) return;
    const snapshot = getProps().getProjectSnapshot();
    if (snapshot?.workspace_id !== scope.workspaceId) throw new Error('PROJECT_WORKSPACE_CHANGED');
    const board = getStoryboard(snapshot.state);
    if (board.style === applied.style && board.preset_style_sample === applied.preset_style_sample
        && (state.last_modified === scope.expectedLastModified || snapshot.state.last_modified !== scope.expectedLastModified)) return snapshot.state;
    if (Date.now() >= deadline) throw new Error('STYLE_PROFILE_UPDATE_UNCONFIRMED');
    await new Promise(resolve => setTimeout(resolve, 40));
  }
}

export const listStyleFitJobs = (workspaceId: string) => invoke<StyleFitJob[]>('style_fit_list', { workspaceId });
export const getStyleFitJob = (workspaceId: string, jobId: string) => invoke<StyleFitJob>('style_fit_get', { workspaceId, jobId });
export const getStyleFitAsset = (workspaceId: string, jobId: string, assetId: string) =>
  invoke<string>('style_fit_asset', { workspaceId, jobId, assetId });
export const cancelStyleFit = (workspaceId: string, jobId: string) => invoke<StyleFitJob>('style_fit_cancel', { workspaceId, jobId });

export async function startStyleFit(getProps: () => StyleWorkspaceHost, options: StyleFitStartOptions) {
  const basis = getProps().context();
  const { scope } = await prepareStyleWorkspace(getProps, basis);
  return invoke<StyleFitJob>('style_fit_start', { request: { ...scope, language: basis.language, ...options } });
}

export async function continueStyleFit(getProps: () => StyleWorkspaceHost, jobId: string, additionalRounds?: number, feedback?: string) {
  const { scope } = await prepareStyleWorkspace(getProps);
  return invoke<StyleFitJob>('style_fit_continue', { request: { ...scope, jobId, additionalRounds, feedback } });
}

export const saveStyleFitProfile = (workspaceId: string, jobId: string, roundId: string, name: string) =>
  invoke<StyleProfileSummary>('style_fit_save_profile', { request: { workspaceId, jobId, roundId, name } });

export async function stylePromptDigest(prompt: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(prompt));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function matchingStyleProfile(profiles: readonly StyleProfileSummary[], digest: string | null,
  preferredId?: string | null) {
  if (!digest) return undefined;
  const matches = profiles.filter(profile => profile.promptSha256 === digest);
  return matches.find(profile => profile.id === preferredId) ?? (matches.length === 1 ? matches[0] : undefined);
}

export function searchStyleProfiles(profiles: readonly StyleProfileSummary[], query: string) {
  const normalized = query.trim().toLocaleLowerCase();
  return profiles.filter(profile => !normalized || profile.name.toLocaleLowerCase().includes(normalized));
}

export function preferredStyleFitJob(jobs: readonly StyleFitJob[]) {
  return [...jobs].sort((left, right) => Number(right.status === 'running') - Number(left.status === 'running')
    || right.updatedAt - left.updatedAt || right.createdAt - left.createdAt)[0];
}

export function styleFitRoundCounts(job: StyleFitJob) {
  return {
    fit: job.rounds.filter(round => round.kind === 'fit').length,
    validation: job.rounds.filter(round => round.kind === 'validation').length,
  };
}

export function styleFitRoundCanSave(round?: StyleFitRound) {
  return round?.status === 'completed' && Boolean(round.assetId && round.evaluation);
}

export function resolveStyleFitRound(job: StyleFitJob, selectedId?: string | null) {
  return job.rounds.find(round => round.id === selectedId)
    ?? job.rounds.find(round => round.id === job.bestRoundId)
    ?? job.rounds.find(round => styleFitRoundCanSave(round))
    ?? job.rounds.find(round => round.kind === 'fit');
}

export function chooseStyleFitModel(catalog: StudioCatalogOption[], selection: CodexStudioSelection) {
  const codex = catalog.filter(option => option.provider === 'codex');
  const model = codex.find(option => option.model === selection.model) ?? codex.find(option => option.isDefault) ?? codex[0];
  const efforts = modelEfforts(model);
  const effort = (selection.effort && efforts.includes(selection.effort) ? selection.effort : undefined)
    ?? (model?.defaultReasoningEffort && efforts.includes(model.defaultReasoningEffort) ? model.defaultReasoningEffort : undefined)
    ?? efforts[0] ?? '';
  return { model: model?.model ?? '', effort };
}
