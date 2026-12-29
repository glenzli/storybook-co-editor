import { invoke } from '@tauri-apps/api/core';
import { isProjectRecord, sameProjectValue } from '../../project/history';
import { isStudioAttachments, type StudioTarget } from '../../storyboard/contract';
import type { CodexStudioSelection, StudioModelSelection } from './studioModels';
import { readStudioUsage } from './studioUsage';
import type { EditorExecutionReceipt, StudioIllustrationOutcome, StudioTurn } from './useStudioChat';

export interface StudioConversationSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  turnCount: number;
  pageId?: string;
}

interface ConversationList {
  activeId: string | null;
  conversations: StudioConversationSummary[];
  warning?: string;
  unavailableCount?: number;
}

interface ConversationSnapshot {
  summary: StudioConversationSummary;
  turns: unknown[];
  receipt: unknown;
  nativeHistory?: { completedExchanges: number; entries: unknown[] };
  availableAttachments?: string[];
  warning?: string;
}

interface ConversationPayload {
  turns: ReturnType<typeof archiveTurn>[];
  receipt: EditorExecutionReceipt | null;
}

export interface RestoredStudioConversation {
  summary: StudioConversationSummary;
  turns: StudioTurn[];
  receipt: EditorExecutionReceipt | null;
}

export const CONVERSATION_STORAGE_ERROR = 'STORYBOARD_CONVERSATION_STORAGE_FAILED';
const MIGRATION_WARNING = 'STORYBOARD_CONVERSATION_MIGRATION_PENDING';
const INVALID_ARCHIVE = 'STORYBOARD_CONVERSATION_INVALID';
type ConversationInvoke = typeof invoke;

const statuses: StudioTurn['status'][] = ['pending', 'applied', 'stopped', 'failed', 'review', 'replied', 'clarify'];
const receiptStatuses: EditorExecutionReceipt['status'][] = ['applied', 'review', 'queued', 'clarify', 'replied', 'failed', 'stopped', 'declined'];
const string = (value: unknown) => typeof value === 'string' ? value : undefined;
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const decision = (value: unknown): 'adopted' | 'discarded' | undefined =>
  value === 'adopted' || value === 'discarded' ? value : undefined;

function readTarget(value: unknown): StudioTarget | undefined {
  if (!isProjectRecord(value)) return;
  const id = string(value.id);
  if (value.kind === 'style' || value.kind === 'script') return { kind: value.kind };
  if (id && (value.kind === 'page' || value.kind === 'character')) return { kind: value.kind, id };
  if (id && value.kind === 'region' && typeof value.pageId === 'string') return { kind: 'region', id, pageId: value.pageId };
}

function readSelection(value: unknown): StudioModelSelection | undefined {
  if (!isProjectRecord(value) || typeof value.model !== 'string' || !value.model) return;
  if (value.provider !== undefined && value.provider !== 'codex' && value.provider !== 'agy') return;
  return { model: value.model, provider: value.provider, effort: string(value.effort) };
}

function readImageSelection(value: unknown): CodexStudioSelection | undefined {
  const selection = readSelection(value);
  if (selection && selection.provider !== 'agy') return { ...selection, provider: selection.provider };
}

function archiveTurn(turn: StudioTurn) {
  const { id, startedAt, status, intent, selection, imageSelection, modelLabel, usage, external,
    requestRevision, requestPageId, requestRegionId, pageId, page, language, reply, target, revealTarget,
    clarification, targetChoices, clarificationAnswered, error, enqueued, illustrationPageId, illustrationOutcome,
    characterExtraction, characterDesign, styleDesign, paginationDecision, archiveInterrupted } = turn;
  // The archive retains historical descriptions, not executable or transient state.
  return { id, startedAt, status, intent: { message: intent.message, userLabel: intent.userLabel,
    target: intent.target, attachments: intent.attachments }, selection, imageSelection, modelLabel, usage, external,
    requestRevision, requestPageId, requestRegionId, pageId, page, language, reply, target, revealTarget,
    clarification, targetChoices, clarificationAnswered, error, enqueued, illustrationPageId,
    illustrationOutcome: readIllustrationOutcome(illustrationOutcome),
    characterExtraction, characterDesign, styleDesign, paginationDecision, archiveInterrupted,
    retryRestricted: Boolean(turn.retryRestricted || intent.source !== undefined || intent.proposal
      || intent.pageFeedback?.candidateId || intent.pageFeedback?.candidateImage || intent.pageFeedback?.draftScene) || undefined };
}

function readIllustrationOutcome(value: unknown): StudioIllustrationOutcome | undefined {
  if (!isProjectRecord(value) || !['queued', 'review', 'applied', 'declined', 'failed'].includes(String(value.status))) return;
  const queued = count(value.queued), review = count(value.review), applied = count(value.applied), declined = count(value.declined), failed = count(value.failed);
  if (queued === undefined || review === undefined || applied === undefined || declined === undefined || failed === undefined) return;
  const retained = count(value.retained);
  return { status: value.status as StudioIllustrationOutcome['status'], queued, review, applied, declined, failed,
    ...(retained && { retained }), error: string(value.error) };
}

function readCharacterExtraction(value: unknown): StudioTurn['characterExtraction'] {
  if (!isProjectRecord(value)) return;
  const added = count(value.added), updated = count(value.updated), references = count(value.references),
    missingReferences = count(value.missingReferences), skipped = count(value.skipped);
  if (added === undefined || updated === undefined || references === undefined || missingReferences === undefined || skipped === undefined) return;
  return { added, updated, references, missingReferences, skipped };
}

function readClarification(value: unknown): StudioTurn['clarification'] {
  if (!isProjectRecord(value) || typeof value.question !== 'string') return;
  const options: NonNullable<StudioTurn['clarification']>['options'] = [];
  if (Array.isArray(value.options)) for (const option of value.options) {
    if (!isProjectRecord(option) || typeof option.label !== 'string' || typeof option.answer !== 'string') continue;
    if (option.kind === 'answer') options.push({ kind: 'answer', label: option.label, answer: option.answer, target: null });
    const target = readTarget(option.target);
    if (option.kind === 'target' && target) options.push({ kind: 'target', label: option.label, answer: option.answer, target });
  }
  return { question: value.question, options };
}

function readTurn(value: unknown, workspaceId: string, attachments: ReadonlySet<string>): StudioTurn {
  if (!isProjectRecord(value) || !isProjectRecord(value.intent) || typeof value.id !== 'string' || !value.id
    || typeof value.intent.message !== 'string' || typeof value.language !== 'string'
    || !statuses.includes(value.status as StudioTurn['status'])) throw new Error(INVALID_ARCHIVE);
  const files = isStudioAttachments(value.intent.attachments) ? value.intent.attachments : undefined;
  const status = value.status as StudioTurn['status'];
  const illustrationOutcome = readIllustrationOutcome(value.illustrationOutcome);
  const enqueued = count(value.enqueued);
  const archiveInterrupted = Boolean(value.archiveInterrupted || status === 'pending' || status === 'review'
    || status === 'clarify' && !value.clarificationAnswered || enqueued && (!illustrationOutcome || illustrationOutcome.queued || illustrationOutcome.review));
  const page = isProjectRecord(value.page) && typeof value.page.role === 'string' && typeof value.page.isBackCover === 'boolean'
    && (value.page.number === null || count(value.page.number) !== undefined)
    ? { role: value.page.role, number: value.page.number, isBackCover: value.page.isBackCover } as StudioTurn['page'] : undefined;
  const characterDesign = isProjectRecord(value.characterDesign) && typeof value.characterDesign.name === 'string'
    ? { name: value.characterDesign.name, decision: decision(value.characterDesign.decision) } : undefined;
  const styleDesign = isProjectRecord(value.styleDesign) ? { decision: decision(value.styleDesign.decision) } : undefined;
  return { id: value.id, startedAt: typeof value.startedAt === 'number' ? value.startedAt : 0,
    status: status === 'pending' ? 'stopped' : status,
    intent: { message: value.intent.message, userLabel: string(value.intent.userLabel), target: readTarget(value.intent.target), attachments: files },
    selection: readSelection(value.selection), imageSelection: readImageSelection(value.imageSelection), modelLabel: string(value.modelLabel),
    usage: readStudioUsage(value.usage), external: value.external === true || undefined, workspaceId,
    requestRevision: string(value.requestRevision), requestPageId: value.requestPageId === null ? null : string(value.requestPageId),
    requestRegionId: value.requestRegionId === null ? null : string(value.requestRegionId), pageId: string(value.pageId) ?? null,
    page, language: value.language, reply: string(value.reply), target: readTarget(value.target), revealTarget: readTarget(value.revealTarget),
    clarification: readClarification(value.clarification), clarificationAnswered: value.clarificationAnswered === true || undefined,
    targetChoices: Array.isArray(value.targetChoices) ? value.targetChoices.flatMap(item => readTarget(item) ?? []) : undefined,
    error: string(value.error), enqueued, illustrationPageId: string(value.illustrationPageId), illustrationOutcome,
    characterExtraction: readCharacterExtraction(value.characterExtraction), characterDesign, styleDesign,
    paginationDecision: decision(value.paginationDecision),
    archiveInterrupted: archiveInterrupted || undefined, restored: true,
    retryRestricted: Boolean(value.retryRestricted || value.intent.source !== undefined || value.intent.proposal || value.intent.pageFeedback) || undefined,
    unavailableAttachments: files?.filter(filename => !attachments.has(filename)) };
}

function readReceipt(value: unknown, id: string): EditorExecutionReceipt | null {
  if (value == null) return null;
  if (!isProjectRecord(value) || value.threadId !== id || typeof value.requestId !== 'string' || typeof value.projectRevision !== 'string'
    || typeof value.changed !== 'boolean' || count(value.queued) === undefined
    || !receiptStatuses.includes(value.status as EditorExecutionReceipt['status'])) throw new Error(INVALID_ARCHIVE);
  const status = value.status as EditorExecutionReceipt['status'];
  // Replay may refer to the historical review, but its temporary state is gone.
  const interrupted = status === 'review' || status === 'queued' || status === 'clarify';
  return { threadId: id, requestId: value.requestId, status: interrupted ? 'stopped' : status,
    projectRevision: value.projectRevision, changed: value.changed, queued: interrupted ? 0 : value.queued as number,
    target: readTarget(value.target), error: string(value.error) };
}

function readSummary(value: unknown): StudioConversationSummary {
  if (!isProjectRecord(value) || typeof value.id !== 'string' || !value.id || typeof value.title !== 'string'
    || count(value.createdAt) === undefined || count(value.updatedAt) === undefined || count(value.turnCount) === undefined
    || value.pageId !== undefined && (typeof value.pageId !== 'string' || !value.pageId)) {
    throw new Error(INVALID_ARCHIVE);
  }
  return { id: value.id, title: value.title, createdAt: value.createdAt as number, updatedAt: value.updatedAt as number, turnCount: value.turnCount as number,
    ...(typeof value.pageId === 'string' && { pageId: value.pageId }) };
}

export function restoreStudioConversation(snapshot: ConversationSnapshot, workspaceId: string, language: string): RestoredStudioConversation {
  const summary = readSummary(snapshot.summary);
  if (!Array.isArray(snapshot.turns)) throw new Error(INVALID_ARCHIVE);
  const available = new Set(snapshot.availableAttachments ?? []);
  const turns = snapshot.turns.map(value => readTurn(value, workspaceId, available));
  const known = new Map(turns.map(turn => [turn.id, turn]));
  if (known.size !== turns.length) throw new Error(INVALID_ARCHIVE);
  // Native exchanges commit before any action is exposed. An interrupted UI can
  // have a native reply but no final local turn update. Recover its wording and
  // usage without replaying the plan or assuming its actions were applied.
  if (Array.isArray(snapshot.nativeHistory?.entries)) for (const entry of snapshot.nativeHistory.entries) {
    if (!isProjectRecord(entry) || typeof entry.requestId !== 'string' || !entry.requestId || typeof entry.user !== 'string') continue;
    const existing = known.get(entry.requestId);
    const reply = string(entry.assistant);
    const usage = readStudioUsage(entry.usage);
    if (existing) {
      if (!existing.reply && reply) existing.reply = reply;
      if (!existing.usage && usage) existing.usage = usage;
      continue;
    }
    const files = isStudioAttachments(entry.attachmentFilenames) ? entry.attachmentFilenames : undefined;
    const target = readTarget(entry.target);
    const turn: StudioTurn = { id: entry.requestId, startedAt: 0, workspaceId, language,
      intent: { message: entry.user, target, attachments: files }, status: 'stopped', target, pageId: null, reply, usage,
      selection: readSelection(entry), archiveInterrupted: true, restored: true, retryRestricted: true,
      unavailableAttachments: files?.filter(filename => !available.has(filename)) };
    turns.push(turn);
    known.set(turn.id, turn);
  }
  return { summary, turns, receipt: readReceipt(snapshot.receipt, summary.id) };
}

type ConversationOperation = { kind: 'initial' } | { kind: 'create' } | { kind: 'open'; id: string };

export interface StudioConversationArchiveState {
  summary: StudioConversationSummary | null;
  conversations: StudioConversationSummary[];
  busy: boolean;
  leaving: boolean;
  loadError: string | null;
  saveError: string | null;
  warning: string | null;
  migrationWarning: string | null;
  unavailableCount: number;
}

const errorCode = (error: unknown) => error instanceof Error ? error.message : String(error);

// One writer per mounted conversation scope. Snapshots waiting for disk are coalesced, and a
// failed save remains pending for retry/flush. The transport always receives the
// workspace and conversation that owned the update.
export class StudioConversationArchive {
  private state: StudioConversationArchiveState = { summary: null, conversations: [], busy: false, leaving: false,
    loadError: null, saveError: null, warning: null, migrationWarning: null, unavailableCount: 0 };
  private listeners = new Set<() => void>();
  private saved: unknown;
  private pending: ConversationPayload | null = null;
  private writer: Promise<boolean> | null = null;
  private activation: Promise<boolean> | null = null;
  private lastOperation: ConversationOperation = { kind: 'initial' };
  private listWarning: string | null = null;

  constructor(readonly workspaceId: string, private transport: ConversationInvoke = invoke, readonly pageId?: string) {}

  private get scope() { return { workspaceId: this.workspaceId, ...(this.pageId && { pageId: this.pageId }) }; }

  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  get canChat() { return Boolean(this.state.summary && !this.state.busy && !this.state.leaving && !this.state.loadError); }

  setLeaving(leaving: boolean) { this.publish({ leaving }); }
  setWarning(warning: string | null) {
    if (warning === null || warning.split('|', 1)[0] === MIGRATION_WARNING) this.publish({ migrationWarning: warning });
    else this.publish({ warning });
  }
  async retryMigration() {
    if (this.state.busy || this.state.leaving) return false;
    this.publish({ busy: true });
    try {
      const list = await this.transport<ConversationList>('list_storyboard_conversations', this.scope);
      this.updateList(list);
      return !this.state.migrationWarning;
    } catch (error) {
      this.publish({ migrationWarning: errorCode(error) });
      return false;
    } finally {
      this.publish({ busy: false });
    }
  }
  async waitForActivation() { await this.activation; }

  private publish(patch: Partial<StudioConversationArchiveState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private updateList(list: ConversationList) {
    if (!Array.isArray(list.conversations)) throw new Error(INVALID_ARCHIVE);
    const conversations = list.conversations.map(readSummary);
    if (conversations.some(summary => summary.pageId !== this.pageId)) throw new Error(INVALID_ARCHIVE);
    const warning = string(list.warning) ?? null;
    this.listWarning = warning?.split('|', 1)[0] === MIGRATION_WARNING ? null : warning;
    this.publish({ conversations, warning: this.listWarning, migrationWarning: this.listWarning === warning ? null : warning,
      unavailableCount: count(list.unavailableCount) ?? 0 });
    return conversations;
  }

  activate(operation: ConversationOperation, language: string, prepare: () => Promise<boolean>,
    restore: (conversation: RestoredStudioConversation) => void): Promise<boolean> {
    if (this.activation) return this.activation;
    if (this.state.leaving) return Promise.resolve(false);
    this.lastOperation = operation;
    this.publish({ busy: true, loadError: null });
    this.activation = Promise.resolve().then(async () => {
      try {
        if (!(await prepare())) return false;
        let snapshot: ConversationSnapshot;
        if (operation.kind === 'initial') {
          const list = await this.transport<ConversationList>('list_storyboard_conversations', this.scope);
          const conversations = this.updateList(list);
          const id = conversations.find(item => item.id === list.activeId)?.id ?? conversations[0]?.id;
          snapshot = id ? await this.transport<ConversationSnapshot>('open_storyboard_conversation', {
            ...this.scope, conversationId: id,
          }) : await this.transport<ConversationSnapshot>('create_storyboard_conversation', this.scope);
        } else if (operation.kind === 'open') {
          snapshot = await this.transport<ConversationSnapshot>('open_storyboard_conversation', { ...this.scope, conversationId: operation.id });
        } else snapshot = await this.transport<ConversationSnapshot>('create_storyboard_conversation', this.scope);
        const conversation = restoreStudioConversation(snapshot, this.workspaceId, language);
        if (conversation.summary.pageId !== this.pageId) throw new Error(INVALID_ARCHIVE);
        if (operation.kind === 'open' && conversation.summary.id !== operation.id) throw new Error(INVALID_ARCHIVE);
        this.saved = { turns: snapshot.turns, receipt: snapshot.receipt ?? null };
        this.pending = null;
        const warning = string(snapshot.warning);
        if (warning?.split('|', 1)[0] === MIGRATION_WARNING) this.setWarning(warning);
        this.publish({ summary: conversation.summary, saveError: null, conversations: this.withSummary(conversation.summary),
          warning: warning && warning.split('|', 1)[0] !== MIGRATION_WARNING ? warning : this.listWarning });
        restore(conversation);
        this.stage(conversation.turns, conversation.receipt);
        return true;
      } catch (error) {
        this.publish({ loadError: errorCode(error) });
        return false;
      } finally {
        this.activation = null;
        this.publish({ busy: false });
      }
    });
    return this.activation;
  }

  retryActivation(language: string, prepare: () => Promise<boolean>, restore: (conversation: RestoredStudioConversation) => void) {
    return this.activate(this.lastOperation, language, prepare, restore);
  }

  private withSummary(summary: StudioConversationSummary) {
    return [summary, ...this.state.conversations.filter(item => item.id !== summary.id)]
      .sort((left, right) => right.updatedAt - left.updatedAt);
  }

  stage(turns: StudioTurn[], receipt: EditorExecutionReceipt | null) {
    if (!this.state.summary) return;
    const data = { turns: turns.map(archiveTurn), receipt };
    if (sameProjectValue(data, this.pending ?? this.saved)) return;
    this.pending = data;
    void this.write();
  }

  flush(): Promise<boolean> { return this.write(); }

  private write(): Promise<boolean> {
    if (this.writer) return this.writer;
    if (!this.pending || !this.state.summary) return Promise.resolve(true);
    const conversationId = this.state.summary.id;
    this.writer = Promise.resolve().then(async () => {
      try {
        while (this.pending) {
          const data = this.pending;
          if (sameProjectValue(data, this.saved)) { this.pending = null; break; }
          const summary = readSummary(await this.transport<unknown>('save_storyboard_conversation', {
            workspaceId: this.workspaceId, conversationId, ...data,
          }));
          if (summary.id !== conversationId || summary.pageId !== this.pageId) throw new Error(INVALID_ARCHIVE);
          this.saved = data;
          if (this.pending === data) this.pending = null;
          this.publish({ summary, conversations: this.withSummary(summary), saveError: null });
        }
        return true;
      } catch (error) {
        this.publish({ saveError: errorCode(error) });
        return false;
      } finally {
        this.writer = null;
      }
    });
    return this.writer;
  }
}
