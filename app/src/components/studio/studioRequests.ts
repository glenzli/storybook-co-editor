import type { TFunction } from 'i18next';
import { parseScriptPages } from '../../editor/scriptPages';
import { getProjectLanguageTags } from '../../project/languages';
import { isProjectRecord } from '../../project/history';
import type { ProjectState } from '../../project/model';
import { canRepaginatePlaceholder, isBackCoverPage } from '../../project/pageSettings';
import { getPageComposition, requiresPageComposition } from '../../project/pageComposition';
import { getStoryboard, isStoryboardPageId, storyboardStyleReferences } from '../../project/storyboard';
import { getStudioFontOptions } from '../../utils/fonts';
import {
  getStudioImageRegion, isStudioAttachments, isStudioFontEditAllowed, isStudioImageFilename, isStudioPageEditScopeAllowed, isStudioSceneText, isStudioTarget, MAX_STUDIO_REFERENCES,
  parseStudioActions, validStudioAutoRefinePlan, validStudioRestylePlan, type IllustrationRestyle, type StudioAction, type StudioContext, type StudioPageContext, type StudioTarget,
} from '../../storyboard/contract';
import { readStudioUsage, type StudioTokenUsage } from './studioUsage';

export interface IllustrationUserInput {
  explicitUserInstructions?: string;
  explicitUserClarification?: string;
}

export type IllustrationRequest = Extract<StudioAction, { type: 'illustrate' }> & IllustrationUserInput & {
  proposedScene?: string; preparedSceneIsDraft?: boolean;
  attachments?: string[]; originRequestId?: string };

export function boundedExplicitUserInstructions(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 16_000 || !value.trim() || value.includes('\0') || /\p{Surrogate}/u.test(value)) return;
  return value;
}

export type StudioComposerSource = { kind: 'prefilled'; text: string }
  | { kind: 'user' | 'user-after-prefill' | 'unverified-after-prefill' };

export function updateStudioComposerSource(source: StudioComposerSource, value: string,
  input?: Pick<InputEvent, 'data' | 'inputType'>): StudioComposerSource {
  if (source.kind === 'user') return source;
  const restored = input?.inputType === 'historyUndo' || input?.inputType === 'historyRedo';
  if (!value || (!restored && input?.data === value)) return { kind: 'user-after-prefill' };
  if (restored || (source.kind === 'prefilled' && !value.startsWith(source.text))) return { kind: 'unverified-after-prefill' };
  return source;
}

export function studioComposerUserInstructions(message: string, source: StudioComposerSource): string | undefined {
  if (source.kind === 'unverified-after-prefill') return;
  if (source.kind === 'prefilled') {
    return message.startsWith(source.text) ? boundedExplicitUserInstructions(message.slice(source.text.length)) : undefined;
  }
  return boundedExplicitUserInstructions(message);
}

export function hasTurnStyleReferences(restyle: IllustrationRestyle, attachments: string[] | undefined) {
  return restyle.styleSource === 'project' || Boolean(isStudioAttachments(attachments)
    && restyle.styleAttachmentFilenames.every(file => attachments.includes(file)));
}
export type Pagination = Extract<StudioAction, { type: 'paginate' }>;
export interface StudioStyleReferences {
  attachmentFilenames: string[];
  pageIds: string[];
}
export interface StudioStyleDesign {
  description: string;
  instructions: string;
  proposedStyle?: string | null;
  references: StudioStyleReferences;
}
export type PageFeedbackMode = 'auto' | 'scene' | 'illustration';
export type PageFeedbackPlan =
  | { action: 'scene' | 'illustration'; scene: string; reply: null }
  | { action: 'refine'; scene: null; reply: null }
  | { action: 'clarify' | 'reply'; scene: null; reply: string };
export type StudioClarificationOption =
  | { kind: 'answer'; label: string; answer: string; target: null }
  | { kind: 'target'; label: string; answer: string; target: StudioTarget };
export interface StudioClarification {
  question: string;
  options: StudioClarificationOption[];
}
export type StudioClarificationChoice =
  | { kind: 'target'; target: StudioTarget; label: string }
  | { kind: 'answer'; option: StudioClarificationOption }
  | { kind: 'manual'; answer: string };
export interface StudioChatResult {
  threadId: string;
  reply: string;
  actions: StudioAction[];
  target?: StudioTarget;
  revealTarget?: StudioTarget;
  targetChoices?: StudioTarget[];
  clarification?: StudioClarification;
  pageFeedback?: { pageId: string; plan: PageFeedbackPlan };
  characterExtraction?: unknown;
  characterDesign?: unknown;
  styleReferences?: StudioStyleReferences;
  styleDesign?: StudioStyleDesign;
  styleProfileApply?: { profileId: string };
  usage?: StudioTokenUsage;
}
export const MAX_PAGINATION_INSTRUCTIONS_LENGTH = 8000;
export const MAX_PAGE_REFINEMENT_FEEDBACK_LENGTH = 4000;
export const MAX_CLARIFICATION_ANSWER_LENGTH = 4000;
const MAX_PAGE_FEEDBACK_REPLY_LENGTH = 4000;

export function readPageFeedbackPlan(value: unknown): PageFeedbackPlan | null {
  if (!isProjectRecord(value)) return null;
  const { action, scene, reply, ...extra } = value;
  if (Object.keys(extra).length) return null;
  if ((action === 'scene' || action === 'illustration') && isStudioSceneText(scene) && scene.trim() && reply === null) {
    return { action, scene, reply };
  }
  if (action === 'refine' && scene === null && reply === null) return { action, scene, reply };
  if ((action === 'clarify' || action === 'reply') && scene === null
      && typeof reply === 'string' && reply.length <= MAX_PAGE_FEEDBACK_REPLY_LENGTH && reply.trim() && !reply.includes('\0')) {
    return { action, scene, reply };
  }
  return null;
}

function sameTarget(left: StudioTarget, right: StudioTarget) {
  return left.kind === right.kind && (!('id' in left) || ('id' in right && right.id === left.id))
    && (left.kind !== 'region' || (right.kind === 'region' && left.pageId === right.pageId));
}

function targetWithinScope(scope: StudioTarget, target: StudioTarget) {
  return sameTarget(scope, target) || (scope.kind === 'page' && target.kind === 'region' && target.pageId === scope.id);
}

function isScriptContentEdit(action: StudioAction) {
  if (action.type === 'regions') return action.edits.every(edit => edit.action === 'update'
    && Object.keys(edit).every(key => ['id', 'kind', 'action', 'scene', 'text'].includes(key))
    && (edit.scene !== undefined || edit.text !== undefined));
  return action.type === 'edit' && (action.text !== undefined || action.scene !== undefined)
    && (action.textLayer === undefined || action.textLayer === 'main')
    && (action.typographyScope === undefined || action.typographyScope === 'page')
    && Object.keys(action).every(field => ['type', 'pageId', 'text', 'scene', 'textLayer', 'typographyScope'].includes(field));
}

function pageActionWithinScope(action: StudioAction, target: StudioTarget) {
  if (action.type === 'transferArtwork') return [action.from, action.to].some(location =>
    target.kind === 'page' ? location.pageId === target.id
      : target.kind === 'region' && location.pageId === target.pageId && location.regionId === target.id);
  if (!('pageId' in action)) return true;
  if (target.kind === 'script') return isScriptContentEdit(action);
  if (target.kind === 'page') return action.pageId === target.id;
  return target.kind === 'region' && action.pageId === target.pageId
    && (action.type === 'regions' && action.edits.every(edit => edit.id === target.id && edit.action !== 'create')
      || (action.type === 'illustrate' || action.type === 'select') && action.regionId === target.id);
}

function clarificationText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && Boolean(value.trim()) && value.length <= limit && !value.includes('\0');
}

function readClarification(value: unknown, context: StudioContext): StudioClarification | null {
  if (!isProjectRecord(value)) return null;
  const { question, options, ...extra } = value;
  if (Object.keys(extra).length || !clarificationText(question, 1000)
      || !Array.isArray(options) || options.length === 1 || options.length > 4) return null;
  const normalized = (text: string) => text.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
  const labels = new Set<string>();
  const answers = new Set<string>();
  const choices: StudioClarificationOption[] = [];
  for (const option of options) {
    if (!isProjectRecord(option)) return null;
    const { kind, label, answer, target, ...fields } = option;
    if (Object.keys(fields).length || !clarificationText(label, 120) || !clarificationText(answer, MAX_CLARIFICATION_ANSWER_LENGTH)) return null;
    // Older native replies omitted kind. Their explicit target field is the only legacy discriminator.
    const choiceKind = kind === undefined ? (target == null ? 'answer' : 'target') : kind;
    if (choiceKind === 'answer' && target == null) choices.push({ kind: 'answer', label, answer, target: null });
    else if (choiceKind === 'target' && isStudioTarget(target, context)) {
      if (choices.some(choice => choice.kind === 'target' && sameTarget(choice.target, target))) return null;
      choices.push({ kind: 'target', label, answer, target });
    } else return null;
    const labelKey = normalized(label);
    const answerKey = normalized(answer);
    if (labels.has(labelKey) || answers.has(answerKey)) return null;
    labels.add(labelKey);
    answers.add(answerKey);
  }
  return { question, options: choices };
}

function readStyleReferences(value: unknown, context: StudioContext, attachments: string[], allowEmpty = false): StudioStyleReferences | null {
  if (!isProjectRecord(value)) return null;
  const { attachmentFilenames, pageIds, ...extra } = value;
  if (Object.keys(extra).length || !isStudioAttachments(attachmentFilenames)
      || attachmentFilenames.some(filename => !attachments.includes(filename))
      || !Array.isArray(pageIds) || !Array.from(pageIds).every(isStoryboardPageId)
      || new Set(pageIds).size !== pageIds.length
      || pageIds.some(id => !context.pages.some(page => page.id === id && page.role === 'body' && page.hasImage))
      || pageIds.length > MAX_STUDIO_REFERENCES
      || attachmentFilenames.length + pageIds.length > MAX_STUDIO_REFERENCES
      || (!allowEmpty && !attachmentFilenames.length && !pageIds.length)) return null;
  return { attachmentFilenames: [...attachmentFilenames], pageIds: [...pageIds] };
}

function readStyleDesign(value: unknown, context: StudioContext, attachments: string[]): StudioStyleDesign | null {
  if (!isProjectRecord(value)) return null;
  const { description, instructions, references, proposedStyle, ...extra } = value;
  const validText = (text: unknown): text is string => (
    typeof text === 'string' && Boolean(text.trim()) && text.length <= 8_000 && !text.includes('\0')
  );
  const sources = readStyleReferences(references, context, attachments, true);
  if (Object.keys(extra).length || !validText(description) || !validText(instructions) || !sources
      || (proposedStyle != null && !validText(proposedStyle))) return null;
  return { description, instructions, references: sources, proposedStyle };
}

export function readStudioChatResult(value: unknown, context: StudioContext, explicitTarget?: StudioTarget,
  attachments: string[] = []): StudioChatResult | null {
  if (!isProjectRecord(value)) return null;
  const { threadId, reply, target, revealTarget, targetChoices, characterExtraction, characterDesign } = value;
  if (typeof threadId !== 'string' || !threadId.trim() || typeof reply !== 'string' || !Array.isArray(value.actions)) return null;
  if (target != null && (!isStudioTarget(target, context) || (explicitTarget && !targetWithinScope(explicitTarget, target)))) return null;
  if (revealTarget != null && (!isStudioTarget(revealTarget, context)
      || (target && !targetWithinScope(target, revealTarget)) || (explicitTarget && !targetWithinScope(explicitTarget, revealTarget)))) return null;

  let actions: StudioAction[];
  try {
    actions = value.actions.length ? parseStudioActions(value.actions) : [];
  } catch {
    return null;
  }
  if (actions.some(action => 'pageId' in action && !isStudioTarget({ kind: 'page', id: action.pageId }, context))) return null;
  const restyle = actions.find(action => action.type === 'illustrate' && action.restyle !== undefined);
  if (restyle?.type === 'illustrate' && restyle.restyle) {
    const page = context.pages.find(item => item.id === restyle.pageId);
    if (characterExtraction != null || characterDesign != null || !page
        || (page.composed ? !getStudioImageRegion(context, page.id, restyle.regionId)?.hasImage : restyle.regionId !== undefined || !page.hasImage)
        || !hasTurnStyleReferences(restyle.restyle, attachments)
        || (restyle.restyle.styleSource === 'project' && !context.style.trim() && context.referenceCount === 0)) return null;
  }
  if (actions.some(action => action.type === 'illustrate' && action.review === false
      && (action.regionId === undefined ? context.pages.some(page => page.id === action.pageId && page.hasImage)
        : getStudioImageRegion(context, action.pageId, action.regionId)?.hasImage))) return null;
  const fontOptions = context.fontOptions ?? getStudioFontOptions();
  let earlierFontChange = false;
  for (const action of actions) {
    if (action.type !== 'edit') continue;
    const page = context.pages.find(candidate => candidate.id === action.pageId)!;
    if (!isStudioPageEditScopeAllowed(action, page.role)) return null;
    const currentFamily = action.typographyScope === 'bodyDefault' ? context.bodyDefaultTypography?.fontFamily
      : action.textLayer === 'author' ? page.authorTextStyle?.fontFamily : page.textStyle?.fontFamily;
    // The pure application validates weights against the final effective family when
    // preceding actions may change a selected page's inherited typography.
    if ((action.fontFamily !== undefined || (!earlierFontChange && currentFamily !== undefined))
        && !isStudioFontEditAllowed(action, currentFamily ?? 'serif', fontOptions)) return null;
    earlierFontChange ||= action.fontFamily !== undefined;
  }
  if ((target?.kind === 'character' && actions.some(action => action.type !== 'editCharacter'))
      || (target?.kind === 'style' && actions.some(action => action.type !== 'style'))
      || (target?.kind === 'script' && actions.some(action => action.type !== 'editScript' && action.type !== 'editScenes'
        && action.type !== 'paginate' && action.type !== 'scriptStructure' && !isScriptContentEdit(action)))
      || ((target?.kind === 'page' || target?.kind === 'region') && actions.some(action => !pageActionWithinScope(action, target)))) return null;
  if (explicitTarget && actions.some(action => (
    (action.type === 'style' && explicitTarget.kind !== 'style')
    || !pageActionWithinScope(action, explicitTarget)
    || ((action.type === 'paginate' || action.type === 'scriptStructure') && explicitTarget.kind !== 'script')
    || (explicitTarget.kind === 'region' && action.type !== 'regions' && action.type !== 'illustrate'
      && action.type !== 'select' && action.type !== 'transferArtwork')
  ))) return null;
  const scriptEdit = actions.find(action => action.type === 'editScript');
  if (scriptEdit) {
    const cover = context.pages.find(page => page.role === 'cover');
    const coverTarget = target?.kind === 'page' && cover?.id === target.id;
    const unboundBatch = !explicitTarget && !target && actions.length > 1;
    const scriptPageIds = new Set(scriptEdit.edits.map(edit => edit.pageId));
    if (scriptEdit.cover !== undefined && cover) scriptPageIds.add(cover.id);
    if ((target?.kind !== 'script' && !coverTarget && !unboundBatch)
        || (coverTarget && scriptEdit.edits.some(edit => edit.pageId !== cover.id))
        || (scriptEdit.cover !== undefined && scriptEdit.edits.some(edit => edit.pageId === cover?.id))
        || scriptEdit.edits.some(edit => !isStudioTarget({ kind: 'page', id: edit.pageId }, context))
        || actions.some(action => action.type === 'edit' && action.text !== undefined && scriptPageIds.has(action.pageId))
        || characterExtraction != null || characterDesign != null) return null;
  }
  const sceneEdit = actions.find(action => action.type === 'editScenes');
  if (sceneEdit) {
    const scope: StudioTarget = explicitTarget?.kind === 'script' || sceneEdit.edits.length > 1
      ? { kind: 'script' } : { kind: 'page', id: sceneEdit.edits[0].pageId };
    if (!target || !sameTarget(target, scope) || (explicitTarget && !sameTarget(explicitTarget, scope))
        || sceneEdit.edits.some(edit => !isStudioTarget({ kind: 'page', id: edit.pageId }, context))
        || revealTarget || characterExtraction != null || characterDesign != null) return null;
  }
  const characterEdits = actions.filter(action => action.type === 'editCharacter');
  if (characterEdits.length) {
    if ((!target && actions.length === 1) || (target && (target.kind !== 'character' || characterEdits.some(edit => edit.characterId !== target.id)))
        || (explicitTarget && (explicitTarget.kind !== 'character' || characterEdits.some(edit => edit.characterId !== explicitTarget.id)))
        || characterEdits.some(edit => !isStudioTarget({ kind: 'character', id: edit.characterId }, context))
        || actions.some(action => action.type !== 'editCharacter' && action.type !== 'edit' && action.type !== 'editScript' && action.type !== 'style')
        || characterExtraction != null || characterDesign != null) return null;
  }

  let pageFeedback: StudioChatResult['pageFeedback'];
  if (value.pageFeedback != null) {
    const plan = readPageFeedbackPlan(value.pageFeedback);
    const pageTarget = { kind: 'page' as const, id: value.pageFeedbackPageId };
    if (!plan || actions.length || characterExtraction != null || characterDesign != null || !isStudioTarget(pageTarget, context)
        || (target && !sameTarget(pageTarget, target)) || (revealTarget && (plan.action === 'clarify' || !sameTarget(pageTarget, revealTarget)))
        || (explicitTarget && !sameTarget(pageTarget, explicitTarget))) return null;
    pageFeedback = { pageId: pageTarget.id, plan };
  } else if (value.pageFeedbackPageId != null) return null;

  const styleReferences = value.styleReferences == null ? undefined : readStyleReferences(value.styleReferences, context, attachments);
  const styleDesign = value.styleDesign == null ? undefined : readStyleDesign(value.styleDesign, context, attachments);
  let styleProfileApply: StudioChatResult['styleProfileApply'];
  if (value.styleProfileApply != null) {
    const plan = value.styleProfileApply;
    if (!isProjectRecord(plan) || Object.keys(plan).length !== 1 || typeof plan.profileId !== 'string'
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(plan.profileId)
        || actions.length || styleReferences || styleDesign || characterExtraction != null || characterDesign != null
        || pageFeedback || (target && target.kind !== 'style') || (explicitTarget && explicitTarget.kind !== 'style')
        || (revealTarget && revealTarget.kind !== 'style')) return null;
    styleProfileApply = { profileId: plan.profileId };
  }
  if (styleReferences === null || styleDesign === null) return null;
  if ((styleDesign || styleReferences) && (target?.kind !== 'style' || characterExtraction != null
      || characterDesign != null || pageFeedback || styleDesign && (styleReferences || actions.length)
      || styleReferences && (actions.length > 1 || actions.some(action => action.type !== 'style')))) return null;

  let choices: StudioTarget[] | undefined;
  if (targetChoices != null) {
    if (!Array.isArray(targetChoices) || !Array.from(targetChoices).every(choice => isStudioTarget(choice, context)
        && (!explicitTarget || targetWithinScope(explicitTarget, choice)))) return null;
    choices = targetChoices.length ? targetChoices : undefined;
    if (choices && new Set(choices.map(choice => choice.kind === 'region' ? `${choice.kind}:${choice.pageId}:${choice.id}`
      : 'id' in choice ? `${choice.kind}:${choice.id}` : choice.kind)).size !== choices.length) return null;
    if (choices && (actions.length || revealTarget || characterExtraction != null || characterDesign != null || styleReferences || styleDesign || styleProfileApply
        || (pageFeedback && pageFeedback.plan.action !== 'clarify') || !(pageFeedback?.plan.reply ?? reply).trim())) return null;
  }
  const clarification = value.clarification == null ? undefined : readClarification(value.clarification, context);
  if (clarification === null || clarification && (actions.length || revealTarget || targetChoices != null || pageFeedback
      || characterExtraction != null || characterDesign != null || styleReferences || styleDesign || styleProfileApply)) return null;
  const usage = readStudioUsage(value.usage);
  return { threadId, reply, actions, target: target ?? undefined, revealTarget: revealTarget ?? undefined,
    targetChoices: choices, clarification, pageFeedback, characterExtraction, characterDesign, styleReferences, styleDesign, styleProfileApply,
    ...(usage && { usage }) };
}

export function describeStudioPage(t: TFunction, page?: Pick<StudioPageContext, 'role' | 'number' | 'isBackCover'>) {
  if (!page) return t('studio.book');
  if (page.isBackCover) return t('studio.backCover');
  if (page.role === 'cover') return t('studio.cover');
  if (page.role === 'title') return t('studio.titlePage');
  return t('studio.page', { number: page.number });
}

export function sameStudioRevision(start: StudioContext, current: StudioContext) {
  return start.workspaceId === current.workspaceId
    && start.language === current.language
    && start.lastModified === current.lastModified;
}

export function canPaginateStudio(project: ProjectState, context: StudioContext) {
  return getProjectLanguageTags(project).length === 1
    && context.pages.length === project.visible_images.length
    && context.pages.every(page => !isBackCoverPage(project, page.index)
      && canRepaginatePlaceholder(project.visible_images[page.index] ?? '', page.role, page.printOnly)
      && !requiresPageComposition(project, page.id, context.language));
}

export function buildPaginationIntent(t: TFunction, source: string | undefined, requirements: string, proposal?: Pagination) {
  const instructions = requirements.trim();
  return {
    message: [t(proposal ? 'studio.revisePrompt' : 'studio.paginatePrompt'), instructions].filter(Boolean).join('\n\n'),
    source,
    proposal,
    userLabel: instructions || t(proposal ? 'studio.revisePagination' : 'studio.paginate'),
  };
}

export function storyIllustrationReferences(project: ProjectState, pageIndex: number, original?: string, regionId?: string) {
  const board = getStoryboard(project);
  const { characters } = board;
  const styleReferences = storyboardStyleReferences(board);
  const usable = (filename: string) => filename !== original && isStudioImageFilename(filename);
  const precedingImage = project.visible_images.slice(0, pageIndex).reverse().find(usable);
  const styles = [...new Set(styleReferences.filter(usable))].slice(0, MAX_STUDIO_REFERENCES);
  const references = [...styles];
  if (regionId) {
    const pageId = getStoryboard(project).page_ids[pageIndex];
    const images = getPageComposition(project, pageId)?.image_regions ?? [];
    const target = images.find(region => region.id === regionId);
    if (target) {
      const distance = (region: typeof target) => {
        const dx = region.rect.x + region.rect.width / 2 - target.rect.x - target.rect.width / 2;
        const dy = region.rect.y + region.rect.height / 2 - target.rect.y - target.rect.height / 2;
        return dx * dx + dy * dy;
      };
      const neighbors = images.filter(region => region.id !== regionId && region.source && usable(region.source))
        .sort((a, b) => distance(a) - distance(b));
      for (const neighbor of neighbors.slice(0, 2)) {
        if (references.length <= MAX_STUDIO_REFERENCES && !references.includes(neighbor.source!)) references.push(neighbor.source!);
      }
    }
  }
  if (precedingImage && !references.includes(precedingImage) && references.length <= MAX_STUDIO_REFERENCES) references.push(precedingImage);
  return { references, characters };
}

export function splitStudioChatActions(actions: StudioAction[], attachments?: string[]) {
  if (!validStudioAutoRefinePlan(actions) || !validStudioRestylePlan(actions)) return null;
  const drawings = actions.filter(action => action.type === 'illustrate');
  if (drawings.some(action => action.restyle && !hasTurnStyleReferences(action.restyle, attachments))) return null;
  const requests: IllustrationRequest[] = drawings.map(action => {
    const references = action.restyle?.styleSource === 'attachments' ? action.restyle.styleAttachmentFilenames
      : action.restyle ? undefined : attachments;
    return { ...action, review: action.review ?? true, ...(action.regionId && action.scene !== undefined && { proposedScene: action.scene }),
      ...(references?.length && { attachments: [...references] }) };
  });
  if (requests.length > 1 && (requests.some(request => request.pageId !== requests[0].pageId || !request.regionId)
      || new Set(requests.map(request => request.regionId)).size !== requests.length)) return null;
  const request = requests[0];
  const edits: StudioAction[] = [];
  for (const action of actions) {
    if (action.type === 'illustrate') continue;
    if (request && !request.regionId && action.type === 'edit' && action.pageId === request.pageId && action.scene !== undefined) {
      const { scene, type, pageId, ...fields } = action;
      request.proposedScene = scene;
      if (Object.keys(fields).length > 0) edits.push({ type, pageId, ...fields });
      continue;
    }
    edits.push(action);
  }
  return { requests, edits };
}

export function buildManualPagination(source: string, currentTitle: string | null = null): Pagination | null {
  const parsed = parseScriptPages(source);
  if (!parsed.ok || !parsed.pages.body.size) return null;
  const { pages } = parsed;
  // The legacy pagination proposal carries one caption per page. Explicit
  // script application uses planScriptPages and retains all original slots.
  const pagination: Pagination = {
    type: 'paginate',
    cover: pages.cover.get(1) ?? '',
    author: pages.author,
    title: pages.hasTitle ? pages.title.get(1) ?? '' : currentTitle,
    pages: [...pages.body.values()].map(slots => ({ text: slots.get(1) ?? '', scene: '' })),
  };
  try {
    parseStudioActions([pagination]);
    return pagination;
  } catch {
    return null;
  }
}
