import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { localizeAppError } from '../../i18n';
import { artworkTransferBasis, type ArtworkTransfer } from '../../project/artworkTransfer';
import { isProjectRecord, sameProjectContent, sameProjectValue } from '../../project/history';
import type { ProjectInfo } from '../../project/model';
import { getStoryboard } from '../../project/storyboard';
import {
  getStudioImageRegion, getStudioRegion, isStudioAttachments, isStudioGeneratedImageFilename, isStudioSceneText, isStudioTarget, MAX_STUDIO_SOURCE_LENGTH,
  parseStudioActions, parseStudioCharacterExtraction, studioTargetPageId,
  type StudioAction, type StudioContext, type StudioDockProps, type StudioPageContext, type StudioTarget,
  type StudioPendingCandidates, type StudioToolReceipt, type StudioToolRequest,
} from '../../storyboard/contract';
import { applyStudioBatch } from '../../storyboard/operations';
import { buildStudioContext } from '../../storyboard/preview';
import { prepareStudioStyleActions } from '../../storyboard/studioStyleActions';
import { drawStudioCharacterDesign, readStudioCharacterDesign, type StudioCharacterDesignCandidate } from './studioCharacterDesign';
import { applyStudioCharacterExtraction, type CharacterExtractionSummary } from './studioCharacterExtraction';
import { studioModelName, type CodexStudioSelection, type StudioModelSelection } from './studioModels';
import { boundedExplicitUserInstructions, canPaginateStudio, MAX_CLARIFICATION_ANSWER_LENGTH, readStudioChatResult,
  sameStudioRevision, splitStudioChatActions, type IllustrationRequest, type IllustrationUserInput, type PageFeedbackMode, type Pagination,
  type StudioChatResult, type StudioClarification, type StudioClarificationChoice } from './studioRequests';
import { renderedIllustrationAttemptCount, type useIllustrationQueue } from './useIllustrationQueue';
import { readStudioUsage, type StudioTokenUsage } from './studioUsage';
import { useStudioCharacterDesign } from './useStudioCharacterDesign';
import { applyStudioStyleReferences, drawStudioStyleDesign, useStudioStyleDesign } from './useStudioStyleDesign';
import { applyStyleProfile } from './styleToolsApi';
import { CONVERSATION_STORAGE_ERROR, StudioConversationArchive, type RestoredStudioConversation } from './studioConversationArchive';
import { pageChatCanApply, pageLocalResultTarget, plannedImageRegions, samePageChatBasis } from './studioPageChatScope';

export type { StudioClarification, StudioClarificationOption, StudioClarificationChoice } from './studioRequests';

interface PageFeedbackOptions {
  mode: PageFeedbackMode;
  illustrationScene?: string;
  pageId?: string;
  regionId?: string;
  draftScene?: { base: string; text: string };
  maxAttempts?: number;
  candidateId?: string;
  candidateImage?: string;
  isCandidateCurrent?: () => boolean;
  stageIllustration: (preparedScene: string | undefined, pageId: string, attachments?: string[], instructionOverride?: string,
    originRequestId?: string, imageSelection?: CodexStudioSelection, userInput?: IllustrationUserInput) => boolean;
}

export interface StudioIntent {
  message: string;
  illustrationUserInput?: IllustrationUserInput;
  source?: string;
  userLabel?: string;
  proposal?: Pagination;
  target?: StudioTarget;
  pageFeedback?: PageFeedbackOptions;
  restyleDraft?: (pageId: string, regionId?: string) => { base: string; text: string } | null;
  attachments?: string[];
}

export interface StudioTurn {
  id: string;
  startedAt: number;
  intent: StudioIntent;
  selection?: StudioModelSelection;
  imageSelection?: CodexStudioSelection;
  modelLabel?: string;
  usage?: StudioTokenUsage;
  external?: boolean;
  workspaceId?: string;
  requestRevision?: string;
  requestPageId?: string | null;
  requestRegionId?: string | null;
  pageId: string | null;
  page?: Pick<StudioPageContext, 'role' | 'number' | 'isBackCover'>;
  language: string;
  reply?: string;
  status: 'pending' | 'applied' | 'stopped' | 'failed' | 'review' | 'replied' | 'clarify';
  target?: StudioTarget;
  revealTarget?: StudioTarget;
  targetChoices?: StudioTarget[];
  clarification?: StudioClarification;
  clarificationAnswered?: boolean;
  error?: string;
  enqueued?: number;
  illustrationPageId?: string;
  illustrationOutcome?: StudioIllustrationOutcome;
  characterExtraction?: CharacterExtractionSummary;
  characterDesign?: { name: string; decision?: 'adopted' | 'discarded' };
  styleDesign?: { decision?: 'adopted' | 'discarded' };
  paginationDecision?: 'adopted' | 'discarded';
  archiveInterrupted?: boolean;
  restored?: boolean;
  retryRestricted?: boolean;
  unavailableAttachments?: string[];
}

export interface StudioIllustrationOutcome {
  status: 'queued' | 'review' | 'applied' | 'declined' | 'failed';
  queued: number;
  review: number;
  applied: number;
  declined: number;
  failed: number;
  retained?: number;
  error?: string;
}

export type StudioChatPhase = 'responding' | 'extracting' | 'drawing-character' | 'drawing-style' | 'applying-formatting' | 'applying-style-profile' | null;

export function studioChatProgressKey(phase: StudioChatPhase) {
  if (phase === 'extracting') return 'studio.savingExtractedCharacters';
  if (phase === 'drawing-character') return 'studio.drawingCharacterDesign';
  if (phase === 'drawing-style') return 'studio.drawingStyleDesign';
  if (phase === 'applying-formatting') return 'studio.applyingFormatting';
  if (phase === 'applying-style-profile') return 'studio.styleTools.applyingProfile';
  return 'studio.thinking';
}

export interface StudioPaginationProposal {
  context: StudioContext;
  action: Pagination;
  accompanying: StudioAction[];
  source?: string;
  turnId?: string;
  imageSelection?: CodexStudioSelection;
}

interface StudioSendOutcome {
  destination?: 'proposal' | 'characters' | 'style';
  revealTarget?: StudioTarget;
}

interface StudioResultExecution extends StudioSendOutcome {
  updates: Partial<StudioTurn>;
  status: StudioToolReceipt['status'];
  review?: StudioToolReceipt['review'];
}

export interface EditorExecutionReceipt {
  threadId: string;
  requestId: string;
  status: StudioToolReceipt['status'] | 'failed' | 'stopped' | 'declined';
  projectRevision: string;
  changed: boolean;
  queued: number;
  target?: StudioTarget;
  review?: StudioToolReceipt['review'];
  error?: string;
}

type StudioQueueTools = Pick<ReturnType<typeof useIllustrationQueue>, 'prepareRequests' | 'getPendingJobs' | 'getJobOutcome' | 'refine'>
  & Partial<Pick<ReturnType<typeof useIllustrationQueue>, 'getJobOutcomes'>>;

interface ActiveStudioRequest {
  id: string;
  sent: boolean;
  illustrationUserInput?: IllustrationUserInput;
  dispatched?: boolean;
  finished?: boolean;
  external?: boolean;
  signal?: AbortSignal;
  expiresAt?: number;
  extraction?: AbortController;
  formatting?: AbortController;
  artworkTransfer?: AbortController;
  pageBasis?: { pageId: string; project: ProjectInfo; regionIds?: string[] };
  followups?: {
    intent: StudioIntent;
    included: string[];
    queued: string[];
    submitting?: Promise<boolean>;
  };
}

function withFollowups(intent: StudioIntent, additions: readonly string[]): StudioIntent {
  if (!additions.length) return intent;
  const join = (initial?: string) => [initial, ...additions].filter(Boolean).join('\n\n');
  const previousInput = intent.illustrationUserInput;
  const latest = additions.join('\n\n');
  const illustrationUserInput = previousInput?.explicitUserClarification
    ? { ...previousInput, explicitUserClarification: boundedExplicitUserInstructions(join(previousInput.explicitUserClarification)) ?? latest }
    : { explicitUserInstructions: boundedExplicitUserInstructions(join(previousInput?.explicitUserInstructions)) ?? latest };
  return { ...intent, message: join(intent.message), illustrationUserInput,
    ...(intent.userLabel !== undefined && { userLabel: join(intent.userLabel) }) };
}

interface PendingClarification {
  turn: StudioTurn;
  threadId: string;
  context: StudioContext;
  project: ProjectInfo;
}

const noArchive = () => null;
const noArchiveSubscription = () => () => {};

function requireCurrentChatContext(live: StudioDockProps, context: StudioContext, stale: string, requireConnection = true,
  pageBasis?: ActiveStudioRequest['pageBasis'], transfer?: { operation: ArtworkTransfer; project: ProjectInfo }) {
  const project = live.getProjectSnapshot();
  if (project?.workspace_id !== context.workspaceId || live.assets.workspaceId !== context.workspaceId) throw new Error('PROJECT_WORKSPACE_CHANGED');
  const current = live.context();
  const sameRevision = sameStudioRevision(context, current) && context.lastModified === project.state.last_modified;
  const canRebase = !sameRevision && current.language === context.language && current.lastModified === project.state.last_modified
    && (transfer ? sameProjectValue(artworkTransferBasis(transfer.project.state, transfer.operation), artworkTransferBasis(project.state, transfer.operation))
      : pageBasis && samePageChatBasis(pageBasis.project.state, context, project.state, current, pageBasis.pageId, pageBasis.regionIds));
  if ((requireConnection && !live.enabled) || (!sameRevision && !canRebase)) throw new Error(stale);
  return { current, project };
}

export function useStudioChat(
  getProps: () => StudioDockProps,
  selection: StudioModelSelection,
  enabled: boolean,
  enqueue: (requests: IllustrationRequest[], selection: CodexStudioSelection) => number,
  queueTools?: StudioQueueTools,
  persistence?: { workspaceId: string; illustrationRevision?: string; pageId?: string },
) {
  const { t } = useTranslation();
  const pageScope = persistence?.pageId;
  const [turns, setTurns] = useState<StudioTurn[]>([]);
  const liveTurns = useRef<StudioTurn[]>([]);
  const replaceTurns = useCallback((next: StudioTurn[]) => {
    liveTurns.current = next;
    setTurns(next);
  }, []);
  const [archive] = useState(() => persistence ? new StudioConversationArchive(persistence.workspaceId, undefined, pageScope) : null);
  const archiveState = useSyncExternalStore(archive?.subscribe ?? noArchiveSubscription,
    archive?.getSnapshot ?? noArchive, archive?.getSnapshot ?? noArchive);
  const [phase, setPhase] = useState<StudioChatPhase>(null);
  const [followupStatus, setFollowupStatus] = useState<'accepted' | 'queued' | null>(null);
  const [submittingFollowup, setSubmittingFollowup] = useState(false);
  const [proposal, setProposal] = useState<StudioPaginationProposal | null>(null);
  const liveProposal = useRef<StudioPaginationProposal | null>(null);
  const assignProposal = useCallback((value: StudioPaginationProposal | null) => {
    liveProposal.current = value;
    setProposal(value);
  }, []);
  const [proposalError, setProposalError] = useState('');
  const thread = useRef<{ workspaceId: string; id: string } | null>(null);
  const releasedThread = useRef<string | null>(null);
  const previousExecution = useRef<EditorExecutionReceipt | null>(null);
  const active = useRef<ActiveStudioRequest | null>(null);
  const pendingClarification = useRef<PendingClarification | null>(null);
  const persistLatest = useRef<() => void>(() => {});

  const updateTurn = useCallback((id: string, updates: Partial<StudioTurn>) => {
    replaceTurns(liveTurns.current.map(turn => turn.id === id ? { ...turn, ...updates } : turn));
    persistLatest.current();
  }, [replaceTurns]);

  const appendFollowup = useCallback(async (input: string) => {
    const request = active.current;
    const followups = request?.followups;
    const turn = liveTurns.current.find(candidate => candidate.id === request?.id);
    if (!request || !followups || !turn?.workspaceId || followups.submitting || request.finished
      || getProps().getProjectSnapshot()?.workspace_id !== turn.workspaceId) return false;
    const message = input.trim();
    if (!message) return false;
    const intent = withFollowups(followups.intent, [...followups.included, ...followups.queued, message]);
    if (!boundedExplicitUserInstructions(intent.message)) throw new Error('STORYBOARD_FOLLOWUP_TOO_LONG');
    const submit = async () => {
      let appended = false;
      if (request.sent && !followups.queued.length) {
        try {
          await invoke('storyboard_chat_followup', { workspaceId: turn.workspaceId, requestId: request.id, message });
          appended = true;
        } catch (error) {
          if (String(error instanceof Error ? error.message : error) !== 'STORYBOARD_FOLLOWUP_NOT_ACTIVE') throw error;
        }
      }
      if (active.current !== request) return false;
      (appended ? followups.included : followups.queued).push(message);
      updateTurn(request.id, { intent });
      setFollowupStatus(appended && turn.selection?.provider !== 'agy' ? 'accepted' : 'queued');
      return true;
    };
    setSubmittingFollowup(true);
    followups.submitting = submit();
    try {
      return await followups.submitting;
    } finally {
      followups.submitting = undefined;
      if (active.current === request) setSubmittingFollowup(false);
    }
  }, [getProps, updateTurn]);

  const recordDecision = useCallback((id: string, decision: 'adopted' | 'discarded') => {
    const previous = previousExecution.current;
    const project = getProps().getProjectSnapshot();
    if (previous?.requestId === id && project && project.workspace_id === thread.current?.workspaceId) {
      previousExecution.current = { ...previous, status: decision === 'adopted' ? 'applied' : 'declined',
        changed: previous.changed || (decision === 'adopted' && project.state.last_modified !== previous.projectRevision),
        projectRevision: project.state.last_modified };
    }
  }, [getProps]);

  const recordCharacterDecision = useCallback(({ id, name, target }: StudioCharacterDesignCandidate, decision: 'adopted' | 'discarded') => {
    recordDecision(id, decision);
    const project = getProps().getProjectSnapshot();
    const cards = decision === 'adopted' && project?.workspace_id === target.workspaceId
      ? getStoryboard(project.state).characters.filter(card => target.original ? card.id === target.original.id : card.name === target.design.name)
      : [];
    const adoptedTarget = cards.length === 1 ? { kind: 'character' as const, id: cards[0].id } : undefined;
    if (adoptedTarget && previousExecution.current?.requestId === id) previousExecution.current = { ...previousExecution.current, target: adoptedTarget };
    updateTurn(id, { status: decision === 'adopted' ? 'applied' : 'replied', characterDesign: { name, decision },
      ...(adoptedTarget && { target: adoptedTarget, revealTarget: adoptedTarget }) });
  }, [getProps, recordDecision, updateTurn]);
  const { stage: stageCharacterDesign, ...characterDesign } = useStudioCharacterDesign(getProps, recordCharacterDecision);
  const recordStyleDecision = useCallback((id: string, decision: 'adopted' | 'discarded') => {
    recordDecision(id, decision);
    updateTurn(id, { status: decision === 'adopted' ? 'applied' : 'replied', styleDesign: { decision } });
  }, [recordDecision, updateTurn]);
  const { stage: stageStyleDesign, ...styleDesign } = useStudioStyleDesign(getProps, recordStyleDecision);

  const resetTransientConversation = () => {
    if (active.current || liveProposal.current || characterDesign.hasCandidates() || styleDesign.hasCandidates()) return false;
    const previous = thread.current;
    thread.current = null;
    previousExecution.current = null;
    if (previous) void invoke('close_storyboard_chat', { workspaceId: previous.workspaceId, threadId: previous.id }).catch(() => {});
    pendingClarification.current = null;
    replaceTurns([]);
    setProposalError('');
    return true;
  };

  const stopRequest = useCallback(() => {
    const request = active.current;
    active.current = null;
    request?.extraction?.abort();
    request?.formatting?.abort();
    request?.artworkTransfer?.abort();
    if (request?.sent) void invoke('storyboard_cancel', { requestId: request.id }).catch(() => {});
    return request;
  }, []);

  const stop = useCallback(() => {
    if (active.current?.finished) return;
    const request = stopRequest();
    if (!request) return;
    setPhase(null);
    setSubmittingFollowup(false);
    setFollowupStatus(null);
    const currentThread = thread.current;
    const snapshot = getProps().getProjectSnapshot();
    if (!request.external && currentThread && snapshot?.workspace_id === currentThread.workspaceId && request.dispatched) {
      previousExecution.current = { threadId: currentThread.id, requestId: request.id, status: 'stopped', projectRevision: snapshot.state.last_modified,
        changed: false, queued: 0 };
    }
    updateTurn(request.id, { status: 'stopped' });
  }, [getProps, stopRequest, updateTurn]);

  useEffect(() => () => {
    stopRequest();
    const previous = thread.current;
    if (previous && releasedThread.current !== previous.id) {
      void invoke('close_storyboard_chat', { workspaceId: previous.workspaceId, threadId: previous.id }).catch(() => {});
    }
  }, [stopRequest]);
  useEffect(() => {
    if (!enabled && (!active.current?.external || active.current.sent)) stop();
  }, [enabled, stop]);

  const getPendingCandidates = useCallback((): StudioPendingCandidates => {
    const live = getProps();
    const context = live.context();
    const pagination = liveProposal.current;
    return {
      pageIllustrations: (queueTools?.getPendingJobs() ?? []).flatMap(job => {
        if (job.status === 'applied' || job.status === 'kept' || job.status === 'failed') return [];
        return [{ id: job.id, pageId: job.page.id, workspaceId: context.workspaceId, language: context.language,
          ...(job.region && { regionId: job.region.id }),
          projectRevision: context.lastModified, status: job.status, candidateImage: job.candidate,
          scene: job.proposedScene ?? job.plannedScene ?? job.refinement?.preparedScene ?? job.region?.scene ?? job.page.scene }];
      }).slice(0, 24),
      characterDesigns: characterDesign.getCandidates().filter(item => !item.adopting && item.target.workspaceId === context.workspaceId)
        .slice(0, 16).map(item => ({ id: item.id, name: item.name, filename: item.image,
          existingCharacterId: item.target.design.existingCharacterId ?? undefined })),
      styleDesigns: styleDesign.getCandidates().filter(item => !item.adopting && item.target.workspaceId === context.workspaceId)
        .slice(0, 6).map(item => ({ id: item.id, filename: item.filename, description: item.description })),
      ...(pagination && { pagination: { id: pagination.turnId, projectRevision: pagination.context.lastModified,
        stale: !sameStudioRevision(pagination.context, context) } }),
    };
  }, [characterDesign, getProps, queueTools, styleDesign]);

  const executionReceipt = useCallback((threadId: string | undefined): EditorExecutionReceipt | undefined => {
    const previous = previousExecution.current;
    if (!threadId || previous?.threadId !== threadId) return undefined;
    const jobs = queueTools?.getJobOutcomes?.(previous.requestId);
    if (jobs && jobs.length > 1) {
      const queued = jobs.filter(job => ['queued', 'drawing', 'applying'].includes(job.status)).length;
      const reviews = jobs.filter(job => job.status === 'review');
      const failure = jobs.find(job => job.status === 'failed' && !renderedIllustrationAttemptCount(job));
      const status: EditorExecutionReceipt['status'] = queued ? 'queued' : reviews.length ? 'review'
        : failure ? 'failed' : jobs.some(job => job.status === 'applied') ? 'applied' : 'declined';
      return { ...previous, status, queued, changed: previous.changed || jobs.some(job => job.status === 'applied'),
        projectRevision: getProps().getProjectSnapshot()?.state.last_modified ?? previous.projectRevision,
        review: reviews.length === 1 && !queued ? { kind: 'page' as const, id: reviews[0].id } : undefined,
        ...(failure?.error && { error: failure.error.slice(0, 1000) }) };
    }
    const job = jobs?.[0] ?? queueTools?.getJobOutcome(previous.requestId);
    if (!job) return previous;
    const status = job.status === 'kept' || job.status === 'failed' && renderedIllustrationAttemptCount(job) > 0 ? 'declined'
      : job.status === 'drawing' || job.status === 'applying' ? 'queued' : job.status;
    return { ...previous, status, queued: status === 'queued' ? 1 : 0, changed: previous.changed || status === 'applied',
      projectRevision: job.decisionRevision ?? previous.projectRevision,
      review: status === 'review' ? { kind: 'page', id: job.id } : undefined, ...(job.error && { error: job.error.slice(0, 1000) }) };
  }, [getProps, queueTools]);

  const persistConversation = useCallback(() => {
    if (!archive || thread.current?.workspaceId !== archive.workspaceId || thread.current.id !== archive.getSnapshot().summary?.id) return;
    const updated = liveTurns.current.map(turn => {
      if (!turn.enqueued || turn.restored) return turn;
      const job = queueTools?.getJobOutcome(turn.id);
      const jobs = queueTools?.getJobOutcomes?.(turn.id) ?? (job ? [job] : []);
      if (!jobs.length) return turn;
      const queued = jobs.filter(job => ['queued', 'drawing', 'applying'].includes(job.status)).length;
      const review = jobs.filter(job => job.status === 'review').length;
      const applied = jobs.filter(job => job.status === 'applied').length;
      const declined = jobs.filter(job => job.status === 'kept' && !renderedIllustrationAttemptCount(job)).length;
      const failures = jobs.filter(job => job.status === 'failed' && !renderedIllustrationAttemptCount(job));
      const failed = failures.length;
      const retained = jobs.reduce((count, job) => job.status === 'failed' || job.status === 'kept'
        ? count + renderedIllustrationAttemptCount(job) : count, 0);
      const outcome: StudioIllustrationOutcome = { status: queued ? 'queued' : review ? 'review' : failed ? 'failed' : applied ? 'applied' : 'declined',
        queued, review, applied, declined, failed, ...(retained && { retained }), error: failures[0]?.error };
      return sameProjectValue(turn.illustrationOutcome, outcome) ? turn : { ...turn, illustrationOutcome: outcome };
    });
    if (updated.some((turn, index) => turn !== liveTurns.current[index])) replaceTurns(updated);
    archive.stage(liveTurns.current, executionReceipt(thread.current.id) ?? null);
  }, [archive, executionReceipt, queueTools, replaceTurns]);
  useLayoutEffect(() => { persistLatest.current = persistConversation; }, [persistConversation]);
  useEffect(() => { persistConversation(); }, [persistConversation, persistence?.illustrationRevision]);

  const releaseNativeThread = useCallback(async () => {
    const previous = thread.current;
    if (!previous || releasedThread.current === previous.id) return;
    await invoke('close_storyboard_chat', { workspaceId: previous.workspaceId, threadId: previous.id });
    releasedThread.current = previous.id;
  }, []);

  const restoreConversation = useCallback((conversation: RestoredStudioConversation) => {
    if (!archive || getProps().getProjectSnapshot()?.workspace_id !== archive.workspaceId) throw new Error('PROJECT_CHANGED');
    thread.current = { workspaceId: archive.workspaceId, id: conversation.summary.id };
    releasedThread.current = null;
    pendingClarification.current = null;
    previousExecution.current = conversation.receipt;
    assignProposal(null);
    setProposalError('');
    replaceTurns(conversation.turns);
  }, [archive, assignProposal, getProps, replaceTurns]);

  const openInitialConversation = useCallback(() => archive?.activate({ kind: 'initial' }, getProps().language,
    async () => true, restoreConversation), [archive, getProps, restoreConversation]);

  useEffect(() => {
    if (archive && !archive.getSnapshot().summary && !archive.getSnapshot().loadError) void openInitialConversation();
  }, [archive, openInitialConversation]);

  useEffect(() => {
    if (!archive) return;
    let disposed = false;
    const unlisten = listen<{ workspaceId: string; warning: string | null }>('storybook-conversation-warning', ({ payload }) => {
      if (!disposed && payload.workspaceId === archive.workspaceId) archive.setWarning(payload.warning);
    });
    return () => { disposed = true; void unlisten.then(stop => stop()).catch(() => {}); };
  }, [archive]);

  const prepareConversationSwitch = async () => {
    if (active.current || liveProposal.current || characterDesign.hasCandidates() || styleDesign.hasCandidates()
      || queueTools?.getPendingJobs().some(job => (!pageScope || job.page.id === pageScope)
        && ['queued', 'drawing', 'applying', 'review'].includes(job.status))) return false;
    persistLatest.current();
    if (archive && !(await archive.flush())) return false;
    await releaseNativeThread();
    return true;
  };

  const newConversation = () => archive
    ? archive.activate({ kind: 'create' }, getProps().language, prepareConversationSwitch, restoreConversation)
    : resetTransientConversation();

  const openConversation = (id: string) => archive && archive.getSnapshot().summary?.id !== id
    ? archive.activate({ kind: 'open', id }, getProps().language, prepareConversationSwitch, restoreConversation)
    : Promise.resolve(false);

  const retryArchive = () => {
    if (!archive) return Promise.resolve(false);
    if (archive.getSnapshot().saveError) return archive.flush();
    if (archive.getSnapshot().loadError) return archive.retryActivation(getProps().language, prepareConversationSwitch, restoreConversation);
    if (archive.getSnapshot().migrationWarning) return archive.retryMigration();
    if (!archive.getSnapshot().summary) return openInitialConversation() ?? Promise.resolve(false);
    return Promise.resolve(true);
  };

  const prepareWorkspaceChange = useCallback(async (mode: 'switch' | 'save-as') => {
    if (!archive) return () => {};
    archive.setLeaving(true);
    const release = () => archive.setLeaving(false);
    try {
      await archive.waitForActivation();
      if (mode === 'switch') stop();
      persistLatest.current();
      if (!(await archive.flush()) && mode === 'switch') throw new Error(archive.getSnapshot().saveError ?? CONVERSATION_STORAGE_ERROR);
      if (mode === 'switch') await releaseNativeThread();
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }, [archive, releaseNativeThread, stop]);

  const recordExecution = useCallback((request: ActiveStudioRequest, threadId: string, context: StudioContext,
    execution: StudioResultExecution) => {
    const snapshot = getProps().getProjectSnapshot();
    if (snapshot?.workspace_id !== context.workspaceId) return;
    previousExecution.current = { threadId, requestId: request.id, status: execution.status,
      projectRevision: snapshot.state.last_modified,
      changed: request.pageBasis ? execution.updates.status === 'applied' : snapshot.state.last_modified !== context.lastModified,
      queued: execution.updates.enqueued ?? 0, target: execution.updates.target, review: execution.review };
  }, [getProps]);

  const apply = useCallback((actions: StudioAction[], context: StudioContext, chosen: CodexStudioSelection,
    source?: string, stillActive: () => boolean = () => true, attachments?: string[], request?: ActiveStudioRequest,
    intent?: Pick<StudioIntent, 'pageFeedback' | 'restyleDraft'>) => {
    const live = getProps();
    const { current, project } = requireCurrentChatContext(live, context, t('studio.staleChat'), request ? !request.external : false, request?.pageBasis);
    if (!stillActive()) throw new Error('CODEX_REQUEST_CANCELLED');

    const planned = splitStudioChatActions(actions, attachments);
    if (!planned) throw new Error(t(actions.some(action => action.type === 'illustrate' && action.regionId)
      ? 'studio.generationRegionLimit' : 'studio.singlePageIllustration'));
    const { edits } = planned;
    if (planned.requests.length && (!live.enabled || !live.models.canUse(chosen))) throw new Error('STUDIO_ILLUSTRATION_QUEUE_UNAVAILABLE');
    const feedback = intent?.pageFeedback;
    const drawingOrigin = { ...request?.illustrationUserInput, ...(request && queueTools && { originRequestId: request.id }) };
    const requests = planned.requests.map(drawing => {
      if (drawing.restyle) {
        const page = context.pages.find(item => item.id === drawing.pageId);
        const scene = drawing.regionId === undefined ? page?.scene : getStudioImageRegion(context, drawing.pageId, drawing.regionId)?.scene;
        const savedDraft = intent?.restyleDraft?.(drawing.pageId, drawing.regionId);
        const draft = savedDraft?.base === scene && isStudioSceneText(savedDraft?.text) && savedDraft.text.trim() ? savedDraft.text : undefined;
        return { ...drawing, ...drawingOrigin,
          ...(draft !== undefined && { proposedScene: draft, preparedSceneIsDraft: true }) };
      }
      const matchesFeedback = drawing.pageId === feedback?.pageId && drawing.regionId === feedback?.regionId;
      const page = context.pages.find(item => item.id === drawing.pageId);
      const region = getStudioImageRegion(context, drawing.pageId, drawing.regionId);
      const existing = Boolean(drawing.candidateId || (region ? region.hasImage : page?.hasImage));
      const captured = matchesFeedback ? feedback.draftScene : existing ? intent?.restyleDraft?.(drawing.pageId, drawing.regionId) : undefined;
      const draft = captured?.base === (region?.scene ?? page?.scene) && isStudioSceneText(captured?.text) && captured.text.trim()
        && !edits.some(action => 'pageId' in action && action.pageId === drawing.pageId && (action.type === 'edit' && action.scene !== undefined
          || action.type === 'regions' && action.edits.some(edit => edit.id === drawing.regionId && edit.scene !== undefined)))
        ? captured.text : undefined;
      return { ...drawing, ...drawingOrigin,
        ...(existing && matchesFeedback && !drawing.autoRefine && feedback.maxAttempts !== undefined
          && { autoRefine: { maxAttempts: feedback.maxAttempts } }),
        ...(drawing.proposedScene === undefined && draft !== undefined && { proposedScene: draft, preparedSceneIsDraft: true }) };
    });
    if (edits.some(action => action.type === 'paginate')) {
      if (!canPaginateStudio(project.state, current)) throw new Error(t('studio.paginationBlocked'));
      if (source) edits.push({ type: 'materials', source });
    }
    const regionRequests = requests.some(drawing => drawing.regionId !== undefined);
    const structuralEdits = edits.some(action => action.type === 'layout' || action.type === 'regions');
    let projected;
    if (regionRequests || structuralEdits) {
      const draft = applyStudioBatch(project.state, context.language,
        [...edits, ...actions.filter(action => action.type === 'illustrate')], true, live.systemFonts).state;
      if (regionRequests) projected = { project: draft,
        context: buildStudioContext({ ...project, state: draft }, context.language, context.selectedPageId, live.systemFonts, context.selectedRegionId) };
    }
    const stage = requests.length && queueTools
      ? projected ? queueTools.prepareRequests(requests, chosen, projected) : queueTools.prepareRequests(requests, chosen)
      : () => enqueue(requests, chosen);
    if (!stage) throw new Error(t('studio.noJobsAdded'));
    let edited = false;
    if (edits.length) {
      live.apply(edits, current.lastModified);
      const updated = live.getProjectSnapshot();
      if (updated?.workspace_id !== context.workspaceId) throw new Error('PROJECT_WORKSPACE_CHANGED');
      edited = updated.state.last_modified !== project.state.last_modified;
    }
    if (requests.length) {
      // The host commits to its active project synchronously. Re-read that snapshot for the
      // illustration even when the window is hidden and will not paint another frame.
      if (!stillActive()) return { edited, enqueued: 0 };
      const latest = getProps().context();
      if (latest.workspaceId !== context.workspaceId || latest.language !== context.language) {
        throw new Error(t('studio.staleChat'));
      }
      const enqueued = stage();
      if (regionRequests && enqueued !== requests.length) throw new Error(t('studio.noJobsAdded'));
      return { edited, enqueued };
    }
    return { edited, enqueued: 0 };
  }, [enqueue, getProps, queueTools, t]);

  const executeResult = useCallback(async (result: StudioChatResult, context: StudioContext, project: ProjectInfo,
    intent: StudioIntent, chosen: CodexStudioSelection, request: ActiveStudioRequest, currentCandidate: () => boolean): Promise<StudioResultExecution | undefined> => {
    const live = getProps();
    const pageFeedback = intent.pageFeedback;
    const stillActive = () => active.current === request && !request.signal?.aborted
      && (request.expiresAt === undefined || Date.now() < request.expiresAt);
    if (!stillActive()) return;
    const { targetChoices } = result;
    const scope = request.pageBasis?.pageId;
    if (scope && (result.actions.some(action => !pageChatCanApply(action, scope))
      || result.characterDesign || result.characterExtraction || result.styleDesign || result.styleReferences || result.styleProfileApply
      || result.pageFeedback && result.pageFeedback.pageId !== scope)) throw new Error(t('studio.pageConversationOnly'));
    const bookPage = !scope && !request.external ? pageLocalResultTarget(result, intent.target) : undefined;
    const resultPage = scope ?? bookPage;
    if (resultPage) request.pageBasis = { pageId: resultPage, project, regionIds: plannedImageRegions(result) };
    const transfer = result.actions.find(action => action.type === 'transferArtwork');
    const latest = requireCurrentChatContext(live, context, t('studio.staleChat'), !request.external, request.pageBasis,
      transfer && { operation: transfer, project });
    // A background page edit must not move the canvas away from the page being edited now.
    const preserveSelection = scope || (bookPage && latest.current.selectedPageId !== context.selectedPageId);
    const actions = preserveSelection ? result.actions.filter(action => action.type !== 'select') : result.actions;
    const illustration = actions.find(action => action.type === 'illustrate');
    const restyleTarget: StudioTarget | undefined = illustration?.restyle ? illustration.regionId === undefined
      ? { kind: 'page', id: illustration.pageId } : { kind: 'region', pageId: illustration.pageId, id: illustration.regionId } : undefined;
    const styleProfileTarget = result.styleProfileApply ? { kind: 'style' as const } : undefined;
    const revealTarget = restyleTarget ?? result.revealTarget ?? styleProfileTarget;
    const extraction = parseStudioCharacterExtraction(result.characterExtraction, context);
    const plannedPageId = result.pageFeedback?.pageId ?? extraction?.pageId ?? illustration?.pageId ?? transfer?.to.pageId;
    const target = restyleTarget ?? result.target ?? styleProfileTarget ?? intent.target ?? (plannedPageId ? { kind: 'page' as const, id: plannedPageId } : undefined);
    const targetPage = context.pages.find(item => item.id === studioTargetPageId(target));
    const finish = (updates: Partial<StudioTurn>, destination?: StudioSendOutcome['destination']): StudioResultExecution => {
      const finalUpdates = { target, revealTarget, targetChoices, clarification: result.clarification, reply: result.reply || undefined,
        ...(targetPage && { pageId: targetPage.id, page: { role: targetPage.role, number: targetPage.number, isBackCover: targetPage.isBackCover } }), ...updates };
      updateTurn(request.id, finalUpdates);
      const status = updates.enqueued ? 'queued' : updates.status === 'applied' ? 'applied'
        : updates.status === 'review' ? 'review' : updates.status === 'clarify' ? 'clarify' : 'replied';
      const review = destination ? { kind: destination === 'proposal' ? 'pagination' as const
        : destination === 'characters' ? 'character' as const : 'style' as const, id: request.id } : undefined;
      return { destination, revealTarget, updates: finalUpdates, status, ...(status === 'review' && { review }) };
    };

    const needsGenerator = Boolean(result.characterDesign || result.styleDesign || illustration
      || result.pageFeedback?.plan.action === 'illustration' || result.pageFeedback?.plan.action === 'refine');
    if (needsGenerator && (!live.enabled || !live.models.canUse(chosen))) throw new Error('STUDIO_ILLUSTRATION_QUEUE_UNAVAILABLE');
    if (!currentCandidate()) throw new Error(t('studio.feedbackCandidateUnavailable'));
    if (result.clarification || targetChoices?.length) {
      return finish({ status: 'clarify', reply: result.clarification?.question ?? result.pageFeedback?.plan.reply ?? result.reply });
    }

    if (transfer) {
      if (!live.transferArtwork) throw new Error('STUDIO_TOOL_UNAVAILABLE');
      const controller = new AbortController();
      request.artworkTransfer = controller;
      try {
        const { mode, from, to } = transfer;
        await live.transferArtwork({ mode, from, to }, latest.current.lastModified, request.signal ?? controller.signal);
      } finally {
        request.artworkTransfer = undefined;
      }
      if (stillActive()) return finish({ status: 'applied' });
      return;
    }

    if (result.styleProfileApply) {
      setPhase('applying-style-profile');
      const applied = await applyStyleProfile(getProps, result.styleProfileApply.profileId, context, stillActive);
      if (!applied || !stillActive()) return;
      return finish({ status: applied.last_modified === context.lastModified ? 'replied' : 'applied' }, 'style');
    }

    if (result.characterDesign != null) {
      const design = readStudioCharacterDesign(result.characterDesign);
      if (!design || actions.length || result.characterExtraction != null
          || (target && (target.kind !== 'character' || target.id !== design.existingCharacterId))) {
        throw new Error('STUDIO_INVALID_CHARACTER_DESIGN');
      }
      updateTurn(request.id, { page: undefined, pageId: null, characterDesign: { name: design.name } });
      setPhase('drawing-character');
      request.sent = true;
      const candidate = await drawStudioCharacterDesign(getProps, project, design, chosen, request.id,
        stillActive, intent.attachments);
      request.sent = false;
      if (!candidate || !stillActive()) return;
      if (!stageCharacterDesign(candidate)) throw new Error('STUDIO_INVALID_CHARACTER_DESIGN');
      return finish({ status: 'review', characterDesign: { name: candidate.name } }, 'characters');
    }

    if (result.styleDesign) {
      updateTurn(request.id, { page: undefined, pageId: null, styleDesign: {} });
      setPhase('drawing-style');
      request.sent = true;
      const candidate = await drawStudioStyleDesign(getProps, project, context, result.styleDesign, chosen, request.id,
        stillActive);
      request.sent = false;
      if (!candidate || !stillActive()) return;
      if (!stageStyleDesign(candidate)) throw new Error(t('studio.invalidReply'));
      return finish({ status: 'review', styleDesign: {} }, 'style');
    }

    if (result.styleReferences) {
      const styleActions = actions.filter(action => action.type === 'style');
      const edited = await applyStudioStyleReferences(getProps, context, result.styleReferences, styleActions,
        stillActive);
      if (!stillActive()) return;
      return finish({ status: edited ? 'applied' : 'replied', reply: result.reply || undefined });
    }

    if (result.pageFeedback) {
      const { pageId, plan } = result.pageFeedback;
      if (plan.reply !== null) return finish({ status: plan.action === 'clarify' ? 'clarify' : 'replied', reply: plan.reply });

      const capturedPage = context.pages.find(item => item.id === pageId);
      const livePage = latest.current.pages.find(item => item.id === pageId);
      if (capturedPage?.composed) throw new Error(t('studio.regionIllustrationRequired'));
      if (!capturedPage || !livePage || !samePageChatBasis(project.state, context, latest.project.state, latest.current, pageId)) {
        throw new Error(t('studio.staleChat'));
      }
      if (plan.action === 'illustration' || plan.action === 'refine') {
        const scene = plan.action === 'illustration' ? plan.scene : undefined;
        const userInput = request.illustrationUserInput;
        const staged = queueTools || userInput
          ? pageFeedback?.stageIllustration(scene, pageId, intent.attachments?.slice(), undefined,
            queueTools && request.id, queueTools && chosen, userInput)
          : intent.attachments?.length ? pageFeedback?.stageIllustration(scene, pageId, [...intent.attachments])
            : pageFeedback?.stageIllustration(scene, pageId);
        if (!staged) throw new Error(t('studio.noJobsAdded'));
        return finish({ status: 'replied', enqueued: 1, illustrationPageId: pageId });
      }
      if (livePage.scene === plan.scene) return finish({ status: 'replied', reply: result.reply || undefined });
      live.apply([{ type: 'edit', pageId, scene: plan.scene }], latest.current.lastModified);
      const applied = live.getProjectSnapshot();
      if (applied?.workspace_id !== context.workspaceId || getStoryboard(applied.state).scenes[pageId] !== plan.scene) {
        throw new Error(t('studio.staleChat'));
      }
      return finish({ status: 'applied', reply: result.reply || undefined });
    }

    if (extraction) {
      if (actions.length || (intent.target && (intent.target.kind !== 'page' || intent.target.id !== extraction.pageId))
          || (target && (target.kind !== 'page' || target.id !== extraction.pageId))) {
        throw new Error('STUDIO_INVALID_CHARACTER_EXTRACTION');
      }
      request.extraction = new AbortController();
      setPhase('extracting');
      const extractionPage = context.pages.find(page => page.id === extraction.pageId);
      const sourceImage = extractionPage && project.state.visible_images[extractionPage.index];
      const characterExtraction = await applyStudioCharacterExtraction(getProps, extraction,
        { context, sourceImage, hasPreview: extraction.cropSource === 'preview' },
        request.extraction.signal);
      if (!stillActive()) return;
      return finish({
        reply: result.reply, characterExtraction,
        status: characterExtraction.added || characterExtraction.updated ? 'applied' : 'replied',
      }, 'characters');
    }

    for (const characterEdit of actions.filter(action => action.type === 'editCharacter')) {
      const { characterId, description } = characterEdit;
      const findCard = (state: typeof project.state) => getStoryboard(state).characters.find(card => card.id === characterId);
      const capturedCard = findCard(project.state);
      if (!capturedCard || !sameProjectValue(capturedCard, findCard(latest.project.state))) throw new Error(t('studio.staleChat'));
      if (actions.length === 1 && capturedCard.description === description) return finish({ status: 'replied', reply: result.reply || undefined });
    }

    const pagination = actions.find(action => action.type === 'paginate');
    if (pagination) {
      if (actions.some(action => action !== pagination && (action.type === 'paginate' || 'pageId' in action))) {
        throw new Error(t('studio.invalidReply'));
      }
      if (!canPaginateStudio(latest.project.state, context)) throw new Error(t('studio.paginationBlocked'));
      assignProposal({
        context, action: pagination, accompanying: actions.filter(action => action !== pagination),
        source: intent.source, turnId: request.id, imageSelection: chosen,
      });
      return finish({ reply: result.reply, status: 'review' }, 'proposal');
    }

    let preparedActions = actions;
    if (actions.some(action => action.type === 'edit' && action.readability === 'wash' && action.backdropTint === undefined)) {
      if (!splitStudioChatActions(actions, intent.attachments)) throw new Error(t('studio.singlePageIllustration'));
      if (!scope && !sameProjectContent(project.state, latest.project.state)) throw new Error(t('studio.staleChat'));
      const controller = new AbortController();
      request.formatting = controller;
      try {
        const prepared = prepareStudioStyleActions(latest.project.state, context.language, actions, live.assets.image, {
          allowRepagination: true, systemFonts: live.systemFonts, signal: controller.signal,
          deadlineMs: request.expiresAt === undefined ? undefined : Math.max(0, request.expiresAt - Date.now()),
        });
        if (prepared instanceof Promise) {
          setPhase('applying-formatting');
          preparedActions = await prepared;
          if (!stillActive()) return;
          const fresh = requireCurrentChatContext(getProps(), context, t('studio.staleChat'), !request.external, request.pageBasis);
          if (!scope && !sameProjectContent(latest.project.state, fresh.project.state)) throw new Error(t('studio.staleChat'));
        } else preparedActions = prepared;
      } finally {
        request.formatting = undefined;
      }
    }
    if (!stillActive()) return;
    const outcome = preparedActions.length ? apply(preparedActions, context, chosen, undefined, stillActive, intent.attachments, request, intent)
      : { edited: false, enqueued: 0 };
    if (!stillActive()) return;
    if (illustration && !outcome.enqueued) throw new Error(t('studio.noJobsAdded'));
    return finish({
      status: outcome.edited ? 'applied' : 'replied',
      enqueued: outcome.enqueued,
      illustrationPageId: outcome.enqueued ? illustration?.pageId : undefined,
    });
  }, [apply, assignProposal, getProps, queueTools, stageCharacterDesign, stageStyleDesign, t, updateTurn]);

  const send = useCallback(async (input: StudioIntent, retryOf?: StudioTurn, onStarted?: () => void,
    continuation?: PendingClarification): Promise<StudioSendOutcome | undefined> => {
    if (!enabled || input.message.includes('\0') || active.current || archive && !archive.canChat) return;
    if (retryOf?.archiveInterrupted || retryOf?.restored && (retryOf.retryRestricted || retryOf.unavailableAttachments?.length)) return;
    if (continuation && pendingClarification.current !== continuation) return;
    const start = getProps();
    const chosen = { ...(retryOf?.selection ?? selection) };
    const imageSelection = { ...(retryOf?.imageSelection?.model ? retryOf.imageSelection : start.models.codexSelection) };
    if (!start.enabled || !start.models.canUse(chosen)) {
      if (retryOf) updateTurn(retryOf.id, { error: t('studio.retryModelUnavailable', { model: retryOf.modelLabel ?? chosen.model }) });
      return;
    }
    const rejectStaleContinuation = () => {
      if (retryOf) updateTurn(retryOf.id, { error: t('studio.staleChat') });
      return undefined;
    };
    const project = start.getProjectSnapshot();
    let current: StudioContext;
    try {
      current = start.context();
    } catch {
      return rejectStaleContinuation();
    }
    if (project?.workspace_id !== current.workspaceId || project.state.last_modified !== current.lastModified) return rejectStaleContinuation();
    if (pageScope) {
      if (input.target && studioTargetPageId(input.target) !== pageScope || input.proposal
        || input.pageFeedback?.pageId && input.pageFeedback.pageId !== pageScope
        || !current.pages.some(page => page.id === pageScope && page.editable)) {
        if (retryOf) updateTurn(retryOf.id, { error: t('studio.pageConversationOnly') });
        return;
      }
      input = { ...input, target: input.target ?? { kind: 'page', id: pageScope } };
    }
    const attachments = input.attachments ?? retryOf?.intent.attachments;
    if (attachments !== undefined && !isStudioAttachments(attachments)) return;
    if (!input.message.trim() && !input.source?.trim() && !input.target && !attachments?.length) return;

    if (retryOf?.workspaceId && retryOf.workspaceId !== current.workspaceId) {
      updateTurn(retryOf.id, { error: t('studio.targetUnavailable') });
      return;
    }
    if (retryOf && retryOf.language !== current.language) {
      updateTurn(retryOf.id, { error: t('studio.retryLanguage', { language: retryOf.language }) });
      return;
    }
    const targetKind = input.target?.kind;
    if (input.target && !isStudioTarget(input.target, current)) {
      if (retryOf) updateTurn(retryOf.id, { error: t(targetKind === 'page' ? 'studio.retryPageMissing' : 'studio.targetUnavailable') });
      return;
    }
    const retryPageId = retryOf?.requestPageId !== undefined ? retryOf.requestPageId : retryOf?.pageId;
    let selectedPageId = pageScope ?? (continuation ? continuation.context.selectedPageId : retryOf ? retryPageId ?? null : current.selectedPageId);
    if (retryOf && selectedPageId && !current.pages.some(page => page.id === selectedPageId)) {
      // The page originally selected while composing can be unrelated to an explicit target.
      // Never silently fall back to the editor's newly selected page.
      if (studioTargetPageId(input.target)) selectedPageId = studioTargetPageId(input.target)!;
      else if (input.target) selectedPageId = null;
      else if (input.pageFeedback?.pageId && current.pages.some(page => page.id === input.pageFeedback?.pageId)) {
        selectedPageId = input.pageFeedback.pageId;
      }
      else {
        updateTurn(retryOf.id, { error: t('studio.retryPageMissing') });
        return;
      }
    }
    if (continuation && (thread.current?.workspaceId !== current.workspaceId || thread.current.id !== continuation.threadId
        || continuation.context.language !== current.language
        || (sameStudioRevision(continuation.context, current) && !sameProjectContent(continuation.project.state, project.state)))) {
      return rejectStaleContinuation();
    }

    const capturedRegionId = continuation ? continuation.context.selectedRegionId
      : retryOf ? retryOf.requestRegionId : current.selectedPageId === selectedPageId ? current.selectedRegionId : undefined;
    const selectedRegionId = capturedRegionId && selectedPageId && getStudioRegion(current, selectedPageId, capturedRegionId)
      ? capturedRegionId : null;
    if (retryOf && capturedRegionId && !selectedRegionId && !input.target) {
      updateTurn(retryOf.id, { error: t('studio.targetUnavailable') });
      return;
    }
    const context = { ...current, selectedPageId, selectedRegionId };
    const page = context.pages.find(page => page.id === context.selectedPageId);
    const mustRefreshFeedback = Boolean(retryOf && (!continuation || !sameStudioRevision(continuation.context, current)
      || ((input.pageFeedback?.candidateImage || input.pageFeedback?.candidateId) && !input.pageFeedback.isCandidateCurrent?.())));
    let pageFeedback = input.pageFeedback && { ...input.pageFeedback,
      pageId: input.pageFeedback.pageId ?? (input.target?.kind === 'region' ? input.target.pageId : page?.id),
      regionId: input.pageFeedback.regionId ?? (input.target?.kind === 'region' ? input.target.id : undefined) };
    if (pageFeedback && mustRefreshFeedback && queueTools) {
      const captured = pageFeedback;
      const pageId = studioTargetPageId(input.target) ? studioTargetPageId(input.target)
        : input.target ? undefined : captured.pageId ?? page?.id;
      const regionId = input.target?.kind === 'region' ? input.target.id : captured.regionId;
      const currentPage = context.pages.find(item => item.id === pageId);
      const currentRegion = pageId && getStudioImageRegion(context, pageId, regionId);
      const findBase = () => queueTools.getPendingJobs().find(item => item.status === 'review'
        && item.workspaceId === context.workspaceId && item.language === context.language
        && item.page.id === pageId && item.region?.id === regionId && item.candidate === captured.candidateImage
        && isStudioGeneratedImageFilename(item.candidate) && (!captured.candidateId || item.id === captured.candidateId));
      const base = captured.pageId === pageId && captured.regionId === regionId && captured.candidateImage ? findBase() : undefined;
      const draftScene = captured.draftScene && ((currentRegion || undefined)?.scene ?? currentPage?.scene) === captured.draftScene.base
        ? captured.draftScene : undefined;
      pageFeedback = {
        mode: captured.mode,
        pageId,
        regionId,
        draftScene,
        maxAttempts: captured.maxAttempts,
        illustrationScene: draftScene?.text ?? base?.proposedScene ?? base?.region?.scene ?? base?.page.scene
          ?? (currentRegion || undefined)?.scene ?? currentPage?.scene,
        ...(base && { candidateId: base.id, candidateImage: base.candidate, isCandidateCurrent: () => findBase()?.id === base.id }),
        stageIllustration: (scene, id, refs, instructionOverride, originRequestId, chosenImage, userInput) => queueTools.refine(
          id, instructionOverride ?? input.message, base?.page.id === id ? base : undefined, scene, refs ?? attachments,
          { originRequestId, selection: chosenImage ?? imageSelection, ...(regionId !== undefined && { regionId }),
            explicitUserInstructions: userInput?.explicitUserInstructions, explicitUserClarification: userInput?.explicitUserClarification,
            ...(draftScene && { capturedDraft: draftScene }),
            ...(captured.maxAttempts !== undefined && { autoRefine: { maxAttempts: captured.maxAttempts } }) },
        ),
      };
    }
    if (pageFeedback?.pageId && !isStudioTarget({ kind: 'page', id: pageFeedback.pageId }, context)) {
      if (retryOf) updateTurn(retryOf.id, { error: t('studio.targetUnavailable') });
      return;
    }
    if (pageFeedback?.regionId && (!pageFeedback.pageId || !getStudioRegion(context, pageFeedback.pageId, pageFeedback.regionId))) {
      if (retryOf) updateTurn(retryOf.id, { error: t('studio.targetUnavailable') });
      return;
    }
    if (pageFeedback?.draftScene && (!pageFeedback.pageId || !isStudioSceneText(pageFeedback.draftScene.text)
        || !pageFeedback.draftScene.text.trim() || (pageFeedback.regionId !== undefined
          ? getStudioImageRegion(context, pageFeedback.pageId, pageFeedback.regionId)?.scene
          : context.pages.find(item => item.id === pageFeedback.pageId)?.scene) !== pageFeedback.draftScene.base)) {
      if (retryOf) updateTurn(retryOf.id, { error: t('studio.sceneChanged') });
      return;
    }
    const currentCandidate = () => (!pageFeedback?.candidateImage && !pageFeedback?.candidateId) || Boolean(pageFeedback.pageId
      && isStudioGeneratedImageFilename(pageFeedback.candidateImage) && pageFeedback.isCandidateCurrent?.());
    if (!currentCandidate()) {
      if (retryOf) updateTurn(retryOf.id, { error: t('studio.feedbackCandidateUnavailable') });
      return;
    }
    const userInput = retryOf?.restored ? undefined : input.illustrationUserInput;
    const explicitUserInstructions = boundedExplicitUserInstructions(userInput?.explicitUserInstructions);
    const explicitUserClarification = boundedExplicitUserInstructions(userInput?.explicitUserClarification);
    const illustrationUserInput = explicitUserInstructions || explicitUserClarification ? {
      ...(explicitUserInstructions !== undefined && { explicitUserInstructions }),
      ...(explicitUserClarification !== undefined && { explicitUserClarification }),
    } : undefined;
    const intent = { ...input, pageFeedback, illustrationUserInput, ...(attachments && { attachments: [...attachments] }),
      ...(input.proposal && { proposal: structuredClone(input.proposal) }) };
    const threadId = archive?.getSnapshot().summary?.id ?? (thread.current?.workspaceId === context.workspaceId ? thread.current.id : undefined);
    if (archive && (!threadId || thread.current?.id !== threadId || context.workspaceId !== archive.workspaceId)) return;
    const followups: NonNullable<ActiveStudioRequest['followups']> = { intent, included: [], queued: [] };
    const request: ActiveStudioRequest = { id: crypto.randomUUID(), sent: false, illustrationUserInput, followups,
      ...(pageScope && { pageBasis: { pageId: pageScope, project } }) };
    const preflightPage = pageScope ?? (!intent.proposal && !continuation
      ? (intent.target ? studioTargetPageId(intent.target) : selectedPageId) : undefined);
    const preflightBasis = preflightPage ? { pageId: preflightPage, project,
      regionIds: intent.target?.kind === 'region' && getStudioImageRegion(context, preflightPage, intent.target.id) ? [intent.target.id] : undefined } : undefined;
    let nativeThreadId = threadId;
    let sentContext = context;
    let sentProject = project;
    let completed = false;
    active.current = request;
    pendingClarification.current = null;
    if (continuation) updateTurn(continuation.turn.id, { clarificationAnswered: true, error: undefined });
    setProposalError('');
    const startedTurn: StudioTurn = {
      id: request.id, startedAt: performance.now(), intent, target: intent.target, selection: chosen, imageSelection,
      modelLabel: retryOf?.modelLabel ?? studioModelName(start.models.catalog, chosen, true),
      workspaceId: context.workspaceId, requestRevision: context.lastModified,
      requestPageId: context.selectedPageId, requestRegionId: context.selectedRegionId, pageId: context.selectedPageId,
      page: page && { role: page.role, number: page.number, isBackCover: page.isBackCover }, language: context.language, status: 'pending',
    };
    replaceTurns([...liveTurns.current, startedTurn]);
    persistLatest.current();
    setPhase('responding');
    setFollowupStatus(null);

    try {
      onStarted?.();
      if (archive && !(await archive.flush())) throw new Error(archive.getSnapshot().saveError ?? CONVERSATION_STORAGE_ERROR);
      if (active.current !== request) return;
      const invokeTurn = () => invoke<unknown>('storyboard_chat', {
        workspaceId: context.workspaceId,
        requestId: request.id,
        threadId,
        ...(pageScope && { pageScope }),
        model: chosen.model,
        effort: chosen.effort,
        ...(chosen.provider === 'agy' && { provider: 'agy' }),
        message: withFollowups(intent, followups.included).message,
        context: { ...sentContext, pendingCandidates: getPendingCandidates(), ...(intent.proposal && { draftStoryboard: intent.proposal }) },
        executionReceipt: executionReceipt(threadId),
        source: intent.source,
        target: intent.target,
        ...(intent.attachments?.length && { attachments: [...intent.attachments] }),
        pageFeedback: pageFeedback && {
          mode: pageFeedback.mode,
          ...(pageFeedback.pageId && { pageId: pageFeedback.pageId }),
          ...(pageFeedback.regionId && { regionId: pageFeedback.regionId }),
          ...(pageFeedback.pageId && pageFeedback.illustrationScene !== undefined && { illustrationScene: pageFeedback.illustrationScene }),
          ...(pageFeedback.candidateImage && { candidateImage: pageFeedback.candidateImage }),
          ...(pageFeedback.candidateId && { candidateId: pageFeedback.candidateId }),
        },
      });
      let rawResult: unknown;
      let rejectedRevision: string | undefined;
      // Only retry a rejected snapshot before the native turn starts. Late model
      // results still go through the normal page or region conflict checks.
      for (;;) {
        if (preflightBasis) {
          const fresh = requireCurrentChatContext(getProps(), context, t('studio.staleChat'), true, preflightBasis);
          sentContext = { ...fresh.current, selectedPageId, selectedRegionId };
          sentProject = fresh.project;
        }
        try {
          await getProps().prepareGeneration(sentContext.workspaceId, sentContext.lastModified);
          if (active.current !== request) return;
          requireCurrentChatContext(getProps(), sentContext, 'STALE_PROJECT_STATE');
          if (!currentCandidate()) throw new Error(t('studio.feedbackCandidateUnavailable'));
          if (sentContext.lastModified !== context.lastModified) updateTurn(request.id, { requestRevision: sentContext.lastModified });
          followups.included.push(...followups.queued.splice(0));
          request.dispatched = true;
          request.sent = true;
          releasedThread.current = null;
          rawResult = await invokeTurn();
          break;
        } catch (error) {
          const code = error instanceof Error ? error.message : error;
          const rejectedSnapshot = code === 'STUDIO_CHAT_SNAPSHOT_MOVED';
          if (rejectedSnapshot) {
            request.dispatched = false;
            request.sent = false;
          }
          if (active.current !== request) return;
          const retryable = rejectedSnapshot || (!request.dispatched && code === 'STALE_PROJECT_STATE');
          if (!preflightBasis || !retryable) throw error;
          if (rejectedRevision === sentContext.lastModified) {
            const currentRevision = getProps().getProjectSnapshot()?.state.last_modified;
            if (!currentRevision || currentRevision === rejectedRevision) throw error;
          }
          rejectedRevision = sentContext.lastModified;
        }
      }
      if (active.current !== request) return;
      request.sent = false;
      await followups.submitting?.catch(() => false);
      if (active.current !== request) return;
      const finalIntent = withFollowups(intent, followups.included);
      request.illustrationUserInput = finalIntent.illustrationUserInput;
      if (isProjectRecord(rawResult) && typeof rawResult.threadId === 'string' && rawResult.threadId.trim()
          && getProps().getProjectSnapshot()?.workspace_id === context.workspaceId) {
        if (archive && rawResult.threadId !== threadId) throw new Error('STORYBOARD_CONVERSATION_INVALID');
        nativeThreadId = rawResult.threadId;
        thread.current = { workspaceId: context.workspaceId, id: nativeThreadId };
      }
      const result = readStudioChatResult(rawResult, sentContext, intent.target, intent.attachments);
      const usage = result ? result.usage : isProjectRecord(rawResult) ? readStudioUsage(rawResult.usage) : undefined;
      if (usage) updateTurn(request.id, { usage });
      if (!result) throw new Error(t('studio.invalidReply'));
      const live = getProps();
      if (live.getProjectSnapshot()?.workspace_id !== context.workspaceId) throw new Error('PROJECT_WORKSPACE_CHANGED');
      if (archive && result.threadId !== threadId) throw new Error('STORYBOARD_CONVERSATION_INVALID');
      thread.current = { workspaceId: context.workspaceId, id: result.threadId };

      const executed = await executeResult(result, sentContext, sentProject, finalIntent, imageSelection, request, currentCandidate);
      if (!executed || active.current !== request) return;
      if (executed.status === 'clarify') {
        pendingClarification.current = { turn: { ...startedTurn, intent: finalIntent, requestRevision: sentContext.lastModified, ...executed.updates, usage },
          threadId: result.threadId, context: sentContext, project: sentProject };
      }
      recordExecution(request, result.threadId, sentContext, executed);
      completed = true;
      persistLatest.current();
      return { destination: executed.destination, revealTarget: executed.revealTarget };
    } catch (error) {
      const code = String(error instanceof Error ? error.message : error).split('|', 1)[0];
      if (active.current === request) {
        if (!archive && code === 'STORYBOARD_THREAD_EXPIRED' && thread.current?.id === threadId) {
          thread.current = null;
          previousExecution.current = null;
        } else if (request.dispatched && nativeThreadId) {
          const snapshot = getProps().getProjectSnapshot();
          if (snapshot?.workspace_id === context.workspaceId) {
            previousExecution.current = { threadId: nativeThreadId, requestId: request.id,
              status: code === 'CODEX_REQUEST_CANCELLED' || code === 'AGY_REQUEST_CANCELLED' ? 'stopped' : 'failed', projectRevision: snapshot.state.last_modified,
              changed: !request.pageBasis && snapshot.state.last_modified !== context.lastModified, queued: 0, error: code.slice(0, 1000) };
          }
        }
        updateTurn(request.id, code === 'CODEX_REQUEST_CANCELLED' || code === 'AGY_REQUEST_CANCELLED'
          ? { status: 'stopped' } : { status: 'failed', error: localizeAppError(error) });
      }
    } finally {
      if (active.current === request) {
        request.finished = true;
        await followups.submitting?.catch(() => false);
        persistLatest.current();
        if (archive) await archive.flush();
      }
      if (active.current === request) {
        active.current = null;
        setPhase(null);
        setSubmittingFollowup(false);
        setFollowupStatus(null);
        if (completed && followups.queued.length) {
          const message = followups.queued.join('\n\n');
          const nextIntent: StudioIntent = { message, target: intent.target, restyleDraft: intent.restyleDraft,
            illustrationUserInput: { explicitUserInstructions: message } };
          // A request that arrives after the model result belongs to the same
          // conversation, starting from the editor state after its current work.
          queueMicrotask(() => {
            if (thread.current?.id !== nativeThreadId || thread.current?.workspaceId !== context.workspaceId) return;
            void send(nextIntent, startedTurn, () => updateTurn(request.id, { intent: withFollowups(intent, followups.included) }));
          });
        }
      }
    }
  }, [archive, enabled, executeResult, executionReceipt, getPendingCandidates, getProps, pageScope, queueTools, recordExecution, replaceTurns, selection, t, updateTurn]);

  const executeExternal = useCallback(async (input: StudioToolRequest, signal: AbortSignal,
    pageFeedback?: PageFeedbackOptions, restyleDraft?: StudioIntent['restyleDraft']): Promise<StudioToolReceipt> => {
    signal.throwIfAborted();
    if (archive && !archive.canChat) throw new Error(archive.getSnapshot().loadError ?? 'STUDIO_TOOL_BUSY');
    if (active.current) throw new Error('STUDIO_TOOL_BUSY');
    const live = getProps();
    const current = live.context();
    if (current.workspaceId !== input.workspaceId) throw new Error('PROJECT_WORKSPACE_CHANGED');
    if (current.language !== input.language) throw new Error('STUDIO_LANGUAGE_CHANGED');
    if (current.lastModified !== input.expectedLastModified) throw new Error('STALE_PROJECT_STATE');
    if (!Number.isFinite(input.expiresAt) || Date.now() >= input.expiresAt) throw new Error('STUDIO_REQUEST_EXPIRED');
    const { project } = requireCurrentChatContext(live, current, t('studio.staleChat'), false);
    const attachments = input.attachments ?? [];
    if (!isStudioAttachments(attachments) || (input.target && !isStudioTarget(input.target, current))) throw new Error('STUDIO_INVALID_REQUEST');
    if ((input.message !== undefined && (typeof input.message !== 'string' || input.message.length > 8000 || input.message.includes('\0')))
        || (input.source !== undefined && (typeof input.source !== 'string' || input.source.length > MAX_STUDIO_SOURCE_LENGTH || input.source.includes('\0')))) {
      throw new Error('STUDIO_INVALID_REQUEST');
    }
    const currentCandidate = () => (!pageFeedback?.candidateImage && !pageFeedback?.candidateId) || Boolean(pageFeedback.pageId
      && isStudioGeneratedImageFilename(pageFeedback.candidateImage) && pageFeedback.isCandidateCurrent?.());
    if (!currentCandidate()) throw new Error(t('studio.feedbackCandidateUnavailable'));
    const imageSelection = { ...live.models.codexSelection };
    const result = readStudioChatResult(input.plan, current, input.target, attachments);
    if (!result) throw new Error(t('studio.invalidReply'));
    // The external plan and its message come from the tool caller.
    const intent: StudioIntent = { message: input.message ?? '', userLabel: input.message || t('studio.externalToolRequest'),
      source: input.source, target: input.target, attachments: [...attachments], pageFeedback, restyleDraft };
    const page = current.pages.find(page => page.id === current.selectedPageId);
    const request: ActiveStudioRequest = { id: input.requestId, sent: false, external: true, signal, expiresAt: input.expiresAt };
    active.current = request;
    pendingClarification.current = null;
    setProposalError('');
    replaceTurns([...liveTurns.current, { id: request.id, startedAt: performance.now(), intent, external: true, target: intent.target, imageSelection,
      workspaceId: current.workspaceId, requestRevision: current.lastModified,
      requestPageId: current.selectedPageId, requestRegionId: current.selectedRegionId, pageId: current.selectedPageId, page: page && { role: page.role, number: page.number, isBackCover: page.isBackCover },
      language: current.language, status: 'pending' }]);
    persistLatest.current();
    setPhase('responding');
    const cancel = () => { if (active.current === request) stop(); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (archive && !(await archive.flush())) throw new Error(archive.getSnapshot().saveError ?? CONVERSATION_STORAGE_ERROR);
      signal.throwIfAborted();
      const executed = await executeResult(result, current, project, intent, imageSelection, request, currentCandidate);
      if (!executed || active.current !== request) {
        signal.throwIfAborted();
        if (Date.now() >= input.expiresAt) throw new Error('STUDIO_REQUEST_EXPIRED');
        throw new Error('CODEX_REQUEST_CANCELLED');
      }
      const liveContext = getProps().context();
      if (liveContext.workspaceId !== current.workspaceId || liveContext.language !== current.language) throw new Error(t('studio.staleChat'));
      return { workspaceId: current.workspaceId, lastModified: liveContext.lastModified, language: current.language,
        selectedPageId: liveContext.selectedPageId, status: executed.status,
        changed: liveContext.lastModified !== current.lastModified, queued: executed.updates.enqueued ?? 0,
        reply: executed.updates.reply, target: executed.updates.target, revealTarget: executed.revealTarget,
        clarification: executed.updates.clarification, targetChoices: executed.updates.targetChoices,
        characterExtraction: executed.updates.characterExtraction, review: executed.review };
    } catch (error) {
      if (active.current === request) updateTurn(request.id, { status: 'failed', error: localizeAppError(error) });
      throw error;
    } finally {
      signal.removeEventListener('abort', cancel);
      if (active.current === request) {
        request.finished = true;
        persistLatest.current();
        if (archive) await archive.flush();
      }
      if (active.current === request) {
        active.current = null;
        setPhase(null);
      }
    }
  }, [archive, executeResult, getProps, replaceTurns, stop, t, updateTurn]);

  const answerClarification = useCallback(async (turn: StudioTurn, choice: StudioClarificationChoice,
    fallbackPageFeedback?: (message: string, attachments?: string[]) => PageFeedbackOptions,
    onStarted?: () => void): Promise<StudioSendOutcome | undefined> => {
    const pending = pendingClarification.current;
    if (!pending || pending.turn.id !== turn.id || active.current) return;
    const question = pending.turn;
    const original = question.intent;
    const invalidChoice = () => {
      updateTurn(question.id, { error: t('studio.invalidReply') });
      return undefined;
    };
    let target = original.target;
    let selectedTarget = false;
    let message: string;
    let userLabel: string | undefined;

    if (choice.kind === 'target') {
      const offered = question.targetChoices?.find(item => sameProjectValue(item, choice.target));
      if (!offered || !choice.label.trim()) return invalidChoice();
      target = offered;
      selectedTarget = true;
      message = original.message;
      userLabel = choice.label;
    } else if (choice.kind === 'answer') {
      const offered = question.clarification?.options.find(option => option.kind === choice.option.kind
        && option.label === choice.option.label && option.answer === choice.option.answer
        && sameProjectValue(option.target, choice.option.target));
      if (!offered) return invalidChoice();
      if (offered.kind === 'target') {
        target = offered.target;
        selectedTarget = true;
      }
      message = offered.answer;
      userLabel = offered.label;
    } else {
      message = choice.answer.trim();
      if (!message || message.length > MAX_CLARIFICATION_ANSWER_LENGTH || message.includes('\0')) return invalidChoice();
    }

    const pageId = studioTargetPageId(target) ?? pending.context.selectedPageId ?? undefined;
    const targetRegionId = target?.kind === 'region' ? target.id : undefined;
    const basis = original.pageFeedback;
    const retainedBasis = !selectedTarget || (studioTargetPageId(target) === basis?.pageId && targetRegionId === basis?.regionId) ? basis : undefined;
    let pageFeedback: PageFeedbackOptions | undefined;
    try {
      const stage = retainedBasis ?? fallbackPageFeedback?.(message, original.attachments?.slice()) ?? basis;
      if (stage) {
        const candidateOnOtherTarget = selectedTarget && (basis?.candidateId || basis?.candidateImage || basis?.draftScene)
          && (studioTargetPageId(target) !== basis.pageId || targetRegionId !== basis.regionId);
        pageFeedback = {
          ...(candidateOnOtherTarget ? { mode: basis!.mode, pageId: studioTargetPageId(target), regionId: targetRegionId }
            : basis ?? { mode: 'auto' as const, pageId }),
          stageIllustration: (scene, id, refs, instruction, ...origin) => stage.stageIllustration(scene, id, refs, instruction ?? message, ...origin),
        };
      }
    } catch (error) {
      updateTurn(question.id, { error: localizeAppError(error) });
      return;
    }
    const illustrationUserInput = choice.kind === 'manual'
      ? { ...original.illustrationUserInput, explicitUserClarification: choice.answer }
      : original.illustrationUserInput;
    return send({ ...original, message, userLabel, target, pageFeedback, illustrationUserInput }, question, onStarted, pending);
  }, [send, t, updateTurn]);

  const sendNormal = useCallback((intent: StudioIntent, retryOf?: StudioTurn, onStarted?: () => void) => (
    retryOf?.status === 'clarify' || retryOf?.external ? Promise.resolve(undefined) : send(intent, retryOf, onStarted)
  ), [send]);

  const stopClarification = useCallback((id: string) => {
    if (active.current || pendingClarification.current?.turn.id !== id) return;
    pendingClarification.current = null;
    if (previousExecution.current?.requestId === id) previousExecution.current = { ...previousExecution.current, status: 'stopped' };
    updateTurn(id, { status: 'stopped' });
  }, [updateTurn]);

  const dismissProposal = () => {
    if (proposal?.turnId) {
      recordDecision(proposal.turnId, 'discarded');
      updateTurn(proposal.turnId, { status: 'replied', paginationDecision: 'discarded' });
    }
    assignProposal(null);
    setProposalError('');
  };

  const confirmProposal = async () => {
    const proposal = liveProposal.current;
    if (!proposal) return;
    try {
      const actions = parseStudioActions([proposal.action, ...proposal.accompanying]);
      apply(actions, proposal.context, proposal.imageSelection ?? getProps().models.codexSelection, proposal.source);
      if (proposal.turnId) {
        recordDecision(proposal.turnId, 'adopted');
        updateTurn(proposal.turnId, { status: 'applied', paginationDecision: 'adopted' });
      }
      assignProposal(null);
      setProposalError('');
      return true;
    } catch (error) {
      setProposalError(localizeAppError(error));
      return false;
    }
  };

  return {
    turns, phase, proposal, proposalError, send: sendNormal, appendFollowup, followupStatus, submittingFollowup,
    executeExternal, getPendingCandidates, stop, newConversation, dismissProposal, confirmProposal, characterDesign, styleDesign,
    archive: archiveState, conversationReady: !archive || archive.canChat, openConversation, retryArchive, prepareWorkspaceChange,
    latestClarificationId: turns[turns.length - 1]?.status === 'clarify' && !turns[turns.length - 1].external
      && !turns[turns.length - 1].clarificationAnswered && !turns[turns.length - 1].archiveInterrupted
      ? turns[turns.length - 1].id : null,
    answerClarification, stopClarification,
    changeProposal: (action: Pagination) => {
      if (liveProposal.current) assignProposal({ ...liveProposal.current, action });
    },
    proposeManualPages: (action: Pagination, source: string) => {
      assignProposal({ context: getProps().context(), action, source, accompanying: [] });
      setProposalError('');
    },
  };
}
