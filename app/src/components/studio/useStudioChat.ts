import { invoke } from '@tauri-apps/api/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { localizeAppError } from '../../i18n';
import { parseStudioActions, type StudioAction, type StudioContext, type StudioDockProps, type StudioPageContext } from '../../storyboard/contract';
import type { StudioModelSelection } from './studioModels';
import { canPaginateStudio, sameStudioRevision, type IllustrationRequest, type Pagination } from './studioRequests';

export interface StudioIntent {
  message: string;
  source?: string;
  userLabel?: string;
  proposal?: Pagination;
}

export interface StudioTurn {
  id: string;
  startedAt: number;
  intent: StudioIntent;
  pageId: string | null;
  page?: Pick<StudioPageContext, 'role' | 'number'>;
  language: string;
  reply?: string;
  status: 'pending' | 'applied' | 'stopped' | 'failed' | 'review' | 'replied';
  error?: string;
  enqueued?: number;
}

export interface StudioPaginationProposal {
  context: StudioContext;
  action: Pagination;
  accompanying: StudioAction[];
  source?: string;
  turnId?: string;
}

interface ChatResponse {
  threadId: string;
  reply: string;
  actions: unknown;
}

export function useStudioChat(
  getProps: () => StudioDockProps,
  selection: StudioModelSelection,
  connected: boolean,
  enqueue: (requests: IllustrationRequest[], selection: StudioModelSelection) => number,
) {
  const { t } = useTranslation();
  const [turns, setTurns] = useState<StudioTurn[]>([]);
  const [phase, setPhase] = useState<'preview' | 'responding' | null>(null);
  const [proposal, setProposal] = useState<StudioPaginationProposal | null>(null);
  const [proposalError, setProposalError] = useState('');
  const threads = useRef(new Map<string, string>());
  const active = useRef<{ id: string; sent: boolean } | null>(null);

  const updateTurn = useCallback((id: string, updates: Partial<StudioTurn>) => {
    setTurns(current => current.map(turn => turn.id === id ? { ...turn, ...updates } : turn));
  }, []);

  const stopRequest = useCallback(() => {
    const request = active.current;
    active.current = null;
    if (request?.sent) void invoke('storyboard_cancel', { requestId: request.id }).catch(() => {});
    return request;
  }, []);

  const stop = useCallback(() => {
    const request = stopRequest();
    if (!request) return;
    setPhase(null);
    updateTurn(request.id, { status: 'stopped' });
  }, [stopRequest, updateTurn]);

  useEffect(() => () => { stopRequest(); }, [stopRequest]);
  useEffect(() => {
    if (!connected) stop();
  }, [connected, stop]);

  const apply = useCallback((actions: StudioAction[], context: StudioContext, source?: string, stillActive: () => boolean = () => true) => {
    const live = getProps();
    const current = live.context();
    if (!sameStudioRevision(context, current)) throw new Error(t('studio.staleChat'));

    const requests = actions.filter(action => action.type === 'illustrate');
    const edits: StudioAction[] = actions.filter(action => action.type !== 'illustrate');
    if (edits.some(action => action.type === 'paginate')) {
      if (!canPaginateStudio(live.project, current)) throw new Error(t('studio.paginationBlocked'));
      if (source) edits.push({ type: 'materials', source });
    }
    if (edits.length) live.apply(edits, context.lastModified);
    if (requests.length) {
      // The host commits to its active project synchronously. Re-read that snapshot for the
      // illustration even when the window is hidden and will not paint another frame.
      if (!stillActive()) return { edited: edits.length > 0, enqueued: 0 };
      const latest = getProps().context();
      if (latest.workspaceId !== context.workspaceId || latest.language !== context.language) {
        throw new Error(t('studio.staleChat'));
      }
      return { edited: edits.length > 0, enqueued: enqueue(requests, selection) };
    }
    return { edited: edits.length > 0, enqueued: 0 };
  }, [enqueue, getProps, selection, t]);

  const send = useCallback(async (intent: StudioIntent, retryOf?: StudioTurn) => {
    if (!selection.model || !connected || !intent.message.trim() || active.current) return;
    const current = getProps().context();
    if (retryOf && retryOf.language !== current.language) {
      updateTurn(retryOf.id, { error: t('studio.retryLanguage', { language: retryOf.language }) });
      return;
    }
    if (retryOf?.pageId && !current.pages.some(page => page.id === retryOf.pageId)) {
      updateTurn(retryOf.id, { error: t('studio.retryPageMissing') });
      return;
    }
    const context = retryOf ? { ...current, selectedPageId: retryOf.pageId } : current;
    const request = { id: crypto.randomUUID(), sent: false };
    active.current = request;
    setProposalError('');
    const page = context.pages.find(page => page.id === context.selectedPageId);
    const startedAt = performance.now();
    setTurns(turns => [...turns, {
      id: request.id, startedAt, intent, pageId: context.selectedPageId,
      page: page && { role: page.role, number: page.number }, language: context.language, status: 'pending',
    }]);
    setPhase(context.selectedPageId && !intent.source ? 'preview' : 'responding');

    let reply: string | undefined;
    try {
      let preview: string | undefined;
      if (context.selectedPageId && !intent.source) {
        // A failed visual capture still leaves the editor's structured page context.
        preview = await getProps().preview(context.selectedPageId).catch(() => undefined);
      }
      if (active.current !== request) return;
      if (!sameStudioRevision(context, getProps().context())) throw new Error(t('studio.staleChat'));
      setPhase('responding');
      request.sent = true;
      const result = await invoke<ChatResponse>('storyboard_chat', {
        workspaceId: context.workspaceId,
        requestId: request.id,
        threadId: threads.current.get(context.language),
        model: selection.model,
        effort: selection.effort,
        message: intent.message,
        context: intent.proposal ? { ...context, draftStoryboard: intent.proposal } : context,
        preview,
        source: intent.source,
      });
      if (active.current !== request) return;
      if (typeof result?.threadId !== 'string' || typeof result.reply !== 'string') {
        throw new Error(t('studio.invalidReply'));
      }
      reply = result.reply;
      if (!sameStudioRevision(context, getProps().context())) throw new Error(t('studio.staleChat'));
      let actions: StudioAction[] = [];
      try {
        if (!Array.isArray(result.actions) || result.actions.length > 0) actions = parseStudioActions(result.actions);
      } catch {
        throw new Error(t('studio.invalidReply'));
      }
      const pages = new Set(context.pages.filter(page => !page.printOnly).map(page => page.id));
      if (actions.some(action => 'pageId' in action && !pages.has(action.pageId))) {
        throw new Error(t('studio.invalidReply'));
      }
      const pagination = actions.find(action => action.type === 'paginate');
      let outcome = { edited: false, enqueued: 0 };
      if (pagination) {
        if (actions.some(action => action !== pagination && (action.type === 'paginate' || 'pageId' in action))) {
          throw new Error(t('studio.invalidReply'));
        }
        if (!canPaginateStudio(getProps().project, context)) throw new Error(t('studio.paginationBlocked'));
        setProposal({
          context,
          action: pagination,
          accompanying: actions.filter(action => action !== pagination),
          source: intent.source ?? (intent.proposal ? proposal?.source : undefined),
          turnId: request.id,
        });
      } else if (actions.length) {
        outcome = apply(actions, context, undefined, () => active.current === request);
      }
      if (active.current !== request) return;
      threads.current.set(context.language, result.threadId);
      updateTurn(request.id, {
        reply,
        status: pagination ? 'review' : outcome.edited ? 'applied'
          : actions.some(action => action.type === 'illustrate') && !outcome.enqueued ? 'failed' : 'replied',
        enqueued: outcome.enqueued,
        error: !pagination && actions.some(action => action.type === 'illustrate') && !outcome.enqueued
          ? t('studio.noJobsAdded') : undefined,
      });
      return Boolean(pagination);
    } catch (error) {
      const code = String(error instanceof Error ? error.message : error).split('|', 1)[0];
      if (code === 'STORYBOARD_THREAD_EXPIRED') threads.current.delete(context.language);
      if (active.current === request) {
        updateTurn(request.id, code === 'CODEX_REQUEST_CANCELLED'
          ? { status: 'stopped', reply } : { status: 'failed', reply, error: localizeAppError(error) });
      }
    } finally {
      if (active.current === request) {
        active.current = null;
        setPhase(null);
      }
    }
  }, [apply, connected, getProps, proposal, selection, t, updateTurn]);

  const dismissProposal = () => {
    if (proposal?.turnId) updateTurn(proposal.turnId, { status: 'replied' });
    setProposal(null);
    setProposalError('');
  };

  const confirmProposal = async () => {
    if (!proposal) return;
    try {
      const actions = parseStudioActions([proposal.action, ...proposal.accompanying]);
      apply(actions, proposal.context, proposal.source);
      if (proposal.turnId) updateTurn(proposal.turnId, { status: 'applied' });
      setProposal(null);
      setProposalError('');
      return true;
    } catch (error) {
      setProposalError(localizeAppError(error));
      return false;
    }
  };

  return {
    turns, phase, proposal, proposalError, send, stop, dismissProposal, confirmProposal,
    changeProposal: (action: Pagination) => setProposal(current => current && ({ ...current, action })),
    proposeManualPages: (action: Pagination, source: string) => {
      setProposal({ context: getProps().context(), action, source, accompanying: [] });
      setProposalError('');
    },
  };
}
