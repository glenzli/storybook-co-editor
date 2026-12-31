import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type FormEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUp, AtSign, BookOpen, Clipboard, FileText, ImageIcon, ImagePlus, LockKeyhole, MessageSquare, Mic, Palette, Plus, Settings, Sparkles, Square, UsersRound, X } from 'lucide-react';
import { isTauri } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { regionLabel } from '../canvas-tools/compositionGeometry';
import { localizeAppError } from '../../i18n';
import { captureArtworkTarget, type ArtworkTarget } from '../../editor/artworkTargets';
import { useCloseMenuArea, useEditorMenu, useEditorMenuFlag } from '../../editor/editorMenus';
import { getProjectLanguage, getProjectLanguageTags } from '../../project/languages';
import { isCompositionShortcutEvent, matchesShortcut, shortcutAria, shortcutTitle } from '../../editor/keyboardShortcuts';
import type { IllustrationBaseline, StoryCharacter } from '../../project/model';
import { getIllustrationBaseline, getStoryboard } from '../../project/storyboard';
import { getStudioImageRegion, getStudioRegion, MAX_STUDIO_ATTACHMENTS, MAX_STUDIO_SOURCE_LENGTH, studioTargetPageId,
  type IllustrationAutoRefine, type StudioAction, type StudioDockProps, type StudioImageRegionContext, type StudioPageActivity, type StudioPageContext, type StudioTarget } from '../../storyboard/contract';
import { buildStudioContext } from '../../storyboard/preview';
import { AutoRefinementControl, PageIllustrations, UnavailableIllustrations } from './IllustrationPanel';
import { DEFAULT_CONTINUOUS_ATTEMPTS } from './illustrationRefinement';
import type { IllustrationNotificationOpen, IllustrationNotificationPreview } from './illustrationNotifications';
import { StudioCharactersPanel } from './StudioCharactersPanel';
import { StudioClarification } from './StudioClarification';
import { StudioComposerMaterials } from './StudioComposerMaterials';
import { busyStudioPages, type BusyStudioPage, type StudioConversationMode } from './studioConversationMode';
import { StudioConversationHistory } from './StudioConversationHistory';
import { StudioElapsedTime } from './StudioElapsedTime';
import { StudioModelPicker } from './StudioModelPicker';
import { StudioPageChat, type StudioChatSession } from './StudioPageChats';
import { StudioStyleTools } from './StudioStyleTools';
import { polishDraftSelection, studioModelName, type StudioModelSelection } from './studioModels';
import { StudioHistory, StudioManuscriptPanel, StudioPaginationPanel, StudioRecentResult,
  StudioStoryboardPanel, StudioStylePanel, type StudioDirectionDraft, type StudioDirectionDraftControl, type StudioResultAction } from './StudioPanels';
import { StudioTargetPicker } from './StudioTargetPicker';
import { buildPaginationIntent, canPaginateStudio, describeStudioPage, MAX_PAGE_REFINEMENT_FEEDBACK_LENGTH, sameStudioRevision,
  studioComposerUserInstructions, updateStudioComposerSource, type StudioClarificationChoice, type StudioComposerSource } from './studioRequests';
import { filterStudioTargets, readStudioTargetMention, studioTargetKey, studioTargetOptions,
  type StudioTargetMention, type StudioTargetOption } from './studioTargetOptions';
import { illustrationJobForResult, renderedIllustrationAttemptCount, useIllustrationQueue, type IllustrationJob } from './useIllustrationQueue';
import { studioChatProgressKey, useStudioChat, type StudioIntent, type StudioTurn } from './useStudioChat';
import { useStudioMaterials } from './useStudioMaterials';
import { useStudioDictation } from './useStudioDictation';
import { useStudioStyleTools } from './useStudioStyleTools';
import { useKeyboardShortcuts } from '../shortcuts/KeyboardShortcutProvider';
import { isMacOSDesktop } from '../titlebar/platform';
import './studio.css';

type Drawer = 'history' | 'script' | 'source' | 'style' | 'characters' | 'story' | 'proposal';
type ManuscriptFocus = 'manuscript';
type CandidateBase = { id: string; image: string; variant: number };
type PageFeedbackBasis = { language: string; version: string; candidate?: CandidateBase; draftScene?: StudioDirectionDraft; maxAttempts?: number };
type SelectedTarget = Pick<StudioTargetOption, 'target' | 'label'> & { feedback?: PageFeedbackBasis; pagination?: 'new' | 'revise' };
type ConversationDraft = { message: string; target: SelectedTarget | null; polishOverride: StudioModelSelection | null };
type Picker = { mention: StudioTargetMention | null; highlighted: number };
type PendingReveal = { kind: 'page'; pageId: string; language: string; regionId?: string; jobId?: string; focus?: boolean } | { kind: 'character'; id?: string; candidateId?: string }
  | { kind: 'style'; candidateId: string };
type StudioSessionProps = StudioDockProps & {
  modeControlHost?: HTMLElement | null;
  scriptPanel: ReactNode;
  openScriptRequest: number;
  onStageScriptDraft: (script: string) => void;
  polishModel: string | null;
  openRedrawRequest?: { id: number; pageId: string; regionId?: string };
  openIllustrationNotification?: IllustrationNotificationOpen;
  onRevealConversation: () => void;
  onCopyArtwork: (target: ArtworkTarget) => void;
  onClearArtwork: (target: ArtworkTarget) => void;
  showPageSelector: boolean;
  selectPageId: (pageId: string) => void;
  onSwitchContentLanguage: (language: string) => void;
  onPageActivityChange: (activity: ReadonlyMap<string, StudioPageActivity>) => void;
  onEditCaption: (pageId: string, regionId: string) => void;
  registerConversationFlush: (workspaceId: string, flush: (mode: 'switch' | 'save-as') => Promise<() => void>) => () => void;
};
const COMPOSER_LIMIT = 8000;
const emptyConversationDraft: ConversationDraft = { message: '', target: null, polishOverride: null };
const pageActivityPriority: Record<StudioPageActivity, number> = {
  review: 0, queued: 1, responding: 2, planning: 3, drawing: 3, checking: 3, applying: 3,
};

function illustrationActivity(job: IllustrationJob): StudioPageActivity | undefined {
  if (job.status === 'drawing') {
    if (job.autoProgress?.phase === 'planning') return 'planning';
    if (job.autoProgress?.phase === 'reviewing') return 'checking';
    return 'drawing';
  }
  if (job.status === 'queued' || job.status === 'applying' || job.status === 'review' && !job.stale) return job.status;
}

export function StudioDock(props: StudioSessionProps) {
  return <StudioSession key={props.workspaceId} {...props} />;
}

function feedbackVersion(page: StudioPageContext, artwork?: string, region?: StudioImageRegionContext, baseline?: IllustrationBaseline) {
  if (region) return JSON.stringify([region.id, region.source, region.scene, region.rect,
    page.regions?.flatMap(item => item.kind === 'text' ? [item.text] : []), baseline]);
  return JSON.stringify([artwork, page.scene, page.text, baseline]);
}

function StudioSession(props: StudioSessionProps) {
  const { t } = useTranslation();
  const { overrides: shortcuts } = useKeyboardShortcuts();
  const { project, workspaceId, assets, language, selectedIndex, selectedRegionId, systemFonts } = props;
  const { panelActive, focusRequest, openManuscriptRequest, openScriptRequest, openRedrawRequest, openIllustrationNotification,
    onActivityChange, onPageActivityChange, selectPage, onRevealConversation } = props;
  const board = useMemo(() => getStoryboard(project), [project]);
  const context = useMemo(() => buildStudioContext({ workspace_id: workspaceId, state: project }, language,
    selectedIndex === null ? null : board.page_ids[selectedIndex] ?? null, systemFonts, selectedRegionId),
  [board, language, project, selectedIndex, selectedRegionId, systemFonts, workspaceId]);
  const currentPage = context.pages.find(page => page.id === context.selectedPageId);
  const currentRegion = currentPage && getStudioRegion(context, currentPage.id, context.selectedRegionId ?? undefined);
  const artwork = currentPage?.hasImage ? project.visible_images[currentPage.index] : undefined;
  const connected = props.enabled && props.available;
  const studioId = useId();
  const root = useRef<HTMLElement>(null);
  const drawerBody = useRef<HTMLDivElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const sendButton = useRef<HTMLButtonElement>(null);
  const attachButton = useRef<HTMLButtonElement>(null);
  const sceneDraft = useRef<(() => StudioDirectionDraft | null) | null>(null);
  const styleDraft = useRef<(() => StudioDirectionDraft | null) | null>(null);
  const pendingReveal = useRef<PendingReveal | null>(null);
  const pendingNotification = useRef<{ open: IllustrationNotificationOpen; navigation: number } | null>(null);
  const handledNotification = useRef<number | null>(null);
  const pendingCaret = useRef<number | null>(null);
  const publishedPageActivity = useRef<ReadonlyMap<string, StudioPageActivity>>(new Map());
  const composing = useRef(false);
  const composerSources = useRef(new Map<string, StudioComposerSource>());
  const drawerNavigation = useRef(0);
  const historyScroll = useRef({ top: 0, follow: true, visible: false });
  const handledRequests = useRef({ focus: 0, manuscript: 0, script: 0 });
  const focusScript = useRef(false);
  const handledRedraw = useRef<number | null>(null);
  const live = useRef(props);
  useLayoutEffect(() => { live.current = props; }, [props]);
  const getProps = useCallback(() => live.current, []);

  const [drawer, setDrawer] = useState<Drawer>('history');
  const [manuscriptFocus, setManuscriptFocus] = useState<ManuscriptFocus | null>(null);
  const [attachmentMenu, setAttachmentMenu] = useEditorMenuFlag('studio');
  const [conversationMode, setConversationMode] = useState<StudioConversationMode>('book');
  const [visitedPages, setVisitedPages] = useState<ReadonlySet<string>>(() => new Set());
  const [pageChats, setPageChats] = useState(new Map<string, StudioChatSession>());
  const setPageChat = useCallback((pageId: string, session: StudioChatSession) => {
    setPageChats(current => new Map(current).set(pageId, session));
  }, []);
  const pageMode = conversationMode === 'page';
  const pageScope = pageMode && currentPage?.editable ? currentPage.id : undefined;
  if (pageScope && !visitedPages.has(pageScope)) setVisitedPages(new Set(visitedPages).add(pageScope));
  const noPageChat = pageMode && !pageScope;
  const scopeKey = pageScope ?? '';
  const activeScope = useRef(scopeKey);
  const [conversationDrafts, setConversationDrafts] = useState(new Map<string, ConversationDraft>());
  const { message, target, polishOverride } = conversationDrafts.get(scopeKey) ?? emptyConversationDraft;
  const updateDraft = useCallback((update: (draft: ConversationDraft) => ConversationDraft) => {
    setConversationDrafts(current => new Map(current).set(scopeKey, update(current.get(scopeKey) ?? emptyConversationDraft)));
  }, [scopeKey]);
  const setMessage = useCallback((value: string) => updateDraft(draft => ({ ...draft, message: value })), [updateDraft]);
  const setTarget = useCallback((value: SelectedTarget | null | ((previous: SelectedTarget | null) => SelectedTarget | null)) => {
    updateDraft(draft => ({ ...draft, target: typeof value === 'function' ? value(draft.target) : value }));
  }, [updateDraft]);
  const setPolishOverride = useCallback((value: StudioModelSelection | null) => {
    updateDraft(draft => ({ ...draft, polishOverride: value }));
  }, [updateDraft]);
  const readComposerSource = () => composerSources.current.get(scopeKey) ?? { kind: 'user' as const };
  const clearMessage = useCallback(() => {
    composerSources.current.delete(scopeKey);
    setMessage('');
  }, [scopeKey, setMessage]);
  const [picker, setPicker] = useEditorMenu<Picker>('studio');
  const closeStudioMenus = useCloseMenuArea('studio');
  const [dismissedClarification, setDismissedClarification] = useState<string | null>(null);
  const [clarificationFocus, setClarificationFocus] = useState<{ id: string; request: number } | null>(null);
  const [clarificationDrafts, setClarificationDrafts] = useState(new Map<string, string>());
  const setClarificationAnswer = (id: string, answer: string) => setClarificationDrafts(current => {
    const next = new Map(current);
    if (answer) next.set(id, answer);
    else next.delete(id);
    return next;
  });
  const [revealRequest, setRevealRequest] = useState(0);
  const [notificationPreview, setNotificationPreview] = useState<IllustrationNotificationPreview | null>(null);
  const [notificationUnavailable, setNotificationUnavailable] = useState(false);
  const [sceneDrafts, setSceneDrafts] = useState<Record<string, StudioDirectionDraft>>({});
  const [error, setError] = useState('');
  const { models } = props;
  const selection = models.agyEnabled && polishOverride ? polishOverride : models.selection;
  const provider = selection.provider ?? 'codex';
  const providerCatalog = models[provider];
  const drawingReady = props.enabled && models.codexAvailable;
  const queue = useIllustrationQueue(getProps, models.codexSelection, drawingReady, { project, context });
  const queueTools = useMemo(() => ({ prepareRequests: queue.prepareRequests, getPendingJobs: queue.getPendingJobs,
    getJobOutcome: queue.getJobOutcome, getJobOutcomes: queue.getJobOutcomes, refine: queue.refine }),
  [queue.prepareRequests, queue.getPendingJobs, queue.getJobOutcome, queue.getJobOutcomes, queue.refine]);
  const illustrationRevision = JSON.stringify(queue.jobs.map(job => [job.id, job.status, job.stale, job.decisionRevision, job.error]));
  const bookDraft = conversationDrafts.get('');
  const bookSelection = models.agyEnabled && bookDraft?.polishOverride ? bookDraft.polishOverride : models.selection;
  const bookChat = useStudioChat(getProps, bookSelection, props.enabled, queue.enqueue, queueTools, { workspaceId, illustrationRevision });
  const pageChat = pageScope ? pageChats.get(pageScope) : undefined;
  const loadingPageChat = pageMode && !pageChat;
  const chat = pageChat ?? bookChat;
  const materials = useStudioMaterials(getProps, scopeKey);
  const source = materials.draft?.text ?? board.source;
  const attachedSource = materials.draft?.attached && source.trim() ? source : undefined;
  const { references, characters } = board;
  const styleTools = useStudioStyleTools(getProps, workspaceId, context.style, panelActive && drawer === 'style');
  const canPaginate = !pageMode && canPaginateStudio(props.project, context);
  const { registerStudioTools } = props;
  const { importPaths, importFiles } = materials;
  const modelReady = connected && models.canUse(selection);
  const ready = modelReady && chat.conversationReady && !loadingPageChat;
  const attachmentsFull = materials.attachments.length >= MAX_STUDIO_ATTACHMENTS;
  const canAttachPageArt = Boolean(currentPage?.role === 'body' && currentPage.hasImage && !currentPage.composed);
  const pageJobs = queue.jobs.filter(job => job.page.id === currentPage?.id && job.language === context.language);
  const regionBusy = (regionId?: string) => pageJobs.some(job => job.region?.id === regionId
    && (job.status === 'queued' || job.status === 'drawing' || job.status === 'applying'));
  const page = currentPage;
  const getSceneDraft = useCallback((pageId: string, regionId?: string): StudioDirectionDraftControl => {
    const key = JSON.stringify([context.language, pageId, regionId]);
    return { draft: sceneDrafts[key] ?? null, setDraft: next => setSceneDrafts(current => {
      const previous = current[key] ?? null;
      const draft = typeof next === 'function' ? next(previous) : next;
      if (previous === draft) return current;
      const drafts = { ...current };
      if (draft) drafts[key] = draft;
      else delete drafts[key];
      return drafts;
    }) };
  }, [context.language, sceneDrafts]);
  const captureRestyleDraft: StudioIntent['restyleDraft'] = (pageId, regionId) => getSceneDraft(pageId, regionId).draft;
  const manualArtworkActions = (pageId: string, regionId?: string) => {
    const target = captureArtworkTarget({ workspace_id: workspaceId, state: project }, pageId, regionId);
    return target?.source ? {
      copyArtwork: () => props.onCopyArtwork(target),
      clearArtwork: () => props.onClearArtwork(target),
    } : {};
  };
  const allTargets = useMemo(() => studioTargetOptions(t, context), [context, t]);
  const options = useMemo(() => pageScope ? allTargets.filter(option => studioTargetPageId(option.target) === pageScope) : allTargets,
    [allTargets, pageScope]);
  const matches = useMemo(() => filterStudioTargets(options, picker?.mention?.query ?? ''), [options, picker?.mention?.query]);
  const highlighted = picker && matches.length ? Math.min(picker.highlighted, matches.length - 1) : -1;
  const targetLabel = (value: StudioTarget) => allTargets.find(option => studioTargetKey(option.target) === studioTargetKey(value))?.label;
  const liveTargetLabel = target ? targetLabel(target.target) : undefined;
  const pinnedPageId = studioTargetPageId(target?.target);
  const pinnedRegionId = target?.target.kind === 'region' ? target.target.id : undefined;
  const pinnedPage = context.pages.find(item => item.id === pinnedPageId);
  const pinnedRegion = pinnedPage && getStudioImageRegion(context, pinnedPage.id, pinnedRegionId);
  const feedback = target?.feedback;
  const candidate = feedback?.candidate;
  const baseJob = candidate ? queue.jobs.find(job => job.id === candidate.id && job.language === context.language
    && job.page.id === pinnedPageId && job.region?.id === pinnedRegionId
    && job.status === 'review' && !job.stale && job.candidate === candidate.image) : undefined;
  const visibleArtJob = [...pageJobs].reverse().find(job => renderedIllustrationAttemptCount(job) > 0 || (job.continuity || job.restyle
    ? job.status === 'queued' || job.status === 'drawing' || job.status === 'applying' || job.status === 'review' || job.status === 'failed'
    : job.status === 'review'));
  const imageRegions = currentPage?.regions?.filter(region => region.kind === 'image');
  const currentPageHasBaseline = currentPage && (getIllustrationBaseline(board, currentPage.id)
    || imageRegions?.some(region => getIllustrationBaseline(board, currentPage.id, region.id)));
  const feedbackBaseline = pinnedPage && getIllustrationBaseline(board, pinnedPage.id, pinnedRegionId);
  const basisChanged = Boolean(feedback && pinnedPage
    && feedback.version !== feedbackVersion(pinnedPage, project.visible_images[pinnedPage.index], pinnedRegion || undefined, feedbackBaseline));
  const revision = target?.pagination === 'revise' ? chat.proposal : null;
  const proposalStale = Boolean(chat.proposal && !sameStudioRevision(chat.proposal.context, context));
  const lastTurn = chat.turns[chat.turns.length - 1];
  const addingInstructions = Boolean(chat.phase && lastTurn && !lastTurn.external && !loadingPageChat);
  const conversationId = loadingPageChat ? undefined : chat.archive?.summary?.id;
  const voiceAvailable = isTauri() && isMacOSDesktop();
  const voiceScope = voiceAvailable && panelActive && props.enabled && selection.model && !loadingPageChat
    ? JSON.stringify([scopeKey, conversationId, provider, selection.model]) : null;
  const dictation = useStudioDictation(voiceScope, selection, text => {
    const input = textarea.current;
    if (!input) return;
    const previous = input.value;
    const separator = previous && !/\s$/.test(previous) ? '\n' : '';
    const next = previous + separator + text;
    composerSources.current.set(scopeKey, updateStudioComposerSource(readComposerSource(), next));
    pendingCaret.current = next.length;
    setMessage(next);
    input.focus({ preventScroll: true });
  }, error => setError(localizeAppError(error)));
  const dictationLabel = t(dictation.state ? 'studio.dictation.stop' : 'studio.dictation.start');
  const dictationSource = dictation.state?.source === 'inferRuntime' ? t('studio.dictation.localRuntime')
    : t(`ai.runtimeNames.${dictation.state?.source ?? provider}`);
  const composerLimit = feedback ? MAX_PAGE_REFINEMENT_FEEDBACK_LENGTH : COMPOSER_LIMIT;
  const composerLabel = t(addingInstructions ? 'studio.appendInstructions'
    : feedback?.maxAttempts !== undefined ? 'studio.continuous.composerLabel' : 'studio.composerLabel');
  const composerPlaceholder = t(addingInstructions ? 'studio.appendInstructionsPlaceholder'
    : feedback?.maxAttempts !== undefined ? 'studio.continuous.composerHint'
    : feedback ? 'studio.refinePagePrompt' : revision ? 'studio.reviseProposal' : 'studio.emptyPrompt');
  const sendLabel = t(addingInstructions ? 'studio.appendInstructions' : 'studio.send');
  const targetWarning = pageScope && target && studioTargetPageId(target.target) !== pageScope ? t('studio.pageConversationOnly')
    : target && !liveTargetLabel ? t('studio.targetUnavailable')
    : feedback && feedback.language !== context.language ? t('studio.feedbackLanguageChanged', { language: feedback.language })
      : candidate && !baseJob ? t('studio.feedbackCandidateUnavailable')
      : basisChanged ? t('studio.feedbackBaseChanged')
        : target?.pagination === 'revise' && !revision ? t('studio.paginationProposalUnavailable')
          : target?.pagination === 'new' && !attachedSource ? t('studio.paginationNeedsManuscript')
            : message.length > composerLimit ? t('studio.feedbackTooLong', { limit: composerLimit }) : '';
  const canSend = panelActive && ready && !chat.phase && !dictation.state && !materials.loading && !picker && !targetWarning
    && Boolean(message.trim() || attachedSource || materials.attachments.length || target);
  const canAppend = addingInstructions && panelActive && props.enabled && !dictation.state && !picker
    && !chat.submittingFollowup && message.length <= composerLimit && Boolean(message.trim());
  const queueActive = queue.jobs.some(job => job.status === 'drawing' || job.status === 'applying');
  const queueNeedsReview = queue.jobs.some(job => job.status === 'review' && !job.stale);
  const completedQuotaTurn = lastTurn?.selection && !lastTurn.external && !lastTurn.restored && !chat.phase && lastTurn.status !== 'pending'
      && (lastTurn.selection.provider !== 'agy' || models.agyEnabled)
    ? { id: lastTurn.id, provider: lastTurn.selection.provider ?? 'codex' as const } : undefined;
  const latestClarification = !loadingPageChat && lastTurn?.status === 'clarify' && !lastTurn.clarificationAnswered
    && lastTurn.id === chat.latestClarificationId ? lastTurn : undefined;
  const canAnswerClarification = Boolean(latestClarification && panelActive && props.enabled && chat.conversationReady && !chat.phase && !materials.loading
    && latestClarification.language === context.language);
  const canShowClarification = canAnswerClarification || (pageMode && panelActive && !chat.phase && Boolean(latestClarification));
  const clarificationVisible = Boolean(canShowClarification && latestClarification?.id !== dismissedClarification && !picker && !attachmentMenu);
  const clarificationId = `${studioId}-clarification`;
  const currentTurn = chat.phase ? lastTurn : undefined;
  const characterReview = chat.characterDesign.candidates.some(candidate => !candidate.adopting);
  const characterAdopting = chat.characterDesign.candidates.some(candidate => candidate.adopting);
  const styleReview = chat.styleDesign.candidates.some(candidate => !candidate.adopting);
  const styleAdopting = chat.styleDesign.candidates.some(candidate => candidate.adopting);
  const backgroundChats = [bookChat, ...pageChats.values()].filter(session => session !== chat && session.phase).length;
  const busyPages = pageMode ? busyStudioPages(context.pages, pageChats, queue.jobs) : [];
  const bookModeLocked = busyPages.length > 0;
  const busyPagesId = `${studioId}-busy-pages`;
  const activity = queueNeedsReview || chat.proposal || characterReview || styleReview || latestClarification ? 'review'
    : queueActive || chat.phase || backgroundChats || characterAdopting || styleAdopting || styleTools.active ? 'working' : 'idle';
  const pageActivity = useMemo(() => {
    const states = new Map<string, StudioPageActivity>();
    const add = (pageId: string, status: StudioPageActivity) => {
      const previous = states.get(pageId);
      if (!previous || pageActivityPriority[status] >= pageActivityPriority[previous]) states.set(pageId, status);
    };
    for (const job of queue.jobs) {
      if (job.language !== context.language) continue;
      const status = illustrationActivity(job);
      if (status) add(job.page.id, status);
    }
    const showResponse = (turn?: StudioTurn) => {
      if (turn?.status !== 'pending' || turn.language !== context.language) return;
      const id = studioTargetPageId(turn.intent.target);
      if (id) add(id, 'responding');
    };
    showResponse(bookChat.turns[bookChat.turns.length - 1]);
    for (const { turns } of pageChats.values()) showResponse(turns[turns.length - 1]);
    return states;
  }, [bookChat.turns, context.language, pageChats, queue.jobs]);
  const pendingIllustration = queue.jobs.some(job => (!pageScope || job.page.id === pageScope)
    && ['queued', 'drawing', 'applying', 'review'].includes(job.status));
  const canNewConversation = Boolean(!loadingPageChat && chat.archive && (chat.archive.summary || chat.archive.loadError) && !chat.archive.busy
    && !chat.archive.leaving && !chat.phase && !chat.proposal && !chat.characterDesign.candidates.length
    && !chat.styleDesign.candidates.length && !pendingIllustration && !materials.loading);

  useLayoutEffect(() => props.registerConversationFlush(workspaceId, async mode => {
    if (mode === 'switch' && (queue.jobs.some(job => job.status === 'applying')
      || bookChat.characterDesign.candidates.some(candidate => candidate.adopting)
      || bookChat.styleDesign.candidates.some(candidate => candidate.adopting))) {
      throw new Error('STORYBOARD_CONVERSATION_BUSY');
    }
    if (mode === 'switch' && queueActive) queue.pause();
    const sessions = [bookChat, ...pageChats.values()];
    const flushes = await Promise.allSettled(sessions.map(session => session.prepareWorkspaceChange(mode)));
    const release = () => flushes.forEach(result => { if (result.status === 'fulfilled') result.value(); });
    const failed = flushes.find(result => result.status === 'rejected');
    if (failed?.status === 'rejected') {
      release();
      throw failed.reason;
    }
    return release;
  }));

  useEffect(() => { onActivityChange(activity); }, [activity, onActivityChange]);
  useEffect(() => {
    const previous = publishedPageActivity.current;
    if (previous.size === pageActivity.size && [...pageActivity].every(([id, status]) => previous.get(id) === status)) return;
    publishedPageActivity.current = pageActivity;
    onPageActivityChange(pageActivity);
  }, [onPageActivityChange, pageActivity]);

  useLayoutEffect(() => {
    if (activeScope.current === scopeKey) return;
    activeScope.current = scopeKey;
    drawerNavigation.current += 1;
    historyScroll.current.follow = true;
    setPicker(null);
    setAttachmentMenu(false);
    setError('');
  }, [scopeKey, setAttachmentMenu, setPicker]);

  const openDrawer = useCallback((section: Drawer, focus: ManuscriptFocus | null = null) => {
    drawerNavigation.current += 1;
    setDrawer(section);
    closeStudioMenus();
    setAttachmentMenu(false);
    setPicker(null);
    setError('');
    setNotificationPreview(null);
    setNotificationUnavailable(false);
    setManuscriptFocus(focus);
  }, [closeStudioMenus, setAttachmentMenu, setPicker]);

  useEffect(() => {
    const onDrop = (event: Event) => {
      const paths = (event as CustomEvent<{ paths?: unknown }>).detail?.paths;
      if (!Array.isArray(paths) || !paths.length || paths.some(path => typeof path !== 'string')) return;
      if (!panelActive) onRevealConversation();
      if (paths.some(path => /\.(txt|md|docx)$/i.test(path))) openDrawer('source', 'manuscript');
      void importPaths(paths);
    };
    window.addEventListener('storybook-studio-drop', onDrop);
    return () => window.removeEventListener('storybook-studio-drop', onDrop);
  }, [importPaths, onRevealConversation, openDrawer, panelActive]);

  useLayoutEffect(() => {
    if (!panelActive) {
      drawerNavigation.current += 1;
      closeStudioMenus();
      setAttachmentMenu(false);
      setPicker(null);
      return;
    }
    const previous = handledRequests.current;
    handledRequests.current = { focus: focusRequest, manuscript: openManuscriptRequest, script: openScriptRequest };
    if (previous.script !== openScriptRequest) {
      focusScript.current = true;
      openDrawer('script');
    } else if (previous.manuscript !== openManuscriptRequest) openDrawer('source', 'manuscript');
    else if (previous.focus !== focusRequest) {
      if (textarea.current) textarea.current.focus();
      else root.current?.querySelector<HTMLButtonElement>('[data-studio-connect]')?.focus();
    }
  }, [closeStudioMenus, focusRequest, openDrawer, openManuscriptRequest, openScriptRequest, panelActive, setAttachmentMenu, setPicker]);

  useLayoutEffect(() => {
    if (!panelActive || drawer !== 'script' || !focusScript.current) return;
    root.current?.querySelector<HTMLTextAreaElement>('[data-script-draft]')?.focus();
    focusScript.current = false;
  }, [drawer, openScriptRequest, panelActive]);

  useLayoutEffect(() => {
    if (!panelActive || !manuscriptFocus || drawer !== 'source') return;
    root.current?.querySelector<HTMLTextAreaElement>('[data-studio-manuscript]')?.focus();
    setManuscriptFocus(null);
  }, [drawer, manuscriptFocus, panelActive]);

  useLayoutEffect(() => {
    if (!panelActive || (drawer !== 'story' && drawer !== 'characters' && drawer !== 'style')) return;
    const request = pendingReveal.current;
    const scroller = drawerBody.current;
    if (!scroller) return;
    if (drawer === 'story' && request?.kind === 'page') {
      if (request.pageId !== currentPage?.id || request.language !== context.language) return;
      pendingReveal.current = null;
      const row = request.jobId && [...scroller.querySelectorAll<HTMLElement>('[data-studio-job]')]
        .find(item => item.dataset.studioJob === request.jobId);
      if (row) {
        const previousRuns = row.closest<HTMLDetailsElement>('[data-studio-past-illustration-runs]');
        if (previousRuns) previousRuns.open = true;
        row.scrollIntoView({ block: 'nearest' });
        if (request.focus) row.focus({ preventScroll: true });
        return;
      }
      const region = request.regionId && [...scroller.querySelectorAll<HTMLElement>('[data-studio-region-art], [data-studio-caption-preview]')]
        .find(item => item.dataset.studioCaptionPreview === request.regionId
          || (item.dataset.studioPageArt === request.pageId && item.dataset.studioRegionArt === request.regionId));
      if (region) { region.scrollIntoView({ block: 'nearest' }); return; }
    } else if (drawer === 'characters' && request?.kind === 'character') {
      pendingReveal.current = null;
      const candidateRow = request.candidateId && [...scroller.querySelectorAll<HTMLElement>('[data-studio-character-candidate]')]
        .find(item => item.dataset.studioCharacterCandidate === request.candidateId);
      const card = request.id && [...scroller.querySelectorAll<HTMLButtonElement>('[data-character-id]')]
        .find(item => item.dataset.characterId === request.id);
      if (candidateRow || card) {
        if (candidateRow) candidateRow.scrollIntoView({ block: 'nearest' });
        else if (card) card.focus();
        return;
      }
    } else if (drawer === 'style' && request?.kind === 'style') {
      pendingReveal.current = null;
      const row = [...scroller.querySelectorAll<HTMLElement>('[data-studio-style-candidate]')]
        .find(item => item.dataset.studioStyleCandidate === request.candidateId);
      if (row) {
        row.scrollIntoView({ block: 'nearest' });
        return;
      }
    }
    scroller.scrollTop = 0;
  }, [context.language, currentPage?.id, drawer, panelActive, revealRequest]);

  useLayoutEffect(() => {
    if (pendingCaret.current === null) return;
    textarea.current?.setSelectionRange(pendingCaret.current, pendingCaret.current);
    pendingCaret.current = null;
  }, [message]);

  useLayoutEffect(() => {
    const input = textarea.current;
    if (!input) return;
    const fit = () => {
      input.style.height = '0px';
      input.style.height = `${Math.min(144, input.scrollHeight)}px`;
    };
    let width = input.clientWidth;
    fit();
    const observer = new ResizeObserver(() => {
      if (input.clientWidth === width) return;
      width = input.clientWidth;
      fit();
    });
    observer.observe(input);
    return () => observer.disconnect();
  }, [message, composerPlaceholder, panelActive, props.enabled]);

  useEffect(() => {
    if (!attachmentMenu || !panelActive) return;
    const close = (event: Event) => {
      if (!(event.target instanceof Element) || !event.target.closest('[data-studio-attachments]')) {
        setAttachmentMenu(false);
      }
    };
    document.addEventListener('pointerdown', close, true);
    document.addEventListener('contextmenu', close, true);
    document.addEventListener('focusin', close);
    return () => {
      document.removeEventListener('pointerdown', close, true);
      document.removeEventListener('contextmenu', close, true);
      document.removeEventListener('focusin', close);
    };
  }, [attachmentMenu, panelActive, setAttachmentMenu]);

  useEffect(() => {
    if (!picker || !panelActive) return;
    const close = (event: Event) => {
      if (!(event.target instanceof Element) || !event.target.closest(
        '[data-studio-target-picker], [data-studio-target-trigger], [data-studio-composer-input]')) setPicker(null);
    };
    document.addEventListener('pointerdown', close, true);
    document.addEventListener('contextmenu', close, true);
    document.addEventListener('focusin', close);
    return () => {
      document.removeEventListener('pointerdown', close, true);
      document.removeEventListener('contextmenu', close, true);
      document.removeEventListener('focusin', close);
    };
  }, [picker, panelActive, setPicker]);

  const activeDrawer = pageMode && drawer === 'proposal' ? 'history' : drawer;
  useLayoutEffect(() => {
    const history = historyScroll.current;
    const scroller = drawerBody.current;
    const visible = panelActive && drawer === 'history';
    if (visible && scroller) {
      if (history.follow) scroller.scrollTop = scroller.scrollHeight;
      else if (!history.visible) scroller.scrollTop = history.top;
    }
    history.visible = visible;
  }, [drawer, chat.turns, panelActive]);
  const chooseSource = () => { openDrawer('source'); void materials.chooseSource(); };
  const handlePaste = (event: ClipboardEvent<HTMLElement>) => {
    if (event.target instanceof Element && event.target.closest('[data-studio-clarification-dialog], .studio-style-tool-dialog')) return;
    const files = [...event.clipboardData.files].filter(file => file.type.startsWith('image/'));
    if (!files.length) {
      for (const item of Array.from(event.clipboardData.items ?? [])) {
        if (!item.type.startsWith('image/')) continue;
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length || Array.from(event.clipboardData.types).some(type => type.startsWith('image/'))) {
      if (event.target instanceof Element && event.target.closest('[data-studio-character-form]')) return;
      event.preventDefault();
      event.stopPropagation();
      if (files.length) void importFiles(files);
      else void materials.pasteAttachment();
      return;
    }
    const field = event.target;
    if (!(field instanceof HTMLTextAreaElement)) return;
    const text = event.clipboardData.getData('text/plain');
    const lengthAfterPaste = text.length + field.value.length - (field.selectionEnd - field.selectionStart);
    if (field === textarea.current && lengthAfterPaste > composerLimit) {
      event.preventDefault();
      if (feedback || text.length <= COMPOSER_LIMIT) {
        setError(t(feedback ? 'studio.feedbackTooLong' : 'studio.promptTooLong', { limit: composerLimit }));
        return;
      }
      const pendingSource = materials.draft?.text;
      if (pendingSource?.trim() && pendingSource !== project.storyboard?.source && pendingSource !== text) {
        setError(t('studio.manuscriptDraftConflict'));
        return;
      }
      openDrawer('source');
      materials.pasteSource(text);
    } else if (field.hasAttribute('data-studio-manuscript') && lengthAfterPaste > MAX_STUDIO_SOURCE_LENGTH) {
      event.preventDefault();
      setError(t('studio.sourceTooLong', { limit: MAX_STUDIO_SOURCE_LENGTH }));
    }
  };

  const applyLocal = (action: StudioAction, expectedLastModified?: string) => {
    try {
      const live = getProps();
      live.apply([action], expectedLastModified ?? live.context().lastModified);
      setError('');
      return true;
    } catch (error) {
      setError(localizeAppError(error));
      return false;
    }
  };

  const saveRegionScene = (pageId: string, regionId: string, scene: string, base: string) => {
    try {
      const current = getProps().context();
      const region = getStudioRegion(current, pageId, regionId);
      if (current.language !== context.language || region?.kind !== 'image' || region.scene !== base) return false;
      return applyLocal({ type: 'regions', pageId, edits: [{ id: region.id, kind: 'image', action: 'update', scene }] },
        current.lastModified);
    } catch (error) {
      setError(localizeAppError(error));
      return false;
    }
  };

  const openCharacters = useCallback((id?: string, candidateId?: string) => {
    pendingReveal.current = { kind: 'character', id, candidateId };
    setRevealRequest(request => request + 1);
    openDrawer('characters');
  }, [openDrawer]);

  const openStyleCandidate = (candidateId: string) => {
    pendingReveal.current = { kind: 'style', candidateId };
    setRevealRequest(request => request + 1);
    openDrawer('style');
  };

  const revealTarget = useCallback((value: StudioTarget, targetLanguage: string, showIllustration: boolean | { jobId: string; focus?: boolean } = false) => {
    if (value.kind === 'style') openDrawer('style');
    else if (value.kind === 'character') openCharacters(value.id);
    else if (value.kind === 'script') openDrawer('script');
    else {
      try {
        const live = getProps();
        const edition = typeof showIllustration === 'object' ? context : live.context();
        const pageId = studioTargetPageId(value);
        const regionId = value.kind === 'region' ? value.id : undefined;
        const page = edition.pages.find(item => item.id === pageId);
        if (!page || edition.language !== targetLanguage || (regionId && !getStudioRegion(edition, page.id, regionId))) return;
        const reviews = showIllustration === true ? queue.jobs.filter(job => job.page.id === pageId && job.language === targetLanguage
          && (regionId === undefined || job.region?.id === regionId)
          && job.status !== 'applied' && job.status !== 'kept') : [];
        const jobId = typeof showIllustration === 'object' ? showIllustration.jobId : reviews[reviews.length - 1]?.id;
        pendingReveal.current = { kind: 'page', pageId: page.id, language: targetLanguage, regionId, jobId,
          focus: typeof showIllustration === 'object' && showIllustration.focus };
        live.selectPage(page.index);
        if (regionId) live.onSelectRegion?.(page.id, regionId);
        setRevealRequest(request => request + 1);
        openDrawer('story');
      } catch (error) {
        setError(localizeAppError(error));
      }
    }
  }, [context, getProps, openCharacters, openDrawer, queue.jobs]);

  const finishNotificationPreview = useCallback((request: number, failed: boolean) => {
    setNotificationPreview(current => current?.request === request ? null : current);
    if (failed && handledNotification.current === request) setNotificationUnavailable(true);
  }, []);

  useEffect(() => {
    const open = openIllustrationNotification;
    if (!panelActive || !open || open.workspaceId !== workspaceId || handledNotification.current === open.request) return;
    const availableLanguage = getProjectLanguageTags(project).includes(open.language);
    if (availableLanguage && context.language !== open.language) return;
    handledNotification.current = open.request;
    pendingNotification.current = null;
    for (const dialog of drawerBody.current?.querySelectorAll<HTMLDialogElement>('dialog[data-studio-illustration-zoom][open]') ?? []) {
      dialog.close();
    }
    const targetPage = context.pages.find(item => item.id === open.pageId);
    const targetRegion = targetPage && getStudioImageRegion(context, targetPage.id, open.regionId);
    if (targetPage) {
      revealTarget(targetRegion ? { kind: 'region', pageId: targetPage.id, id: targetRegion.id }
        : { kind: 'page', id: targetPage.id }, context.language, { jobId: open.jobId });
    } else openDrawer('story');
    if (!targetPage || !availableLanguage || (open.regionId ? !targetRegion : targetPage.composed)) {
      setNotificationUnavailable(true);
      return;
    }
    pendingNotification.current = { open, navigation: drawerNavigation.current };
  }, [context, openDrawer, openIllustrationNotification, panelActive, project, revealTarget, workspaceId]);

  const resolveNotifiedIllustration = queue.resolveNotifiedIllustration;
  useEffect(() => {
    const pending = pendingNotification.current;
    if (!pending) return;
    if (pending.navigation !== drawerNavigation.current) { pendingNotification.current = null; return; }
    const { open } = pending;
    if (!panelActive || drawer !== 'story' || context.language !== open.language) return;
    if (!context.pages.some(item => item.id === open.pageId) || (open.regionId && !getStudioImageRegion(context, open.pageId, open.regionId))) {
      pendingNotification.current = null;
      setNotificationUnavailable(true);
      return;
    }
    if (context.selectedPageId !== open.pageId || (open.regionId && context.selectedRegionId !== open.regionId)) return;
    const result = resolveNotifiedIllustration(open);
    if (result === 'pending') return;
    pendingNotification.current = null;
    if (result) setNotificationPreview({ ...open, ...result });
    else setNotificationUnavailable(true);
  }, [context, drawer, panelActive, queue.jobs, resolveNotifiedIllustration, revealRequest]);

  useEffect(() => {
    if (!notificationPreview) return;
    if (!panelActive || drawer !== 'story' || context.selectedPageId !== notificationPreview.pageId
        || context.language !== notificationPreview.language || (notificationPreview.regionId && context.selectedRegionId !== notificationPreview.regionId)) {
      const removed = panelActive && drawer === 'story' && context.language === notificationPreview.language
        && (!context.pages.some(item => item.id === notificationPreview.pageId)
          || Boolean(notificationPreview.regionId && !getStudioImageRegion(context, notificationPreview.pageId, notificationPreview.regionId)));
      finishNotificationPreview(notificationPreview.request, removed);
      return;
    }
    const result = resolveNotifiedIllustration(notificationPreview);
    if (!result) finishNotificationPreview(notificationPreview.request, true);
    else if (result !== 'pending' && result.kind !== notificationPreview.kind) {
      setNotificationPreview(current => current?.request === notificationPreview.request ? { ...current, ...result } : current);
    }
  }, [context, drawer, finishNotificationPreview, notificationPreview, panelActive, queue.jobs, resolveNotifiedIllustration]);

  const visibleNotificationPreview = panelActive && drawer === 'story' && page && notificationPreview?.pageId === page.id
    && notificationPreview.language === context.language ? notificationPreview : undefined;

  const performChat = async (send: () => ReturnType<typeof chat.send>) => {
    historyScroll.current.follow = true;
    setError('');
    const navigation = drawerNavigation.current;
    const sendingLanguage = context.language;
    const result = await send();
    if (!result || scopeKey !== activeScope.current || navigation !== drawerNavigation.current || !getProps().panelActive) return;
    if (result.revealTarget) revealTarget(result.revealTarget, sendingLanguage);
    else if (result.destination === 'proposal') openDrawer('proposal');
  };

  const runChat = (intent: StudioIntent, retryOf?: StudioTurn, onStarted?: () => void) =>
    performChat(() => chat.send(intent, retryOf, onStarted));

  const clearTarget = () => {
    setPolishOverride(null);
    setTarget(null);
    setPicker(null);
    setError('');
    textarea.current?.focus({ preventScroll: true });
  };

  const choosePageBasis = useCallback((item: StudioPageContext, base?: IllustrationJob, region?: StudioImageRegionContext, draft?: StudioDirectionDraft) => {
    if (base && (!base.candidate || base.stale)) return;
    const pending = draft ?? getSceneDraft(item.id, region?.id).draft;
    if (pending) {
      if (pending.base !== (region?.scene ?? item.scene)) { setError(t('studio.sceneChanged')); return; }
      if (!pending.text.trim()) { setError(t('studio.emptySceneDraftForDrawing')); return; }
    }
    if (region) getProps().onSelectRegion?.(item.id, region.id);
    setPolishOverride(null);
    const baseline = getIllustrationBaseline(board, item.id, region?.id);
    const version = feedbackVersion(item, project.visible_images[item.index], region, baseline);
    const existing = Boolean(base?.candidate || baseline || (region ? region.hasImage : item.hasImage));
    setTarget(previous => ({
      target: region ? { kind: 'region', pageId: item.id, id: region.id } : { kind: 'page', id: item.id },
      label: region ? `${describeStudioPage(t, item)} · ${regionLabel(region, t)}` : describeStudioPage(t, item),
      feedback: {
        language: context.language,
        version,
        candidate: base?.candidate ? { id: base.id, image: base.candidate, variant: base.variant } : undefined,
        draftScene: pending ?? undefined,
        maxAttempts: existing ? (previous?.feedback?.version === version && previous.feedback.language === context.language
          ? previous.feedback.maxAttempts ?? DEFAULT_CONTINUOUS_ATTEMPTS : DEFAULT_CONTINUOUS_ATTEMPTS) : undefined,
      },
    }));
    setPicker(null);
    setError('');
    textarea.current?.focus({ preventScroll: true });
  }, [board, context.language, getSceneDraft, getProps, project.visible_images, setPicker, setPolishOverride, setTarget, t]);

  useLayoutEffect(() => {
    if (!panelActive || !openRedrawRequest || handledRedraw.current === openRedrawRequest.id) return;
    const item = context.pages.find(value => value.id === openRedrawRequest.pageId);
    if (!item) {
      const snapshot = getProps().getProjectSnapshot();
      if (snapshot?.workspace_id !== context.workspaceId || !getStoryboard(snapshot.state).page_ids.includes(openRedrawRequest.pageId)) {
        handledRedraw.current = openRedrawRequest.id;
      }
      return;
    }
    if (pageMode && context.selectedPageId !== item.id) {
      selectPage(item.index);
      return;
    }
    handledRedraw.current = openRedrawRequest.id;
    setPolishOverride(null);
    openDrawer('story');
    if (context.selectedPageId !== item.id) selectPage(item.index);
    const region = getStudioRegion(context, item.id, openRedrawRequest.regionId);
    if (openRedrawRequest.regionId && !region) { setError(t('studio.targetUnavailable')); return; }
    if (region) {
      pendingReveal.current = { kind: 'page', pageId: item.id, language: context.language, regionId: region.id };
      setRevealRequest(request => request + 1);
      getProps().onSelectRegion?.(item.id, region.id);
    }
    if (region?.kind === 'text') {
      setTarget({ target: { kind: 'region', pageId: item.id, id: region.id }, label: `${describeStudioPage(t, item)} · ${regionLabel(region, t)}` });
      textarea.current?.focus({ preventScroll: true });
    } else if (item.composed && !region) {
      setTarget({ target: { kind: 'page', id: item.id }, label: describeStudioPage(t, item) });
      textarea.current?.focus({ preventScroll: true });
    } else choosePageBasis(item, pinnedPageId === item.id && pinnedRegionId === region?.id ? baseJob : undefined, region);
  }, [baseJob, choosePageBasis, context, getProps, openDrawer, openRedrawRequest, pageMode, panelActive, pinnedPageId, pinnedRegionId, selectPage, setPolishOverride, setTarget, t]);

  const focusPrompt = (value: StudioTarget | null, prompt: string, pagination?: SelectedTarget['pagination'], polish = false) => {
    if (pageMode && (!pageScope || studioTargetPageId(value ?? undefined) !== pageScope)) {
      setError(t('studio.pageConversationOnly'));
      return;
    }
    setPolishOverride(polishDraftSelection(props.polishModel, polish));
    const label = value && targetLabel(value);
    setTarget(value && label ? { target: value, label, pagination } : null);
    if (!message.trim()) {
      pendingCaret.current = prompt.length;
      composerSources.current.set(scopeKey, { kind: 'prefilled', text: prompt });
      setMessage(prompt);
    }
    setPicker(null);
    setError('');
    textarea.current?.focus({ preventScroll: true });
  };

  const requestCharacterDesign = (character?: StoryCharacter) => {
    focusPrompt(character ? { kind: 'character', id: character.id } : null,
      character ? t('studio.designCharacterPrompt', { name: character.name }) : t('studio.designNewCharacterPrompt'));
  };

  const drawPage = (base?: IllustrationJob, regionId?: string, regionDraft?: StudioDirectionDraft, autoRefine?: IllustrationAutoRefine): boolean => {
    if (!drawingReady || regionBusy(regionId) || !page) return false;
    try {
      const current = getProps().context();
      const drawingPage = current.pages.find(item => item.id === page.id);
      if (current.language !== context.language || current.selectedPageId !== page.id || !drawingPage) {
        setError(t('studio.staleChat'));
        return false;
      }
      const drawingRegion = getStudioImageRegion(current, page.id, regionId);
      if (regionId !== undefined && !drawingRegion || regionId === undefined && drawingPage.composed) {
        setError(t('studio.regionIllustrationRequired'));
        return false;
      }
      const pendingScene = regionId === undefined ? sceneDraft.current?.() : regionDraft;
      if (pendingScene && pendingScene.base !== (drawingRegion?.scene ?? drawingPage.scene)) {
        setError(t('studio.sceneChanged'));
        return false;
      }
      if (pendingScene && !pendingScene.text.trim()) {
        setError(t('studio.emptySceneDraftForDrawing'));
        return false;
      }
      setError('');
      return queue.refine(page.id, '', base, pendingScene?.text, undefined,
        { regionId, preparedSceneIsDraft: Boolean(pendingScene), autoRefine });
    } catch (error) {
      setError(localizeAppError(error));
      return false;
    }
  };

  const pageFeedbackHint = (instruction: string, pageId?: string, base?: IllustrationJob,
    attachments?: string[], regionId?: string, draftScene?: StudioDirectionDraft, maxAttempts?: number): NonNullable<StudioIntent['pageFeedback']> => ({
    mode: 'auto',
    pageId,
    regionId,
    illustrationScene: draftScene?.text ?? base?.proposedScene ?? base?.region?.scene ?? base?.page.scene,
    draftScene,
    maxAttempts,
    ...(base?.candidate && { candidateId: base.id, candidateImage: base.candidate, isCandidateCurrent: () => queue.isReviewCandidate(base) }),
    stageIllustration: (scene, pageId, references, instructionOverride, originRequestId, imageSelection, userInput) => queue.refine(pageId, instructionOverride ?? instruction,
        base?.page.id === pageId ? base : undefined, scene ?? draftScene?.text, references ?? attachments,
        { originRequestId, regionId, selection: imageSelection, capturedDraft: draftScene,
          explicitUserInstructions: userInput?.explicitUserInstructions, explicitUserClarification: userInput?.explicitUserClarification,
          ...(maxAttempts !== undefined && { autoRefine: { maxAttempts } }) }),
  });

  useLayoutEffect(() => {
    registerStudioTools({
      pendingCandidates: bookChat.getPendingCandidates,
      execute: async (request, signal) => {
        const basis = request.pageFeedback;
        if (basis && !['auto', 'scene', 'illustration'].includes(basis.mode)) throw new Error('STUDIO_INVALID_REQUEST');
        let base: IllustrationJob | undefined;
        if (basis?.candidateId || basis?.candidateImage) {
          if (!basis.pageId) throw new Error(t('studio.feedbackCandidateUnavailable'));
          if (basis.candidateId) base = queue.getReviewCandidate(basis.pageId, basis.candidateId, basis.regionId);
          else {
            const candidates = queue.getPendingJobs().filter(job => job.status === 'review' && job.page.id === basis.pageId
              && job.region?.id === basis.regionId && job.candidate === basis.candidateImage);
            if (candidates.length === 1) base = candidates[0];
          }
          if (!base || (basis.candidateImage && basis.candidateImage !== base.candidate)) throw new Error(t('studio.feedbackCandidateUnavailable'));
        }
        const feedback = { ...pageFeedbackHint(request.message ?? '', basis?.pageId, base, request.attachments, basis?.regionId), mode: basis?.mode ?? 'auto' };
        const receipt = await bookChat.executeExternal(request, signal, feedback, captureRestyleDraft);
        if (receipt.revealTarget || receipt.status === 'review' || receipt.status === 'queued' || receipt.status === 'clarify') {
          getProps().onRevealConversation();
          if (receipt.status === 'review' && receipt.review?.kind === 'pagination') openDrawer('proposal');
          else if (receipt.status === 'review' && receipt.review?.kind === 'character') openCharacters(undefined, receipt.review.id);
          else if (receipt.status === 'review' && receipt.review?.kind === 'style') openStyleCandidate(receipt.review.id);
          else if (receipt.revealTarget) revealTarget(receipt.revealTarget, receipt.language);
          else if (receipt.status === 'queued' && receipt.target && studioTargetPageId(receipt.target)) revealTarget(receipt.target, receipt.language, true);
          else if (receipt.status === 'clarify') openDrawer('history');
        }
        return { ...receipt, selectedPageId: getProps().context().selectedPageId };
      },
    });
    return () => registerStudioTools(null);
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (chat.phase) {
      if (!canAppend) return;
      setError('');
      void chat.appendFollowup(message).then(accepted => {
        if (!accepted) return;
        updateDraft(draft => draft.message === message ? { ...draft, message: '' } : draft);
      }).catch(error => {
        if (activeScope.current === scopeKey) setError(localizeAppError(error));
      });
      return;
    }
    if (!canSend) return;
    const instruction = message.trim();
    const attachments = materials.attachments.length ? [...materials.attachments] : undefined;
    const intent: StudioIntent = revision || target?.pagination === 'new'
      ? { ...buildPaginationIntent(t, revision?.source ?? attachedSource, instruction, revision?.action), target: target?.target, attachments }
      : { message: instruction, source: attachedSource ?? chat.proposal?.source, proposal: chat.proposal?.action,
        target: target?.target, attachments, restyleDraft: captureRestyleDraft,
        pageFeedback: pageFeedbackHint(instruction, feedback ? pinnedPageId : undefined, baseJob, attachments,
          feedback ? pinnedRegionId : undefined, feedback?.draftScene, feedback?.maxAttempts) };
    const explicitUserInstructions = studioComposerUserInstructions(message, readComposerSource());
    if (explicitUserInstructions !== undefined) intent.illustrationUserInput = { explicitUserInstructions };
    void runChat(intent, undefined, () => {
      if (attachments) materials.consumeAttachments(attachments);
      clearMessage();
      setPolishOverride(null);
      setTarget(null);
      setPicker(null);
    });
  };

  const syncMention = (field: HTMLTextAreaElement) => {
    const mention = readStudioTargetMention(field.value, field.selectionStart, field.selectionEnd);
    setPicker(mention ? { mention, highlighted: 0 } : null);
    if (mention) {
      setAttachmentMenu(false);
      if (latestClarification) setDismissedClarification(latestClarification.id);
    }
  };

  const pickTarget = (option: StudioTargetOption) => {
    const mention = picker?.mention;
    if (mention) {
      pendingCaret.current = mention.start;
      const nextMessage = message.slice(0, mention.start) + message.slice(mention.end);
      composerSources.current.set(scopeKey, updateStudioComposerSource(readComposerSource(), nextMessage));
      setMessage(nextMessage);
    }
    setPolishOverride(null);
    setTarget({ target: option.target, label: option.label });
    setPicker(null);
    setError('');
    textarea.current?.focus({ preventScroll: true });
  };

  const onComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (composing.current || isCompositionShortcutEvent(event.nativeEvent)) return;
    if (picker) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setPicker(null);
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (matches.length) setPicker({ ...picker, highlighted: (highlighted + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length });
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        if (highlighted >= 0) pickTarget(matches[highlighted]);
        return;
      }
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Tab'].includes(event.key)) setPicker(null);
    }
    if (!picker && matchesShortcut(shortcuts, 'sendMessage', event.nativeEvent)) {
      event.preventDefault();
      if (!event.repeat) sendButton.current?.click();
    }
  };

  const focusPagination = (revise = false) => {
    if (!ready || !canPaginate || (revise ? !chat.proposal : !source.trim())) return;
    const manuscript = revise ? chat.proposal?.source : source;
    if (manuscript && (!revise || !materials.draft?.text.trim() || materials.draft.text === manuscript)) materials.attachSource(manuscript);
    focusPrompt({ kind: 'script' }, t(revise ? 'studio.reviseInChatPrompt' : 'studio.paginateInChatPrompt'), revise ? 'revise' : 'new');
  };

  const resultAction = (turn: StudioTurn): StudioResultAction | undefined => {
    if (turn.status !== 'replied' && turn.status !== 'applied' && turn.status !== 'review') return;
    if (turn.archiveInterrupted && turn.status !== 'applied' && !turn.illustrationOutcome?.applied) return;
    if (turn.status === 'review' && chat.proposal?.turnId === turn.id) {
      return { label: t('studio.previewPages'), kind: 'proposal' };
    }
    if (!turn.restored && turn.styleDesign && !turn.styleDesign.decision) {
      return { label: t('studio.viewStyleDesign'), kind: 'style', candidateId: turn.id };
    }
    if (!turn.restored && turn.characterDesign && !turn.characterDesign.decision) {
      const id = turn.target?.kind === 'character' ? turn.target.id : undefined;
      return { label: t('studio.viewTarget', { name: turn.characterDesign.name }), kind: 'characters', id, candidateId: turn.id };
    }
    if (turn.characterExtraction) return { label: t('studio.viewCharacters'), kind: 'characters' };
    const resultTarget = turn.revealTarget ?? turn.target ?? (turn.styleDesign?.decision === 'adopted' ? { kind: 'style' as const } : undefined) ?? (turn.illustrationPageId
      ? { kind: 'page' as const, id: turn.illustrationPageId } : undefined);
    const label = resultTarget && targetLabel(resultTarget);
    if (!resultTarget || !label || (studioTargetPageId(resultTarget) && context.language !== turn.language)) return;
    const pageId = turn.illustrationPageId;
    const job = pageId && illustrationJobForResult(queue.jobs, turn.id, { workspaceId, pageId, language: turn.language,
      regionId: resultTarget.kind === 'region' ? resultTarget.id : undefined });
    if (job) return { label: t('studio.viewTarget', { name: label }), kind: 'target', jobId: job.id,
      target: job.region ? { kind: 'region', pageId: job.page.id, id: job.region.id } : { kind: 'page', id: job.page.id } };
    return {
      label: t('studio.viewTarget', { name: label }),
      kind: 'target', target: resultTarget,
    };
  };

  const openResult = (action: StudioResultAction, turn: StudioTurn) => {
    if (action.kind === 'proposal') openDrawer('proposal');
    else if (action.kind === 'characters') openCharacters(action.id, action.candidateId);
    else if (action.kind === 'style') openStyleCandidate(action.candidateId);
    else revealTarget(action.target, turn.language, action.jobId ? { jobId: action.jobId, focus: true } : false);
  };

  const chooseClarification = (turn: StudioTurn, choice: StudioClarificationChoice) => {
    if (!canAnswerClarification || turn.id !== latestClarification?.id) return;
    void performChat(() => chat.answerClarification(turn, choice,
      (instruction, attachments) => pageFeedbackHint(instruction, undefined, undefined, attachments), () => {
        setClarificationAnswer(turn.id, '');
        setDismissedClarification(turn.id);
        setClarificationFocus(null);
        if (document.activeElement?.closest('[data-studio-clarification-dialog]')) textarea.current?.focus({ preventScroll: true });
      }));
  };

  const needsLatestFeedback = (turn: StudioTurn) => turn.language === context.language
    && (Boolean(studioTargetPageId(turn.intent.target)) || (!turn.intent.target && Boolean(turn.intent.pageFeedback?.pageId ?? turn.requestPageId)))
    && (turn.requestRevision !== undefined && turn.requestRevision !== context.lastModified
      || Boolean(turn.intent.pageFeedback?.candidateImage && !turn.intent.pageFeedback.isCandidateCurrent?.()));
  const retryLabel = (turn: StudioTurn) => needsLatestFeedback(turn) ? t('studio.retryLatestPage') : undefined;
  const retryTurn = (turn: StudioTurn) => {
    const intent = turn.restored ? { ...turn.intent, pageFeedback: pageFeedbackHint(turn.intent.message,
      turn.requestPageId ?? undefined, undefined, turn.intent.attachments, turn.requestRegionId ?? undefined) } : turn.intent;
    void runChat(intent, turn);
  };

  const reopenClarification = (turn: StudioTurn) => {
    if (!canAnswerClarification || turn.id !== latestClarification?.id) return;
    setPicker(null);
    setAttachmentMenu(false);
    setDismissedClarification(null);
    setClarificationFocus(current => ({ id: turn.id, request: (current?.request ?? 0) + 1 }));
  };

  const openBusyPage = ({ page: item, drawer: section, language: taskLanguage, clarificationId: questionId }: BusyStudioPage) => {
    props.selectPageId(item.id);
    if (taskLanguage && taskLanguage !== language && getProjectLanguageTags(project).includes(taskLanguage)) {
      props.onSwitchContentLanguage(taskLanguage);
    }
    openDrawer(section);
    if (questionId) {
      setDismissedClarification(null);
      setClarificationFocus(current => ({ id: questionId, request: (current?.request ?? 0) + 1 }));
    }
  };

  const confirmDraftChange = () => !(message.trim() || target || attachedSource || materials.attachments.length)
    || window.confirm(t('studio.switchConversationDraftConfirm'));

  const displayedConversations = useRef(new Map<string, string>());
  useLayoutEffect(() => {
    const id = conversationId;
    const previous = displayedConversations.current.get(scopeKey);
    if (!id || id === previous) return;
    displayedConversations.current.set(scopeKey, id);
    if (previous) {
      historyScroll.current = { top: 0, follow: true, visible: true };
      openDrawer('history');
      clearMessage();
      setPolishOverride(null);
      setTarget(null);
      setPicker(null);
      setDismissedClarification(null);
      setClarificationFocus(null);
      pendingReveal.current = null;
      materials.consumeAttachments([...materials.attachments]);
      materials.detachSource();
      setError('');
    }
  }, [clearMessage, conversationId, materials, openDrawer, scopeKey, setPicker, setPolishOverride, setTarget]);

  const newConversation = () => {
    if (canNewConversation && confirmDraftChange()) void chat.newConversation();
  };
  const selectConversation = (id: string) => {
    if (canNewConversation && confirmDraftChange()) void chat.openConversation(id);
  };
  const retryConversation = () => {
    if (chat.archive?.loadError && chat.archive.summary && !chat.archive.saveError && !confirmDraftChange()) return;
    void chat.retryArchive();
  };

  const addDraftMaterial = (operation: () => Promise<unknown>) => {
    setAttachmentMenu(false);
    textarea.current?.focus({ preventScroll: true });
    void operation();
  };

  const keepComposerFocus = (event: MouseEvent<HTMLButtonElement>) => {
    if (document.activeElement === textarea.current) event.preventDefault();
  };

  const paneHeading = activeDrawer === 'source' ? t('studio.manuscript')
    : activeDrawer === 'proposal' ? t('studio.previewPages') : null;
  const scriptView = activeDrawer === 'script' || activeDrawer === 'source' || activeDrawer === 'proposal';
  const actualScript = getProjectLanguage(project, language).script;
  const sourceChip = attachedSource ? { filename: materials.draft?.filename, length: attachedSource.length } : undefined;

  return (
    <section ref={root} aria-label={t('studio.name')} data-storybook-studio className="studio-dock"
      data-studio-conversation-mode={conversationMode}
      onPasteCapture={handlePaste}
      onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
      onDrop={event => {
        const files = [...event.dataTransfer.files];
        if (files.length === 0) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.target instanceof Element && event.target.closest('.studio-style-tool-dialog')) return;
        if (files.some(file => /\.(txt|md|docx)$/i.test(file.name))) openDrawer('source');
        void importFiles(files);
      }}>
      {props.modeControlHost && createPortal(
        <div className="studio-conversation-mode" role="group" aria-label={t('studio.conversationMode.label')}>
          <button type="button" aria-pressed={!pageMode} aria-disabled={bookModeLocked || undefined}
            aria-describedby={bookModeLocked ? busyPagesId : undefined}
            title={bookModeLocked ? t('studio.conversationMode.locked') : undefined}
            data-studio-mode="book" onClick={() => { if (!bookModeLocked) setConversationMode('book'); }}>
            {bookModeLocked && <LockKeyhole size={12} aria-hidden="true" />}{t('studio.conversationMode.book')}
          </button>
          <button type="button" aria-pressed={pageMode} disabled={!context.pages.some(item => item.editable)}
            data-studio-mode="page" onClick={() => setConversationMode('page')}>{t('studio.conversationMode.page')}</button>
        </div>, props.modeControlHost)}
      {[...visitedPages].map(pageId => {
        const override = conversationDrafts.get(pageId)?.polishOverride;
        const pageSelection = models.agyEnabled && override ? override : models.selection;
        return <StudioPageChat key={pageId} pageId={pageId} workspaceId={workspaceId} illustrationRevision={illustrationRevision}
          getProps={getProps} enabled={props.enabled} model={pageSelection.model} provider={pageSelection.provider}
          effort={pageSelection.effort} enqueue={queue.enqueue} queueTools={queueTools} onSession={setPageChat} />;
      })}
      <nav className="studio-rail" aria-label={t('studio.name')}>
        <button type="button" className="studio-rail-button" data-studio-this-page title={t('studio.thisPage')} aria-label={t('studio.thisPage')}
          aria-expanded={activeDrawer === 'story'} aria-controls={`${studioId}-pane`} onMouseDown={keepComposerFocus} onClick={() => openDrawer('story')}>
          <BookOpen size={14} /><span>{t('studio.thisPage')}</span>
        </button>
        <button type="button" className="studio-rail-button" data-studio-script-tab title={t('studio.scriptTab')} aria-label={t('studio.scriptTab')}
          aria-expanded={scriptView} aria-controls={`${studioId}-pane`} onMouseDown={keepComposerFocus} onClick={() => openDrawer('script')}>
          <FileText size={14} /><span>{t('studio.scriptTab')}</span>
        </button>
        <button type="button" className="studio-rail-button" data-studio-style-tab title={t('studio.styleTab')} aria-label={t('studio.styleTab')}
          data-style-fit-active={styleTools.active || undefined}
          aria-expanded={activeDrawer === 'style'} aria-controls={`${studioId}-pane`} onMouseDown={keepComposerFocus} onClick={() => openDrawer('style')}>
          <Palette size={14} /><span>{t('studio.styleTab')}</span>
        </button>
        <button type="button" className="studio-rail-button" data-studio-character-tab title={t('studio.characters')} aria-label={t('studio.characters')}
          aria-expanded={activeDrawer === 'characters'} aria-controls={`${studioId}-pane`} onMouseDown={keepComposerFocus} onClick={() => openDrawer('characters')}>
          <UsersRound size={14} /><span>{t('studio.characters')}</span>
        </button>
        <button type="button" className="studio-rail-button" data-studio-open-history
          aria-label={t('studio.history')} title={t('studio.history')} aria-expanded={activeDrawer === 'history'}
          aria-controls={`${studioId}-pane`} onMouseDown={keepComposerFocus} onClick={() => openDrawer('history')}>
          <MessageSquare size={14} aria-hidden="true" /><span>{t('studio.history')}</span>
        </button>
      </nav>

      {bookModeLocked && <div id={busyPagesId} className="studio-busy-pages" data-studio-busy-pages>
        <span role="status" className="sr-only">{t('studio.conversationMode.locked')}</span>
        {busyPages.map(task => <button key={task.page.id} type="button" className="studio-busy-page"
          data-studio-busy-page={task.page.id} data-status={task.status} onClick={() => openBusyPage(task)}>
          {t('studio.conversationMode.pageStatus', { page: describeStudioPage(t, task.page), status: t(`studio.conversationMode.${task.status}`) })}
        </button>)}
      </div>}

      <div className="studio-pane" id={`${studioId}-pane`}>
        {paneHeading && <header className="studio-pane-heading">
          <h3>{paneHeading}</h3>
        </header>}
        {activeDrawer === 'history' && !loadingPageChat && chat.archive && <StudioConversationHistory archive={chat.archive} canChange={canNewConversation}
          create={newConversation} select={selectConversation} retry={retryConversation} />}
        <div className={`studio-drawer-body${activeDrawer === 'proposal' ? ' studio-drawer-body--proposal'
          : activeDrawer === 'script' ? ' studio-drawer-body--script' : ''}`} ref={drawerBody}
          onScroll={({ currentTarget }) => {
            if (activeDrawer !== 'history' || !panelActive) return;
            const { scrollTop, scrollHeight, clientHeight } = currentTarget;
            historyScroll.current.top = scrollTop;
            historyScroll.current.follow = scrollHeight - clientHeight - scrollTop < 32;
          }}>
          {activeDrawer === 'source' && (
            <StudioManuscriptPanel source={source} filename={materials.draft?.filename} loading={materials.loading}
              attached={Boolean(attachedSource)} attachSource={() => materials.attachSource(source)}
              canSend={ready && !chat.phase} canPaginate={canPaginate} setSource={materials.setSource} chooseSource={chooseSource}
              paginate={() => focusPagination()} editAsScript={() => props.onStageScriptDraft(source)} />
          )}
          <div className="studio-script-panel" data-studio-script-panel hidden={activeDrawer !== 'script'}>
            <div className="studio-actions studio-script-actions">
              {props.enabled && <button type="button" className="studio-button studio-button--primary" data-studio-polish-script
                disabled={!actualScript.trim()} onClick={() => focusPrompt({ kind: 'script' }, t('studio.polishScriptPrompt'), undefined, true)}>
                <Sparkles size={14} aria-hidden="true" />{t('studio.polishScriptInChat')}
              </button>}
              <button type="button" className="studio-button" data-studio-open-manuscript onClick={() => openDrawer('source', 'manuscript')}>
                <FileText size={14} aria-hidden="true" />{t('studio.manuscript')}
              </button>
              {chat.proposal && <button type="button" className="studio-button" data-studio-open-proposal
                onClick={() => openDrawer('proposal')}>{t('studio.previewPages')}</button>}
            </div>
            {props.scriptPanel}
          </div>
          <div hidden={activeDrawer !== 'style'}>
            <StudioStylePanel assets={assets} style={context.style} references={references} presetSample={board.preset_style_sample} materials={materials} ready={ready}
              detachPresetSample={board.preset_style_sample ? () => { applyLocal({ type: 'materials', detachPresetSample: true }, project.last_modified); } : undefined}
              draftRef={styleDraft}
              tools={<StudioStyleTools tools={styleTools} assets={assets} style={context.style} references={references} materials={materials}
                models={models} drawingReady={drawingReady} visible={panelActive && activeDrawer === 'style'} hasStyleDraft={() => Boolean(styleDraft.current?.())} />}
              requestDesign={() => focusPrompt({ kind: 'style' }, t('studio.generateStylePrompt'))}
              usePageArt={canAttachPageArt && currentPage ? () => focusPrompt({ kind: 'style' },
                t('studio.usePageStylePrompt', { page: describeStudioPage(t, currentPage) })) : undefined}
              candidates={chat.styleDesign.candidates} adopt={chat.styleDesign.adopt} discard={chat.styleDesign.discard}
              save={(style, base) => getProps().context().style === base && applyLocal({ type: 'style', style })} />
          </div>
          <div hidden={activeDrawer !== 'characters'}>
            <StudioCharactersPanel assets={assets} characters={characters} active={panelActive && activeDrawer === 'characters'} materials={materials}
              candidates={chat.characterDesign.candidates} adopt={chat.characterDesign.adopt} discard={chat.characterDesign.discard}
              canExtract={ready && Boolean(page?.hasImage)} canDesign={ready} requestDesign={requestCharacterDesign}
              save={next => applyLocal({ type: 'materials', characters: next }, project.last_modified)} />
          </div>
          <div data-studio-page-panel hidden={activeDrawer !== 'story'}>
            <StudioStoryboardPanel context={context} page={currentPage}
              artworkFirst={Boolean(currentPage?.hasImage || currentPageHasBaseline || visibleArtJob)}
              pageSource={currentPage && project.visible_images[currentPage.index]} showPageSelector={props.showPageSelector}
              selectPage={props.selectPageId} onEditCaption={props.onEditCaption}
              sceneDraftRef={sceneDraft} getSceneDraft={getSceneDraft}
              saveScene={(pageId, scene, base) => getProps().context().pages.find(page => page.id === pageId)?.scene === base
                && applyLocal({ type: 'edit', pageId, scene })}>
              {page && (page.composed || imageRegions?.some(region => pageJobs.some(job => job.region?.id === region.id)) ? imageRegions?.map(region =>
                <PageIllustrations key={`${page.id}/${region.id}`} assets={assets} page={page} region={region} artwork={region.source}
                  {...manualArtworkActions(page.id, page.composed ? region.id : undefined)}
                  jobs={pageJobs.filter(job => job.region?.id === region.id)}
                  queue={queue} ready={drawingReady} busy={regionBusy(region.id)} selectedBaseId={baseJob?.id}
                  sceneDraftControl={getSceneDraft(page.id, region.id)}
                  notificationPreview={visibleNotificationPreview?.regionId === region.id ? visibleNotificationPreview : undefined}
                  onFinishNotificationPreview={finishNotificationPreview}
                  focusFeedback={(base, draft) => choosePageBasis(page, base, region, draft)}
                  draw={(base, draft, autoRefine) => drawPage(base, region.id, draft, autoRefine)}
                  saveScene={(value, base) => saveRegionScene(page.id, region.id, value, base)}
                  selectRegion={() => props.onSelectRegion?.(page.id, region.id)} />)
              : <PageIllustrations key={page.id} assets={assets} page={page} artwork={artwork} jobs={pageJobs.filter(job => !job.region)}
                {...manualArtworkActions(page.id)}
                queue={queue} ready={drawingReady} busy={regionBusy()} selectedBaseId={baseJob?.id}
                sceneDraftControl={getSceneDraft(page.id)}
                notificationPreview={visibleNotificationPreview?.regionId === undefined ? visibleNotificationPreview : undefined}
                onFinishNotificationPreview={finishNotificationPreview}
                focusFeedback={base => choosePageBasis(page, base)} draw={(base, draft, autoRefine) => drawPage(base, undefined, draft, autoRefine)} />)}
            </StudioStoryboardPanel>
            <UnavailableIllustrations jobs={queue.unavailableJobs} dismiss={queue.dismiss}
              openPage={pageId => revealTarget({ kind: 'page', id: pageId }, context.language)} />
          </div>
          {activeDrawer === 'history' && !loadingPageChat && <StudioHistory assets={assets} turns={chat.turns} phase={chat.phase} canRespond={props.enabled && chat.conversationReady && !chat.phase && !materials.loading}
            retry={retryTurn} retryLabel={retryLabel} action={resultAction} targetLabel={targetLabel}
            attachmentNames={materials.referenceNames} reuseAttachment={materials.reuseAttachment}
            open={openResult} latestClarificationId={latestClarification?.id} clarificationOpen={clarificationVisible}
            clarificationId={clarificationId} canAnswerClarification={canAnswerClarification} reopenClarification={reopenClarification}
            language={context.language} />}
          {activeDrawer === 'proposal' && !loadingPageChat && chat.proposal && <StudioPaginationPanel proposal={chat.proposal} stale={proposalStale}
            error={chat.proposalError} change={chat.changeProposal}
            confirm={() => { void chat.confirmProposal().then(applied => {
              if (applied) {
                if (chat.proposal?.source) materials.detachSource(chat.proposal.source);
                openDrawer('story');
              }
            }); }}
            revise={ready && !chat.phase && canPaginate ? () => focusPagination(true) : undefined}
            dismiss={() => { chat.dismissProposal(); openDrawer('source'); }} />}
        </div>
      </div>

      <div className="studio-composer-area">
        {(queue.notice || queue.paused) && <div className="studio-notice studio-illustration-notice" data-studio-queue-notice>
          <div>
            {queue.paused && <p role="status">{t('studio.drawingPaused')}</p>}
            {queue.notice && <p className={queue.noticeSuccess ? 'studio-help' : 'studio-error-text'}
              role={queue.noticeSuccess ? 'status' : 'alert'}>{queue.notice}</p>}
          </div>
          {queue.paused && <button type="button" className="studio-button" data-studio-resume-book-illustration
            disabled={!drawingReady} onClick={() => queue.resume()}>{t('studio.resumeDrawingForBook')}</button>}
        </div>}
        {activeDrawer !== 'history' && !loadingPageChat && chat.archive && (chat.archive.loadError || chat.archive.saveError || chat.archive.migrationWarning) && <div className="studio-notice" role="alert"
          data-studio-conversation-error>
          <span>{chat.archive.loadError || chat.archive.saveError ? t(chat.archive.loadError ? 'studio.loadConversationFailed' : 'studio.saveConversationFailed',
            { error: localizeAppError(chat.archive.loadError || chat.archive.saveError) }) : localizeAppError(chat.archive.migrationWarning)}</span>
          <button type="button" className="studio-button" onClick={() => openDrawer('history')}>{t('studio.history')}</button>
        </div>}
        {(notificationUnavailable || error || materials.error) && <div className="studio-notice" role="alert"
          data-studio-notification-unavailable={notificationUnavailable || undefined}>
          <span>{notificationUnavailable ? t('studio.illustrationNotifications.unavailable') : error || materials.error}</span>
          <button type="button" className="studio-icon-button" aria-label={t('studio.dismiss')} onClick={() => {
            if (notificationUnavailable) setNotificationUnavailable(false);
            else { setError(''); materials.dismissError(); }
          }}><X size={14} /></button>
        </div>}
        {materials.loading && <p className="studio-live-status" role="status">{t('studio.importing')}</p>}
        {backgroundChats > 0 && !bookModeLocked && <p className="studio-background-chats studio-help" role="status">
          {t('studio.backgroundConversations', { count: backgroundChats })}
        </p>}
        {loadingPageChat && <p className="studio-background-chats studio-help" role="status">
          {t(noPageChat ? 'studio.conversationMode.selectPage' : 'studio.loadingConversation')}
        </p>}
        {props.enabled && !noPageChat ? (
          <>
            {!modelReady && !providerCatalog.loading && <div className="studio-notice" role="status"><span>{providerCatalog.error
              ? t('studio.modelFailed', { provider: t(`ai.runtimeNames.${provider}`), error: localizeAppError(providerCatalog.error) })
              : t('studio.modelUnavailable', { model: studioModelName(models.catalog, selection) || t(`ai.runtimeNames.${provider}`) })}</span>
              <button type="button" data-studio-connect className="studio-button" onClick={props.onSettings}>
                <Settings size={14} aria-hidden="true" />{t('studio.settings')}
              </button></div>}
            {activeDrawer !== 'history' && !loadingPageChat && !chat.phase && lastTurn && <StudioRecentResult turn={lastTurn} action={resultAction(lastTurn)}
              canRespond={props.enabled && chat.conversationReady && !materials.loading} retry={retryTurn} retryLabel={retryLabel} targetLabel={targetLabel}
              open={openResult} latestClarificationId={latestClarification?.id} clarificationOpen={clarificationVisible}
              clarificationId={clarificationId} canAnswerClarification={canAnswerClarification} reopenClarification={reopenClarification}
              language={context.language} />}
            <form className="studio-composer" onSubmit={submit} onKeyDown={event => {
              if (event.key !== 'Escape' || !dictation.state || isCompositionShortcutEvent(event.nativeEvent)) return;
              event.preventDefault();
              event.stopPropagation();
              dictation.cancel();
              textarea.current?.focus({ preventScroll: true });
            }}>
              <StudioComposerMaterials assets={assets} source={sourceChip} attachments={materials.attachments} materials={materials}
                viewManuscript={() => openDrawer('source', 'manuscript')} detachManuscript={() => materials.detachSource()} />
              <div className="studio-composer-target" data-studio-feedback-target={feedback ? '' : undefined}>
                <div className="studio-target-chip" data-pinned={Boolean(target)}>
                  <button type="button" data-studio-target-trigger data-studio-target-kind={target?.target.kind ?? (pageScope ? 'page' : 'auto')}
                    aria-label={target ? t('studio.changeTarget', { name: liveTargetLabel ?? target.label }) : t('studio.chooseTarget')}
                    title={target ? t('studio.changeTarget', { name: liveTargetLabel ?? target.label }) : t('studio.chooseTarget')}
                    aria-haspopup="listbox" aria-expanded={Boolean(picker)} aria-controls={picker ? `${studioId}-targets` : undefined}
                    onClick={() => {
                      setPicker(picker ? null : { mention: null,
                        highlighted: target ? Math.max(0, options.findIndex(option => studioTargetKey(option.target) === studioTargetKey(target.target))) : 0 });
                      setAttachmentMenu(false);
                      textarea.current?.focus({ preventScroll: true });
                    }}><AtSign size={13} aria-hidden="true" /><span>{target ? liveTargetLabel ?? target.label : t(pageScope ? 'studio.thisPage' : 'studio.automaticTarget')}</span></button>
                  {target && <button type="button" className="studio-target-remove" aria-label={t('studio.removeTarget')} title={t('studio.removeTarget')}
                    data-studio-remove-target onClick={clearTarget}><X size={12} aria-hidden="true" /></button>}
                </div>
                {feedback ? <span className="studio-context" id={`${studioId}-composer-context`}>
                  {t('studio.imageFeedbackBase', { version: candidate ? t('studio.candidateVersion', { number: candidate.variant })
                    : t((pinnedRegion ? pinnedRegion.hasImage : pinnedPage?.hasImage) ? 'studio.before'
                      : feedbackBaseline ? 'studio.illustrationBaseline.label' : 'studio.scene') })}
                </span> : !target && currentPage && <span className="studio-context" data-studio-selected-page-context
                  id={`${studioId}-composer-context`} title={t('studio.selectedPageContext', { name: describeStudioPage(t, currentPage) })}>
                  <span className="sr-only">{t('studio.selectedPageContext', { name: describeStudioPage(t, currentPage) })}</span>
                  <span aria-hidden="true">{describeStudioPage(t, currentPage)}{currentRegion && <span data-studio-selected-region-context={currentRegion.id}> · {regionLabel(currentRegion, t)}</span>}
                    <span className="studio-context-language"> · {context.language}</span></span>
                </span>}
                {feedback?.maxAttempts !== undefined && <AutoRefinementControl mode="reviewed" limit={feedback.maxAttempts}
                  onLimitChange={maxAttempts => setTarget(current => current?.feedback ? { ...current, feedback: { ...current.feedback, maxAttempts } } : current)} />}
              </div>
              {targetWarning && <div className="studio-target-warning" id={`${studioId}-target-warning`} role="status">
                <p className="studio-error-text">{targetWarning}</p>
                {(basisChanged || (candidate && !baseJob)) && pinnedPage && liveTargetLabel && feedback?.language === context.language && <button type="button"
                  className="studio-turn-action" onClick={() => choosePageBasis(pinnedPage, undefined, pinnedRegion || undefined)}>{t('studio.useLatestPageBasis')}</button>}
              </div>}
              <div className="studio-composer-main">
                <textarea ref={textarea} rows={1} value={message} onChange={event => {
                  const value = event.currentTarget.value;
                  const input = event.nativeEvent;
                  composerSources.current.set(scopeKey, updateStudioComposerSource(readComposerSource(), value, input instanceof InputEvent ? input : undefined));
                  setMessage(value);
                  if (!composing.current) syncMention(event.currentTarget);
                }} onKeyDown={onComposerKeyDown} onPointerDown={() => { if (picker?.mention) setPicker(null); }}
                  onCompositionStart={() => { composing.current = true; setPicker(null); }}
                  onCompositionEnd={event => { composing.current = false; syncMention(event.currentTarget); }}
                  data-studio-composer-input data-studio-refinement={feedback ? '' : undefined} aria-label={composerLabel}
                  aria-autocomplete={picker ? 'list' : undefined} aria-controls={picker ? `${studioId}-targets` : undefined}
                  aria-activedescendant={highlighted >= 0 ? `${studioId}-targets-${highlighted}` : undefined}
                  aria-describedby={[((!target && currentPage) || feedback) ? `${studioId}-composer-context` : '',
                    targetWarning ? `${studioId}-target-warning` : ''].filter(Boolean).join(' ') || undefined}
                  aria-keyshortcuts={shortcutAria(shortcuts, 'focusConversation')} maxLength={composerLimit} placeholder={composerPlaceholder} />
              </div>
              {dictation.state && <div className="studio-dictation-status" data-studio-dictation-status={dictation.state.phase}>
                <div>
                  <span className="studio-live-status" role="status">{t(`studio.dictation.${dictation.state.phase}`, { source: dictationSource })}</span>
                  {dictation.state.preview && <p>{dictation.state.preview}</p>}
                </div>
                <button type="button" className="studio-icon-button" aria-label={t('studio.dictation.cancel')}
                  title={t('studio.dictation.cancel')} onClick={() => { dictation.cancel(); textarea.current?.focus({ preventScroll: true }); }}>
                  <X size={14} aria-hidden="true" />
                </button>
              </div>}
              {picker && <StudioTargetPicker id={`${studioId}-targets`} options={matches} highlighted={highlighted} select={pickTarget}
                highlight={index => setPicker(current => current && current.highlighted !== index ? { ...current, highlighted: index } : current)} />}
              {!loadingPageChat && chat.phase && <div className="studio-composer-status"
                data-studio-page-feedback-status={currentTurn?.intent.target?.kind === 'page' ? 'pending' : undefined}
                data-studio-character-design-phase={chat.phase === 'drawing-character' ? 'drawing' : undefined}
                data-studio-style-design-phase={chat.phase === 'drawing-style' ? 'drawing' : undefined}>
                <span className="studio-live-status" role="status"><span className="studio-spinner" aria-hidden="true" />
                  {t(studioChatProgressKey(chat.phase), { name: currentTurn?.characterDesign?.name ?? '', provider: currentTurn?.selection?.provider === 'agy' ? currentTurn.modelLabel || currentTurn.selection.model : t('studio.codex') })}</span>
                {chat.followupStatus && <span className="studio-followup-status" role="status">
                  {t(chat.followupStatus === 'accepted' ? 'studio.followupAccepted' : 'studio.followupQueued')}
                </span>}
                {currentTurn && <StudioElapsedTime key={currentTurn.id} startedAt={currentTurn.startedAt} />}
              </div>}
              <div className="studio-composer-footer">
                <div className="studio-composer-context">
                  <div className="studio-attachments" data-studio-attachments onKeyDown={event => {
                    if (event.key !== 'Escape' || !attachmentMenu) return;
                    event.preventDefault();
                    event.stopPropagation();
                    setAttachmentMenu(false);
                    attachButton.current?.focus();
                  }}>
                    <button ref={attachButton} type="button" className="studio-icon-button studio-attach-button" onClick={() => { setPicker(null); setAttachmentMenu(current => !current); }}
                      aria-expanded={attachmentMenu} aria-controls={attachmentMenu ? `${studioId}-attachments` : undefined}
                      aria-label={t('studio.add')} title={t('studio.add')}><Plus size={20} /></button>
                    {attachmentMenu && <div className="studio-attachment-menu" id={`${studioId}-attachments`}>
                      <button type="button" className="studio-rail-button" data-studio-attach-images disabled={materials.loading || attachmentsFull}
                        onClick={() => addDraftMaterial(materials.chooseAttachments)}><ImagePlus size={15} />{t('studio.attachImages')}</button>
                      <button type="button" className="studio-rail-button" data-studio-paste-image disabled={materials.loading || attachmentsFull}
                        onClick={() => addDraftMaterial(materials.pasteAttachment)}><ImageIcon size={15} />{t('studio.pasteAttachment')}</button>
                      {canAttachPageArt && currentPage && <button type="button" className="studio-rail-button" data-studio-attach-page-image
                        disabled={materials.loading || attachmentsFull} onClick={() => addDraftMaterial(() => materials.attachPageArt(currentPage.id))}>
                        <BookOpen size={15} />{t('studio.attachPageArt')}
                      </button>}
                      <button type="button" className="studio-rail-button" onClick={() => openDrawer('source', 'manuscript')}><Clipboard size={15} />{t('studio.pasteManuscript')}</button>
                      <button type="button" className="studio-rail-button" onClick={chooseSource}><FileText size={15} />{t('studio.openManuscript')}</button>
                    </div>}
                  </div>
                </div>
                <StudioModelPicker models={models} selection={selection} panelActive={panelActive} completedTurn={completedQuotaTurn}
                  onSelectionChange={() => setPolishOverride(null)} onOpen={() => { setPicker(null); setAttachmentMenu(false); }} />
                <div className="studio-composer-controls">
                  {voiceAvailable && <button type="button" className="studio-icon-button studio-dictation-button"
                    data-studio-dictation data-recording={dictation.state?.phase === 'listening'}
                    disabled={!voiceScope || (dictation.state !== null && dictation.state.phase !== 'listening')}
                    aria-label={dictationLabel} title={dictationLabel} onClick={() => {
                      if (dictation.state) { dictation.stop(); return; }
                      closeStudioMenus();
                      setError('');
                      void dictation.start();
                    }}>
                    {dictation.state?.phase === 'listening' ? <Square size={12} fill="currentColor" aria-hidden="true" />
                      : <Mic size={17} aria-hidden="true" />}
                  </button>}
                  {!loadingPageChat && chat.phase && <button type="button" className={addingInstructions ? 'studio-icon-button' : 'studio-send'}
                    onClick={chat.stop} aria-label={t('studio.stop')} title={t('studio.stop')}><Square size={12} fill="currentColor" /></button>}
                  {(!chat.phase || loadingPageChat || addingInstructions) && <button ref={sendButton} type="submit" className="studio-send"
                    data-studio-refinement-submit={!addingInstructions && feedback ? '' : undefined}
                    disabled={addingInstructions ? !canAppend : !canSend} aria-label={sendLabel}
                    aria-keyshortcuts={shortcutAria(shortcuts, 'sendMessage')} title={shortcutTitle(sendLabel, shortcuts, 'sendMessage')}>
                    <ArrowUp size={19} aria-hidden="true" />
                  </button>}
                </div>
              </div>
            </form>
          </>
        ) : !props.enabled ? (
          <>
            <StudioComposerMaterials assets={assets} source={sourceChip} attachments={materials.attachments} materials={materials}
              viewManuscript={() => openDrawer('source', 'manuscript')} detachManuscript={() => materials.detachSource()} />
            <div className="studio-actions">
              <button type="button" className="studio-button" onClick={() => openDrawer('source', 'manuscript')}><Clipboard size={15} />{t('studio.pasteManuscript')}</button>
            </div>
          </>
        ) : null}
      </div>
      {latestClarification && <StudioClarification key={latestClarification.id} id={clarificationId}
        turn={latestClarification} targetLabel={value => !pageScope || studioTargetPageId(value) === pageScope ? targetLabel(value) : undefined}
        visible={clarificationVisible} canRespond={canAnswerClarification}
        answer={clarificationDrafts.get(latestClarification.id) ?? ''}
        onAnswerChange={answer => setClarificationAnswer(latestClarification.id, answer)}
        onStop={pageScope ? () => {
          chat.stopClarification(latestClarification.id);
          setClarificationAnswer(latestClarification.id, '');
          textarea.current?.focus({ preventScroll: true });
        } : undefined}
        recovering={needsLatestFeedback(latestClarification)}
        focusRequest={clarificationFocus?.id === latestClarification.id ? clarificationFocus.request : 0}
        choose={choice => chooseClarification(latestClarification, choice)} dismiss={() => {
          setDismissedClarification(latestClarification.id);
          setClarificationFocus(null);
        }} />}
    </section>
  );
}
