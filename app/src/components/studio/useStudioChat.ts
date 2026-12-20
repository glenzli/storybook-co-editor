import { invoke } from '@tauri-apps/api/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { localizeAppError } from '../../i18n';
import { isProjectRecord, sameProjectContent, sameProjectValue } from '../../project/history';
import type { ProjectInfo } from '../../project/model';
import { getStoryboard } from '../../project/storyboard';
import {
  isStudioAttachments, isStudioGeneratedImageFilename, isStudioTarget, MAX_STUDIO_SOURCE_LENGTH, parseStudioActions, parseStudioCharacterExtraction,
  type StudioAction, type StudioContext, type StudioDockProps, type StudioPageContext, type StudioTarget,
  type StudioPendingCandidates, type StudioToolReceipt, type StudioToolRequest,
} from '../../storyboard/contract';
import { prepareStudioStyleActions } from '../../storyboard/studioStyleActions';
import { drawStudioCharacterDesign, readStudioCharacterDesign, type StudioCharacterDesignCandidate } from './studioCharacterDesign';
import { applyStudioCharacterExtraction, type CharacterExtractionSummary } from './studioCharacterExtraction';
import type { StudioModelSelection } from './studioModels';
import { canPaginateStudio, MAX_CLARIFICATION_ANSWER_LENGTH, readStudioChatResult,
  sameStudioRevision, splitStudioChatActions, type IllustrationRequest, type PageFeedbackMode, type Pagination,
  type StudioChatResult, type StudioClarification, type StudioClarificationChoice } from './studioRequests';
import type { useIllustrationQueue } from './useIllustrationQueue';
import { useStudioCharacterDesign } from './useStudioCharacterDesign';
import { applyStudioStyleReferences, drawStudioStyleDesign, useStudioStyleDesign } from './useStudioStyleDesign';

export type { StudioClarification, StudioClarificationOption, StudioClarificationChoice } from './studioRequests';

interface PageFeedbackOptions {
  mode: PageFeedbackMode;
  illustrationScene?: string;
  pageId?: string;
  candidateId?: string;
  candidateImage?: string;
  isCandidateCurrent?: () => boolean;
  stageIllustration: (preparedScene: string | undefined, pageId: string, attachments?: string[], instructionOverride?: string,
    originRequestId?: string) => boolean;
}

export interface StudioIntent {
  message: string;
  source?: string;
  userLabel?: string;
  proposal?: Pagination;
  target?: StudioTarget;
  pageFeedback?: PageFeedbackOptions;
  attachments?: string[];
}

export interface StudioTurn {
  id: string;
  startedAt: number;
  intent: StudioIntent;
  external?: boolean;
  requestPageId?: string | null;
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
  characterExtraction?: CharacterExtractionSummary;
  characterDesign?: { name: string; decision?: 'adopted' | 'discarded' };
  styleDesign?: { decision?: 'adopted' | 'discarded' };
}

export type StudioChatPhase = 'responding' | 'extracting' | 'drawing-character' | 'drawing-style' | 'applying-formatting' | null;

export function studioChatProgressKey(phase: StudioChatPhase) {
  if (phase === 'extracting') return 'studio.savingExtractedCharacters';
  if (phase === 'drawing-character') return 'studio.drawingCharacterDesign';
  if (phase === 'drawing-style') return 'studio.drawingStyleDesign';
  if (phase === 'applying-formatting') return 'studio.applyingFormatting';
  return 'studio.thinking';
}

export interface StudioPaginationProposal {
  context: StudioContext;
  action: Pagination;
  accompanying: StudioAction[];
  source?: string;
  turnId?: string;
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

interface EditorExecutionReceipt {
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

type StudioQueueTools = Pick<ReturnType<typeof useIllustrationQueue>, 'prepareRequests' | 'getPendingJobs' | 'getJobOutcome'>;

interface ActiveStudioRequest {
  id: string;
  sent: boolean;
  dispatched?: boolean;
  external?: boolean;
  signal?: AbortSignal;
  expiresAt?: number;
  extraction?: AbortController;
  formatting?: AbortController;
}

interface PendingClarification {
  turn: StudioTurn;
  threadId: string;
  context: StudioContext;
  project: ProjectInfo;
}

function requireCurrentChatContext(live: StudioDockProps, context: StudioContext, stale: string, requireConnection = true) {
  const project = live.getProjectSnapshot();
  if (project?.workspace_id !== context.workspaceId) throw new Error('PROJECT_WORKSPACE_CHANGED');
  const current = live.context();
  if ((requireConnection && (!live.enabled || !live.available)) || !sameStudioRevision(context, current)
      || context.lastModified !== project.state.last_modified) throw new Error(stale);
  return { current, project };
}

export function useStudioChat(
  getProps: () => StudioDockProps,
  selection: StudioModelSelection,
  connected: boolean,
  enqueue: (requests: IllustrationRequest[], selection: StudioModelSelection) => number,
  queueTools?: StudioQueueTools,
) {
  const { t } = useTranslation();
  const [turns, setTurns] = useState<StudioTurn[]>([]);
  const [phase, setPhase] = useState<StudioChatPhase>(null);
  const [proposal, setProposal] = useState<StudioPaginationProposal | null>(null);
  const liveProposal = useRef<StudioPaginationProposal | null>(null);
  const assignProposal = useCallback((value: StudioPaginationProposal | null) => {
    liveProposal.current = value;
    setProposal(value);
  }, []);
  const [proposalError, setProposalError] = useState('');
  const thread = useRef<{ workspaceId: string; id: string } | null>(null);
  const previousExecution = useRef<EditorExecutionReceipt | null>(null);
  const active = useRef<ActiveStudioRequest | null>(null);
  const pendingClarification = useRef<PendingClarification | null>(null);

  const updateTurn = useCallback((id: string, updates: Partial<StudioTurn>) => {
    setTurns(current => current.map(turn => turn.id === id ? { ...turn, ...updates } : turn));
  }, []);

  const recordDecision = useCallback((id: string, decision: 'adopted' | 'discarded') => {
    const previous = previousExecution.current;
    const project = getProps().getProjectSnapshot();
    if (previous?.requestId === id && project && project.workspace_id === thread.current?.workspaceId) {
      previousExecution.current = { ...previous, status: decision === 'adopted' ? 'applied' : 'declined',
        changed: previous.changed || (decision === 'adopted' && project.state.last_modified !== previous.projectRevision),
        projectRevision: project.state.last_modified };
    }
  }, [getProps]);

  const recordCharacterDecision = useCallback(({ id, name }: StudioCharacterDesignCandidate, decision: 'adopted' | 'discarded') => {
    recordDecision(id, decision);
    updateTurn(id, { status: decision === 'adopted' ? 'applied' : 'replied', characterDesign: { name, decision } });
  }, [recordDecision, updateTurn]);
  const { stage: stageCharacterDesign, ...characterDesign } = useStudioCharacterDesign(getProps, recordCharacterDecision);
  const recordStyleDecision = useCallback((id: string, decision: 'adopted' | 'discarded') => {
    recordDecision(id, decision);
    updateTurn(id, { status: decision === 'adopted' ? 'applied' : 'replied', styleDesign: { decision } });
  }, [recordDecision, updateTurn]);
  const { stage: stageStyleDesign, ...styleDesign } = useStudioStyleDesign(getProps, recordStyleDecision);

  const newConversation = () => {
    if (active.current || liveProposal.current || characterDesign.hasCandidates() || styleDesign.hasCandidates()) return false;
    const previous = thread.current;
    thread.current = null;
    previousExecution.current = null;
    if (previous) void invoke('close_storyboard_chat', { workspaceId: previous.workspaceId, threadId: previous.id }).catch(() => {});
    pendingClarification.current = null;
    setTurns([]);
    setProposalError('');
    return true;
  };

  const stopRequest = useCallback(() => {
    const request = active.current;
    active.current = null;
    request?.extraction?.abort();
    request?.formatting?.abort();
    if (request?.sent) void invoke('storyboard_cancel', { requestId: request.id }).catch(() => {});
    return request;
  }, []);

  const stop = useCallback(() => {
    const request = stopRequest();
    if (!request) return;
    setPhase(null);
    updateTurn(request.id, { status: 'stopped' });
    const currentThread = thread.current;
    const snapshot = getProps().getProjectSnapshot();
    if (!request.external && currentThread && snapshot?.workspace_id === currentThread.workspaceId && request.dispatched) {
      previousExecution.current = { threadId: currentThread.id, requestId: request.id, status: 'stopped', projectRevision: snapshot.state.last_modified,
        changed: false, queued: 0 };
    }
  }, [getProps, stopRequest, updateTurn]);

  useEffect(() => () => {
    stopRequest();
    const previous = thread.current;
    if (previous) void invoke('close_storyboard_chat', { workspaceId: previous.workspaceId, threadId: previous.id }).catch(() => {});
  }, [stopRequest]);
  useEffect(() => {
    if (!connected && (!active.current?.external || active.current.sent)) stop();
  }, [connected, stop]);

  const getPendingCandidates = useCallback((): StudioPendingCandidates => {
    const live = getProps();
    const context = live.context();
    const pagination = liveProposal.current;
    return {
      pageIllustrations: (queueTools?.getPendingJobs() ?? []).flatMap(job => {
        if (job.status === 'applied' || job.status === 'kept' || job.status === 'failed') return [];
        return [{ id: job.id, pageId: job.page.id, workspaceId: context.workspaceId, language: context.language,
          projectRevision: context.lastModified, status: job.status, candidateImage: job.candidate,
          scene: job.proposedScene ?? job.plannedScene ?? job.refinement?.preparedScene ?? job.page.scene }];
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

  const executionReceipt = useCallback((threadId: string | undefined) => {
    const previous = previousExecution.current;
    if (!threadId || previous?.threadId !== threadId) return undefined;
    const job = queueTools?.getJobOutcome(previous.requestId);
    if (!job) return previous;
    const status = job.status === 'kept' ? 'declined' : job.status === 'drawing' || job.status === 'applying' ? 'queued' : job.status;
    return { ...previous, status, queued: status === 'queued' ? 1 : 0, changed: previous.changed || status === 'applied',
      projectRevision: job.decisionRevision ?? previous.projectRevision,
      ...(status === 'review' && { review: { kind: 'page' as const, id: job.id } }), ...(job.error && { error: job.error.slice(0, 1000) }) };
  }, [queueTools]);

  const recordExecution = useCallback((request: ActiveStudioRequest, threadId: string, context: StudioContext,
    execution: StudioResultExecution) => {
    const snapshot = getProps().getProjectSnapshot();
    if (snapshot?.workspace_id !== context.workspaceId) return;
    previousExecution.current = { threadId, requestId: request.id, status: execution.status,
      projectRevision: snapshot.state.last_modified, changed: snapshot.state.last_modified !== context.lastModified,
      queued: execution.updates.enqueued ?? 0, target: execution.updates.target, review: execution.review };
  }, [getProps]);

  const apply = useCallback((actions: StudioAction[], context: StudioContext, chosen: StudioModelSelection,
    source?: string, stillActive: () => boolean = () => true, attachments?: string[], request?: ActiveStudioRequest) => {
    const live = getProps();
    const { current, project } = requireCurrentChatContext(live, context, t('studio.staleChat'), request ? !request.external : false);
    if (!stillActive()) throw new Error('CODEX_REQUEST_CANCELLED');

    const planned = splitStudioChatActions(actions, attachments);
    if (!planned) throw new Error(t('studio.singlePageIllustration'));
    const { edits } = planned;
    const requests = planned.requests.map(drawing => ({ ...drawing, ...(request && queueTools && { originRequestId: request.id }) }));
    const stage = requests.length && queueTools ? queueTools.prepareRequests(requests, chosen) : () => enqueue(requests, chosen);
    if (!stage) throw new Error(t('studio.noJobsAdded'));
    if (edits.some(action => action.type === 'paginate')) {
      if (!canPaginateStudio(project.state, current)) throw new Error(t('studio.paginationBlocked'));
      if (source) edits.push({ type: 'materials', source });
    }
    let edited = false;
    if (edits.length) {
      live.apply(edits, context.lastModified);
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
      return { edited, enqueued: stage() };
    }
    return { edited, enqueued: 0 };
  }, [enqueue, getProps, queueTools, t]);

  const executeResult = useCallback(async (result: StudioChatResult, context: StudioContext, project: ProjectInfo,
    intent: StudioIntent, chosen: StudioModelSelection, request: ActiveStudioRequest, currentCandidate: () => boolean): Promise<StudioResultExecution | undefined> => {
    const live = getProps();
    const pageFeedback = intent.pageFeedback;
    const stillActive = () => active.current === request && !request.signal?.aborted
      && (request.expiresAt === undefined || Date.now() < request.expiresAt);
    if (!stillActive()) return;
    const { actions, revealTarget, targetChoices } = result;
    const extraction = parseStudioCharacterExtraction(result.characterExtraction, context);
    const illustration = actions.find(action => action.type === 'illustrate');
    const plannedPageId = result.pageFeedback?.pageId ?? extraction?.pageId ?? illustration?.pageId;
    const target = result.target ?? (plannedPageId ? { kind: 'page' as const, id: plannedPageId } : intent.target);
    const targetPage = target?.kind === 'page' ? context.pages.find(item => item.id === target.id) : undefined;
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

    const latest = requireCurrentChatContext(live, context, t('studio.staleChat'), !request.external);
    const needsGenerator = Boolean(result.characterDesign || result.styleDesign || illustration
      || result.pageFeedback?.plan.action === 'illustration' || result.pageFeedback?.plan.action === 'refine');
    if (needsGenerator && (!live.enabled || !live.available || !chosen.model)) throw new Error('STUDIO_ILLUSTRATION_QUEUE_UNAVAILABLE');
    if (!currentCandidate()) throw new Error(t('studio.feedbackCandidateUnavailable'));
    if (result.clarification || targetChoices?.length) {
      return finish({ status: 'clarify', reply: result.clarification?.question ?? result.pageFeedback?.plan.reply ?? result.reply });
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
      if (!capturedPage || !livePage || !sameProjectValue(capturedPage, livePage)
          || project.state.visible_images[capturedPage.index] !== latest.project.state.visible_images[livePage.index]) {
        throw new Error(t('studio.staleChat'));
      }
      if (plan.action === 'illustration' || plan.action === 'refine') {
        const scene = plan.action === 'illustration' ? plan.scene : undefined;
        const staged = queueTools
          ? pageFeedback?.stageIllustration(scene, pageId, intent.attachments?.slice(), undefined, request.id)
          : intent.attachments?.length ? pageFeedback?.stageIllustration(scene, pageId, [...intent.attachments])
            : pageFeedback?.stageIllustration(scene, pageId);
        if (!staged) throw new Error(t('studio.noJobsAdded'));
        return finish({ status: 'replied', enqueued: 1, illustrationPageId: pageId });
      }
      if (livePage.scene === plan.scene) return finish({ status: 'replied', reply: result.reply || undefined });
      live.apply([{ type: 'edit', pageId, scene: plan.scene }], context.lastModified);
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
        source: intent.source, turnId: request.id,
      });
      return finish({ reply: result.reply, status: 'review' }, 'proposal');
    }

    let preparedActions = actions;
    if (actions.some(action => action.type === 'edit' && action.readability === 'wash' && action.backdropTint === undefined)) {
      if (!splitStudioChatActions(actions)) throw new Error(t('studio.singlePageIllustration'));
      if (!sameProjectContent(project.state, latest.project.state)) throw new Error(t('studio.staleChat'));
      const controller = new AbortController();
      request.formatting = controller;
      try {
        const prepared = prepareStudioStyleActions(latest.project.state, context.language, actions, {
          allowRepagination: true, systemFonts: live.systemFonts, signal: controller.signal,
          deadlineMs: request.expiresAt === undefined ? undefined : Math.max(0, request.expiresAt - Date.now()),
        });
        if (prepared instanceof Promise) {
          setPhase('applying-formatting');
          preparedActions = await prepared;
          if (!stillActive()) return;
          const fresh = requireCurrentChatContext(getProps(), context, t('studio.staleChat'), !request.external);
          if (!sameProjectContent(latest.project.state, fresh.project.state)) throw new Error(t('studio.staleChat'));
        } else preparedActions = prepared;
      } finally {
        request.formatting = undefined;
      }
    }
    if (!stillActive()) return;
    const outcome = preparedActions.length ? apply(preparedActions, context, chosen, undefined, stillActive, intent.attachments, request)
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
    if (!selection.model || !connected || input.message.includes('\0') || active.current) return;
    if (continuation && pendingClarification.current !== continuation) return;
    const start = getProps();
    const rejectStaleContinuation = () => {
      if (continuation) updateTurn(continuation.turn.id, { error: t('studio.staleChat') });
      return undefined;
    };
    if (!start.enabled || !start.available) return rejectStaleContinuation();
    const project = start.getProjectSnapshot();
    let current: StudioContext;
    try {
      current = start.context();
    } catch {
      return rejectStaleContinuation();
    }
    if (project?.workspace_id !== current.workspaceId || project.state.last_modified !== current.lastModified) return rejectStaleContinuation();
    const attachments = input.attachments ?? retryOf?.intent.attachments;
    if (attachments !== undefined && !isStudioAttachments(attachments)) return;
    if (!input.message.trim() && !input.source?.trim() && !input.target && !attachments?.length) return;

    if (retryOf && retryOf.language !== current.language) {
      updateTurn(retryOf.id, { error: t('studio.retryLanguage', { language: retryOf.language }) });
      return;
    }
    if (input.target && !isStudioTarget(input.target, current)) {
      if (retryOf) updateTurn(retryOf.id, { error: t(continuation ? 'studio.targetUnavailable' : 'studio.staleChat') });
      return;
    }
    const retryPageId = retryOf?.requestPageId !== undefined ? retryOf.requestPageId : retryOf?.pageId;
    const selectedPageId = continuation ? continuation.context.selectedPageId : retryOf ? retryPageId ?? null : current.selectedPageId;
    if (retryOf && selectedPageId && !current.pages.some(page => page.id === selectedPageId)) {
      updateTurn(retryOf.id, { error: t('studio.retryPageMissing') });
      return;
    }
    if (continuation && (thread.current?.workspaceId !== current.workspaceId || thread.current.id !== continuation.threadId
        || !sameStudioRevision(continuation.context, current) || !sameProjectContent(continuation.project.state, project.state))) {
      return rejectStaleContinuation();
    }

    const context = { ...current, selectedPageId };
    const page = context.pages.find(page => page.id === context.selectedPageId);
    const pageFeedback = input.pageFeedback && { ...input.pageFeedback, pageId: input.pageFeedback.pageId ?? page?.id };
    if (pageFeedback?.pageId && !isStudioTarget({ kind: 'page', id: pageFeedback.pageId }, context)) {
      if (retryOf) updateTurn(retryOf.id, { error: t('studio.targetUnavailable') });
      return;
    }
    const currentCandidate = () => pageFeedback?.candidateImage === undefined || Boolean(pageFeedback.pageId
      && isStudioGeneratedImageFilename(pageFeedback.candidateImage) && pageFeedback.isCandidateCurrent?.());
    if (!currentCandidate()) {
      if (retryOf) updateTurn(retryOf.id, { error: t('studio.feedbackCandidateUnavailable') });
      return;
    }
    const intent = { ...input, pageFeedback, ...(attachments && { attachments: [...attachments] }),
      ...(input.proposal && { proposal: structuredClone(input.proposal) }) };
    const chosen = { ...selection };
    const threadId = thread.current?.workspaceId === context.workspaceId ? thread.current.id : undefined;
    const request: ActiveStudioRequest = { id: crypto.randomUUID(), sent: false };
    let nativeThreadId = threadId;
    active.current = request;
    pendingClarification.current = null;
    if (continuation) updateTurn(continuation.turn.id, { clarificationAnswered: true, error: undefined });
    setProposalError('');
    const startedTurn: StudioTurn = {
      id: request.id, startedAt: performance.now(), intent, target: intent.target,
      requestPageId: context.selectedPageId, pageId: context.selectedPageId,
      page: page && { role: page.role, number: page.number, isBackCover: page.isBackCover }, language: context.language, status: 'pending',
    };
    setTurns(turns => [...turns, startedTurn]);
    setPhase('responding');

    try {
      onStarted?.();
      // The model may need the artwork of any page in this revision, including a page that
      // was not selected when the conversation started.
      await getProps().prepareGeneration(context.workspaceId, context.lastModified);
      if (active.current !== request) return;
      requireCurrentChatContext(getProps(), context, t('studio.staleChat'));
      if (!currentCandidate()) throw new Error(t('studio.feedbackCandidateUnavailable'));
      request.dispatched = true;
      request.sent = true;
      const rawResult = await invoke<unknown>('storyboard_chat', {
        workspaceId: context.workspaceId,
        requestId: request.id,
        threadId,
        model: chosen.model,
        effort: chosen.effort,
        message: intent.message,
        context: { ...context, pendingCandidates: getPendingCandidates(), ...(intent.proposal && { draftStoryboard: intent.proposal }) },
        executionReceipt: executionReceipt(threadId),
        source: intent.source,
        target: intent.target,
        ...(intent.attachments?.length && { attachments: [...intent.attachments] }),
        pageFeedback: pageFeedback && {
          mode: pageFeedback.mode,
          ...(pageFeedback.pageId && { pageId: pageFeedback.pageId }),
          ...(pageFeedback.pageId && pageFeedback.illustrationScene !== undefined && { illustrationScene: pageFeedback.illustrationScene }),
          ...(pageFeedback.candidateImage && { candidateImage: pageFeedback.candidateImage }),
          ...(pageFeedback.candidateId && { candidateId: pageFeedback.candidateId }),
        },
      });
      if (active.current !== request) return;
      request.sent = false;
      if (isProjectRecord(rawResult) && typeof rawResult.threadId === 'string' && rawResult.threadId.trim()
          && getProps().getProjectSnapshot()?.workspace_id === context.workspaceId) {
        nativeThreadId = rawResult.threadId;
        thread.current = { workspaceId: context.workspaceId, id: nativeThreadId };
      }
      const result = readStudioChatResult(rawResult, context, intent.target, intent.attachments);
      if (!result) throw new Error(t('studio.invalidReply'));
      const live = getProps();
      if (live.getProjectSnapshot()?.workspace_id !== context.workspaceId) throw new Error('PROJECT_WORKSPACE_CHANGED');
      thread.current = { workspaceId: context.workspaceId, id: result.threadId };

      const executed = await executeResult(result, context, project, intent, chosen, request, currentCandidate);
      if (!executed || active.current !== request) return;
      if (executed.status === 'clarify') {
        pendingClarification.current = { turn: { ...startedTurn, ...executed.updates }, threadId: result.threadId, context, project };
      }
      recordExecution(request, result.threadId, context, executed);
      return { destination: executed.destination, revealTarget: executed.revealTarget };
    } catch (error) {
      const code = String(error instanceof Error ? error.message : error).split('|', 1)[0];
      if (active.current === request) {
        if (code === 'STORYBOARD_THREAD_EXPIRED' && thread.current?.id === threadId) {
          thread.current = null;
          previousExecution.current = null;
        } else if (request.dispatched && nativeThreadId) {
          const snapshot = getProps().getProjectSnapshot();
          if (snapshot?.workspace_id === context.workspaceId) {
            previousExecution.current = { threadId: nativeThreadId, requestId: request.id,
              status: code === 'CODEX_REQUEST_CANCELLED' ? 'stopped' : 'failed', projectRevision: snapshot.state.last_modified,
              changed: snapshot.state.last_modified !== context.lastModified, queued: 0, error: code.slice(0, 1000) };
          }
        }
        updateTurn(request.id, code === 'CODEX_REQUEST_CANCELLED'
          ? { status: 'stopped' } : { status: 'failed', error: localizeAppError(error) });
      }
    } finally {
      if (active.current === request) {
        active.current = null;
        setPhase(null);
      }
    }
  }, [connected, executeResult, executionReceipt, getPendingCandidates, getProps, recordExecution, selection, t, updateTurn]);

  const executeExternal = useCallback(async (input: StudioToolRequest, signal: AbortSignal,
    pageFeedback?: PageFeedbackOptions): Promise<StudioToolReceipt> => {
    signal.throwIfAborted();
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
    const currentCandidate = () => pageFeedback?.candidateImage === undefined || Boolean(pageFeedback.pageId
      && isStudioGeneratedImageFilename(pageFeedback.candidateImage) && pageFeedback.isCandidateCurrent?.());
    if (!currentCandidate()) throw new Error(t('studio.feedbackCandidateUnavailable'));
    const result = readStudioChatResult(input.plan, current, input.target, attachments);
    if (!result) throw new Error(t('studio.invalidReply'));
    const intent: StudioIntent = { message: input.message ?? '', userLabel: input.message || t('studio.externalToolRequest'),
      source: input.source, target: input.target, attachments: [...attachments], pageFeedback };
    const page = current.pages.find(page => page.id === current.selectedPageId);
    const request: ActiveStudioRequest = { id: input.requestId, sent: false, external: true, signal, expiresAt: input.expiresAt };
    active.current = request;
    pendingClarification.current = null;
    setProposalError('');
    setTurns(turns => [...turns, { id: request.id, startedAt: performance.now(), intent, external: true, target: intent.target,
      requestPageId: current.selectedPageId, pageId: current.selectedPageId, page: page && { role: page.role, number: page.number, isBackCover: page.isBackCover },
      language: current.language, status: 'pending' }]);
    setPhase('responding');
    const cancel = () => { if (active.current === request) stop(); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      signal.throwIfAborted();
      const executed = await executeResult(result, current, project, intent, { ...selection }, request, currentCandidate);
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
        active.current = null;
        setPhase(null);
      }
    }
  }, [executeResult, getProps, selection, stop, t, updateTurn]);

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

    const pageId = target?.kind === 'page' ? target.id : pending.context.selectedPageId ?? undefined;
    const basis = original.pageFeedback;
    const retainedBasis = !selectedTarget || (target?.kind === 'page' && target.id === basis?.pageId) ? basis : undefined;
    let pageFeedback: PageFeedbackOptions | undefined;
    try {
      const stage = retainedBasis ?? fallbackPageFeedback?.(message, original.attachments?.slice()) ?? basis;
      if (stage) {
        pageFeedback = {
          ...(basis ?? { mode: 'auto' as const, pageId }),
          stageIllustration: (scene, id, refs, instruction, originRequestId) => originRequestId
            ? stage.stageIllustration(scene, id, refs, instruction ?? message, originRequestId)
            : stage.stageIllustration(scene, id, refs, instruction ?? message),
        };
      }
    } catch (error) {
      updateTurn(question.id, { error: localizeAppError(error) });
      return;
    }
    return send({ ...original, message, userLabel, target, pageFeedback }, question, onStarted, pending);
  }, [send, t, updateTurn]);

  const sendNormal = useCallback((intent: StudioIntent, retryOf?: StudioTurn, onStarted?: () => void) => (
    retryOf?.status === 'clarify' || retryOf?.external ? Promise.resolve(undefined) : send(intent, retryOf, onStarted)
  ), [send]);

  const dismissProposal = () => {
    if (proposal?.turnId) {
      updateTurn(proposal.turnId, { status: 'replied' });
      recordDecision(proposal.turnId, 'discarded');
    }
    assignProposal(null);
    setProposalError('');
  };

  const confirmProposal = async () => {
    const proposal = liveProposal.current;
    if (!proposal) return;
    try {
      const actions = parseStudioActions([proposal.action, ...proposal.accompanying]);
      apply(actions, proposal.context, selection, proposal.source);
      if (proposal.turnId) {
        updateTurn(proposal.turnId, { status: 'applied' });
        recordDecision(proposal.turnId, 'adopted');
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
    turns, phase, proposal, proposalError, send: sendNormal, executeExternal, getPendingCandidates, stop, newConversation, dismissProposal, confirmProposal, characterDesign, styleDesign,
    latestClarificationId: turns[turns.length - 1]?.status === 'clarify' && !turns[turns.length - 1].external && !turns[turns.length - 1].clarificationAnswered
      ? turns[turns.length - 1].id : null,
    answerClarification,
    changeProposal: (action: Pagination) => {
      if (liveProposal.current) assignProposal({ ...liveProposal.current, action });
    },
    proposeManualPages: (action: Pagination, source: string) => {
      assignProposal({ context: getProps().context(), action, source, accompanying: [] });
      setProposalError('');
    },
  };
}
