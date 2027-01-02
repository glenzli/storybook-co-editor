import type { WorkspaceAssets } from '../project/instance';
import type { ArtworkTransfer } from '../project/artworkTransfer';
import type { ScriptPageOperation } from '../editor/scriptStructure';
import type { ImageAdjustments, PageLayoutPreset, PageRegionEdit, PageRegionKind, PageTextOverride, ProjectInfo,
  ProjectState, RegionRect, StoryCharacter, TextAlignment, TextReadabilityMode } from '../project/model';
import { isPageLayoutPreset, isPageRegionId, regionHorizontalLimits } from '../project/pageComposition';
import { isIllustrationContinuityRequirements, isIllustrationLockedRequirements, isStoryboardPageId, isStoryboardReferenceFilename, isStoryCharacter,
  MAX_CHARACTER_DESCRIPTION_LENGTH, MAX_CHARACTER_NAME_LENGTH, MAX_STORY_CHARACTERS } from '../project/storyboard';
import { getStoryTags } from '../story/script';
import type { StoryImageLayer, StoryPage, StoryTextLayer, StoryTextTypography } from '../utils/storyPageRenderer';
import { isStudioFontFamilyName, type StudioFontOption } from '../utils/fonts';
import type { useStudioModels } from '../components/studio/studioModels';
import type { PageFeedbackMode, StudioClarification } from '../components/studio/studioRequests';
import type { CharacterExtractionSummary } from '../components/studio/studioCharacterExtraction';

export type StudioTarget = { kind: 'page'; id: string } | { kind: 'region'; pageId: string; id: string }
  | { kind: 'character'; id: string } | { kind: 'style' } | { kind: 'script' };

export function studioTargetPageId(target?: StudioTarget | null) {
  return target?.kind === 'page' ? target.id : target?.kind === 'region' ? target.pageId : undefined;
}

export interface StudioPageEdit {
  type: 'edit';
  pageId: string;
  clearContent?: 'artwork' | 'all';
  hideText?: boolean;
  text?: string;
  scene?: string;
  textLayer?: 'main' | 'author';
  typographyScope?: 'page' | 'bodyDefault';
  fontFamily?: string;
  fontSize?: number;
  fontWeight?: 300 | 400 | 700;
  lineHeight?: number;
  offsetX?: number;
  offsetY?: number;
  color?: string;
  alignment?: TextAlignment;
  readability?: TextReadabilityMode;
  strength?: number;
  maxWidth?: number;
  outlineStrength?: number;
  haloStrength?: number;
  backdropTint?: string;
  backdropFeather?: number;
  brightness?: number;
  exposure?: number;
  temperature?: number;
  scale?: number;
  imageOffsetX?: number;
  imageOffsetY?: number;
  highlights?: number;
  shadows?: number;
  contrast?: number;
  saturation?: number;
  tint?: number;
  canvasColor?: string;
  removeColor?: string;
  removeStrength?: number;
  resetImage?: true;
}

export const MAX_ILLUSTRATION_ATTEMPTS = 5;

export interface IllustrationAutoRefine {
  maxAttempts: number;
}

export type IllustrationRestyle = { maxAttempts: number } & (
  | { styleSource: 'project'; styleAttachmentFilenames?: never }
  | { styleSource: 'attachments'; styleAttachmentFilenames: string[] }
);

type AdoptedArtwork = { pageId: string; filename: string; continuityRequirements?: string[]; supersededLocks?: string[];
  baselineChanges?: { reference: string; quotes: string[]; acceptedRestyle?: true } };

export type StudioAction =
  | { type: 'paginate'; cover: string; author: string; title: string | null; pages: { text: string; scene: string }[] }
  | { type: 'scriptStructure'; operations: ScriptPageOperation[] }
  | StudioPageEdit
  | { type: 'style'; style: string }
  | { type: 'editScript'; edits: { pageId: string; text: string }[]; cover?: string; author?: string }
  | { type: 'editScenes'; edits: { pageId: string; scene: string }[] }
  | { type: 'editCharacter'; characterId: string; description: string }
  | { type: 'layout'; pageId: string; preset: PageLayoutPreset; keepImageRegionId?: string }
  | { type: 'regions'; pageId: string; edits: PageRegionEdit[] }
  | ({ type: 'transferArtwork' } & ArtworkTransfer)
  | { type: 'illustrate'; pageId: string; regionId?: string; scene?: string; instructions: string; review?: boolean;
    candidateId?: string; autoRefine?: IllustrationAutoRefine; restyle?: IllustrationRestyle }
  | { type: 'select'; pageId: string; regionId?: string }
  | { type: 'materials'; source?: string; references?: string[]; characters?: StoryCharacter[]; detachPresetSample?: true }
  | (AdoptedArtwork & { type: 'artwork' })
  | (AdoptedArtwork & { type: 'regionArtwork'; regionId: string; scene?: string })
  | { type: 'illustrationBaseline'; pageId: string; regionId?: string; reference: string | null }
  | { type: 'illustrationLocks'; pageId: string; regionId?: string; image: string; locks: string[] };

export type StudioImageRegionContext = {
  kind: 'image'; id: string; name: string; rect: RegionRect; source?: string; hasImage: boolean;
  scene: string; fit: 'cover' | 'contain'; adjustments?: ImageAdjustments;
};
export type StudioTextRegionContext = {
  kind: 'text'; id: string; name: string; rect: RegionRect; slot: number; role?: 'author';
  text: string; style?: PageTextOverride; auto_height?: boolean; legacy_layout?: true; rotation?: number;
};
export type StudioRegionContext = StudioImageRegionContext | StudioTextRegionContext;

export interface StudioPageContext {
  id: string;
  index: number;
  role: StoryPage['role'];
  number: number | null;
  text: string;
  scene: string;
  hasImage: boolean;
  printOnly: boolean;
  hideText?: boolean;
  editable: boolean;
  isBackCover: boolean;
  textStyle?: Omit<StoryTextLayer, 'id' | 'text'>;
  authorTextStyle?: Omit<StoryTextLayer, 'id' | 'text'>;
  imageAdjustments: Omit<StoryImageLayer, 'source'>;
  composed?: boolean;
  layoutPreset?: PageLayoutPreset;
  regions?: StudioRegionContext[];
  retiredRegionIds?: string[];
}

export function getStudioRegion(context: StudioContext, pageId: string, regionId?: string): StudioRegionContext | undefined {
  return regionId === undefined ? undefined : context.pages.find(page => page.id === pageId)?.regions?.find(region => region.id === regionId);
}

export function getStudioImageRegion(context: StudioContext, pageId: string, regionId?: string): StudioImageRegionContext | undefined {
  const region = getStudioRegion(context, pageId, regionId);
  return region?.kind === 'image' ? region : undefined;
}

export interface StudioCharacterBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export type StudioCharacterCropSource = 'preview' | 'artwork';

export interface StudioCharacterExtraction {
  pageId: string;
  cropSource?: StudioCharacterCropSource | null;
  cards: Array<{
    name: string;
    description: string;
    existingCharacterId: string | null;
    box: StudioCharacterBox | null;
  }>;
}

export interface StudioContext {
  workspaceId: string;
  lastModified: string;
  language: string;
  selectedPageId: string | null;
  selectedRegionId?: string | null;
  canvasWidth: number;
  canvasHeight: number;
  author: string;
  coverText?: string;
  style: string;
  referenceCount: number;
  characters: Pick<StoryCharacter, 'id' | 'name' | 'description'>[];
  fontOptions?: StudioFontOption[];
  bodyDefaultTypography?: StoryTextTypography;
  pages: StudioPageContext[];
}

export type StudioActivity = 'idle' | 'working' | 'review';
export type StudioPageActivity = 'responding' | 'queued' | 'planning' | 'drawing' | 'checking' | 'applying' | 'review';

export interface StudioToolPageBasis {
  mode: PageFeedbackMode;
  pageId?: string;
  regionId?: string;
  candidateId?: string;
  illustrationScene?: string;
  candidateImage?: string;
}

export interface StudioToolRequest {
  requestId: string;
  workspaceId: string;
  expectedLastModified: string;
  language: string;
  expiresAt: number;
  plan: unknown;
  attachments?: string[];
  source?: string;
  message?: string;
  target?: StudioTarget;
  pageFeedback?: StudioToolPageBasis;
}

export interface StudioToolReceipt {
  workspaceId: string;
  lastModified: string;
  language: string;
  selectedPageId: string | null;
  status: 'applied' | 'review' | 'queued' | 'clarify' | 'replied';
  changed: boolean;
  queued: number;
  reply?: string;
  target?: StudioTarget;
  revealTarget?: StudioTarget;
  clarification?: StudioClarification;
  targetChoices?: StudioTarget[];
  characterExtraction?: CharacterExtractionSummary;
  review?: { kind: 'pagination' | 'character' | 'style' | 'page'; id: string };
}

export type StudioToolHandler = (request: StudioToolRequest, signal: AbortSignal) => Promise<StudioToolReceipt>;

export interface StudioPendingCandidates {
  pageIllustrations: { id: string; pageId: string; regionId?: string; workspaceId: string; language: string; projectRevision: string;
    status: 'queued' | 'drawing' | 'applying' | 'review'; candidateImage?: string; scene?: string }[];
  characterDesigns: { id: string; name: string; filename: string; existingCharacterId?: string }[];
  styleDesigns: { id: string; filename: string; description: string }[];
  pagination?: { id?: string; projectRevision: string; stale: boolean };
}

export interface StudioToolRegistration {
  execute: StudioToolHandler;
  pendingCandidates: () => StudioPendingCandidates;
}

export interface StudioDockProps {
  workspaceId: string;
  assets: WorkspaceAssets;
  project: ProjectState;
  getProjectSnapshot: () => ProjectInfo | null;
  language: string;
  systemFonts?: readonly string[];
  selectedIndex: number | null;
  selectedRegionId?: string | null;
  enabled: boolean;
  available: boolean;
  panelActive: boolean;
  focusRequest: number;
  openManuscriptRequest: number;
  onActivityChange: (activity: StudioActivity) => void;
  models: ReturnType<typeof useStudioModels>;
  onSettings: () => void;
  onImportImages: () => void;
  selectPage: (index: number) => void;
  onSelectRegion?: (pageId: string, regionId: string) => void;
  apply: (actions: StudioAction[], expectedLastModified: string) => void;
  transferArtwork?: (transfer: ArtworkTransfer, expectedLastModified: string, signal?: AbortSignal) => Promise<ArtworkTransfer>;
  preview: (pageId?: string, signal?: AbortSignal) => Promise<string>;
  extractCharacterReferences: (pageId: string, boxes: (StudioCharacterBox | null)[], expectedLastModified: string,
    signal?: AbortSignal, cropSource?: StudioCharacterCropSource) => Promise<(string | undefined)[]>;
  context: () => StudioContext;
  undo: () => void;
  canUndo: boolean;
  prepareGeneration: (workspaceId: string, expectedLastModified?: string) => Promise<{ workspaceId: string }>;
  registerStudioTools: (registration: StudioToolRegistration | null) => void;
}

type StudioActionType = StudioAction['type'];
type FieldRule = { validate: (value: unknown) => boolean; optional?: true };

export const MAX_STUDIO_PAGES = 120;
export const MAX_STUDIO_SOURCE_LENGTH = 256_000;
export const MAX_STUDIO_REFERENCES = 6;
export const MAX_STUDIO_ATTACHMENTS = 6;
export const STUDIO_CHARACTER_BOX_SCALE = 1000;

const MAX_STUDIO_ACTIONS = 120;
const MAX_STUDIO_BATCH_LENGTH = 512_000;
const boundedText = (limit: number) => (value: unknown) => (
  typeof value === 'string' && value.length <= limit && !value.includes('\0')
);
const pageText = (value: unknown) => typeof value === 'string' && boundedText(8_000)(value) && getStoryTags(value).length === 0;
const sceneText = boundedText(4_000);
export const isStudioSceneText = (value: unknown): value is string => sceneText(value);
const boundedNumber = (min: number, max: number) => (value: unknown) => (
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
);
const hexColor = (value: unknown) => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
const typographyFields = ['fontFamily', 'fontSize', 'fontWeight', 'lineHeight'] as const;
const imagePatchFields = ['brightness', 'exposure', 'temperature', 'scale', 'imageOffsetX', 'imageOffsetY',
  'highlights', 'shadows', 'contrast', 'saturation', 'tint', 'canvasColor', 'removeColor', 'removeStrength'] as const;
const textStyleFields = [...typographyFields, 'offsetX', 'offsetY', 'color', 'alignment', 'readability',
  'strength', 'maxWidth', 'outlineStrength', 'haloStrength', 'backdropTint', 'backdropFeather'] as const;

export function isStudioPageEditScopeAllowed(action: StudioPageEdit, role?: StudioPageContext['role']): boolean {
  if (action.clearContent !== undefined) {
    return (action.clearContent === 'artwork' || action.clearContent === 'all')
      && Object.keys(action).every(key => ['type', 'pageId', 'clearContent'].includes(key));
  }
  if (action.hideText !== undefined && (typeof action.hideText !== 'boolean'
      || action.textLayer === 'author' || action.typographyScope === 'bodyDefault')) return false;
  const hasImagePatch = imagePatchFields.some(field => action[field] !== undefined);
  if (action.resetImage && hasImagePatch) return false;
  if (action.typographyScope === 'bodyDefault' && (action.textLayer === 'author'
      || (role !== undefined && role !== 'body') || !typographyFields.some(field => action[field] !== undefined))) return false;
  if (action.textLayer === 'author') {
    return (role === undefined || role === 'cover') && action.text === undefined && action.scene === undefined
      && !action.resetImage && !hasImagePatch && textStyleFields.some(field => action[field] !== undefined);
  }
  return action.fontSize === undefined || action.fontSize >= 12;
}

export function isStudioFontEditAllowed(action: StudioPageEdit, currentFamily: string, options: readonly StudioFontOption[]): boolean {
  if (action.fontFamily === undefined && action.fontWeight === undefined) return true;
  const font = options.find(option => option.family === (action.fontFamily ?? currentFamily));
  return !!font && (action.fontWeight === undefined || font.weights.includes(action.fontWeight));
}
export const isStudioImageFilename = (value: unknown): value is string => (
  typeof value === 'string' && value.length <= 255 && /^[\p{L}\p{N}_-][\p{L}\p{N} ()_.-]*\.(png|jpe?g|webp|gif|bmp|tiff?)$/iu.test(value)
);
export const isStudioGeneratedImageFilename = (value: unknown): value is string => (
  typeof value === 'string' && /^codex-[0-9a-f]{64}\.png$/.test(value)
);
export function isStudioAttachments(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= MAX_STUDIO_ATTACHMENTS
    && Array.from(value).every(isStoryboardReferenceFilename)
    && new Set(value).size === value.length;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const hasOwn = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);

function isCharacterList(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > MAX_STORY_CHARACTERS) return false;
  const characters = Array.from(value);
  return characters.every(character => isRecord(character) && isStoryCharacter(character))
    && new Set(characters.map(character => character.id)).size === characters.length;
}

function readFields(value: unknown, fields: Record<string, FieldRule>): boolean {
  if (!isRecord(value) || Object.keys(value).some(key => !hasOwn(fields, key))) return false;
  return Object.entries(fields).every(([key, rule]) => (
    hasOwn(value, key) ? rule.validate(value[key]) : rule.optional === true
  ));
}

const required = (validate: FieldRule['validate']): FieldRule => ({ validate });
const optional = (validate: FieldRule['validate']): FieldRule => ({ validate, optional: true });

function isScriptPagePlacement(value: unknown) {
  return readFields(value, { pageId: required(isStoryboardPageId), side: required(side => side === 'before' || side === 'after') });
}

function isScriptPageOperation(value: unknown) {
  if (!isRecord(value)) return false;
  const { action, ...fields } = value;
  if (action === 'insert') return readFields(fields, {
    at: optional(isScriptPagePlacement), text: optional(pageText), scene: optional(isStudioSceneText),
  });
  if (action === 'move') return readFields(fields, { pageId: required(isStoryboardPageId), at: required(isScriptPagePlacement) });
  return action === 'delete' && readFields(fields, { pageId: required(isStoryboardPageId) });
}

function validIllustrationAttempts(count: unknown) {
  return typeof count === 'number' && Number.isInteger(count) && count >= 1 && count <= MAX_ILLUSTRATION_ATTEMPTS;
}

export function isIllustrationAutoRefine(value: unknown): value is IllustrationAutoRefine {
  return readFields(value, { maxAttempts: required(validIllustrationAttempts) });
}

export function isIllustrationRestyle(value: unknown): value is IllustrationRestyle {
  if (!isRecord(value)) return false;
  if (value.styleSource === 'project') return readFields(value, {
    styleSource: required(source => source === 'project'), maxAttempts: required(validIllustrationAttempts),
  });
  return readFields(value, {
    styleSource: required(source => source === 'attachments'), maxAttempts: required(validIllustrationAttempts),
    styleAttachmentFilenames: required(files => isStudioAttachments(files) && files.length > 0),
  });
}

export function validStudioRestylePlan(actions: readonly StudioAction[]): boolean {
  const drawing = actions.find(action => action.type === 'illustrate' && action.restyle !== undefined);
  if (!drawing) return true;
  return actions.length === 1 && drawing.type === 'illustrate' && drawing.review === true && isIllustrationRestyle(drawing.restyle)
    && drawing.candidateId === undefined && drawing.autoRefine === undefined && drawing.scene === undefined;
}

export function validStudioAutoRefinePlan(actions: readonly StudioAction[]): boolean {
  const illustrations = actions.filter(action => action.type === 'illustrate');
  const drawing = illustrations.find(action => action.autoRefine !== undefined);
  if (!drawing) return true;
  if (illustrations.length !== 1 || drawing.review === false || !isIllustrationAutoRefine(drawing.autoRefine)) return false;
  if (!drawing.regionId) return true;
  // The generator's proposed scene belongs to the image candidate, even when
  // the same operation immediately updates caption or non-scene layout fields.
  return !actions.some(action => 'pageId' in action && action.pageId === drawing.pageId
    && (action.type === 'edit' && action.scene !== undefined || action.type === 'regions'
      && action.edits.some(edit => edit.id === drawing.regionId && edit.scene !== undefined)));
}

export function isStudioTarget(value: unknown, context: StudioContext): value is StudioTarget {
  if (!isRecord(value)) return false;
  if (value.kind === 'region') {
    return readFields(value, { kind: required(kind => kind === 'region'), id: required(isStudioRegionId),
      pageId: required(isStoryboardPageId) })
      && Boolean(getStudioRegion(context, value.pageId as string, value.id as string));
  }
  const { kind, id, ...extra } = value;
  if (Object.keys(extra).length) return false;
  if (kind === 'style' || kind === 'script') return !hasOwn(value, 'id');
  if (!isStoryboardPageId(id)) return false;
  if (kind === 'character') return context.characters.some(card => card.id === id);
  return kind === 'page' && context.pages.some(page => page.id === id);
}

const characterCoordinate = required(value => typeof value === 'number' && Number.isInteger(value)
  && value >= 0 && value <= STUDIO_CHARACTER_BOX_SCALE);

export function isStudioCharacterBox(value: unknown): value is StudioCharacterBox {
  if (!readFields(value, { left: characterCoordinate, top: characterCoordinate, right: characterCoordinate, bottom: characterCoordinate })) return false;
  const box = value as StudioCharacterBox;
  return box.left < box.right && box.top < box.bottom;
}

export function parseStudioCharacterExtraction(value: unknown, context: StudioContext): StudioCharacterExtraction | null {
  if (value === undefined || value === null) return null;
  const knownIds = new Set(context.characters.map(character => character.id));
  const cardFields = {
    name: required(name => typeof name === 'string' && Boolean(name.trim()) && boundedText(MAX_CHARACTER_NAME_LENGTH)(name)),
    description: required(boundedText(MAX_CHARACTER_DESCRIPTION_LENGTH)),
    existingCharacterId: required(id => id === null || (isStoryboardPageId(id) && knownIds.has(id))),
    box: required(box => box === null || isStudioCharacterBox(box)),
  };
  if (!readFields(value, {
    pageId: required(id => isStoryboardPageId(id) && context.pages.some(page => page.id === id && page.hasImage)),
    cropSource: optional(source => source === null || source === 'preview' || source === 'artwork'),
    cards: required(cards => Array.isArray(cards) && cards.length <= MAX_STORY_CHARACTERS
      && Array.from(cards).every(card => readFields(card, cardFields))),
  })) throw new Error('STUDIO_INVALID_CHARACTER_EXTRACTION');

  const extraction = value as StudioCharacterExtraction;
  return { ...extraction, cards: extraction.cards.map(card => ({ ...card, name: card.name.trim() })) };
}

const rectFields: Record<string, FieldRule> = {
  x: optional(boundedNumber(-1, 1)), y: optional(boundedNumber(0, 1)),
  width: optional(boundedNumber(0.01, 1)), height: optional(boundedNumber(0.01, 1)),
};
export const isStudioRegionId = isPageRegionId;
function regionRectPatch(value: unknown, kind: PageRegionKind, complete = false): boolean {
  if (!readFields(value, rectFields) || !Object.keys(value as object).length) return false;
  const rect = value as Partial<RegionRect>;
  if (complete && Object.keys(rect).length !== 4) return false;
  const limits = regionHorizontalLimits(rect.width ?? (kind === 'text' ? 1 : 0), kind);
  return (rect.x === undefined || rect.x >= limits.min - (kind === 'text' ? 1e-9 : 0) && rect.x <= limits.max + 1e-9)
    && (rect.y === undefined || rect.height === undefined || rect.y + rect.height <= 1 + 1e-9);
}
const signed = boundedNumber(-100, 100);
const adjustmentsFields: Record<string, FieldRule> = {
  offset_x: optional(signed), offset_y: optional(signed), scale: optional(boundedNumber(0.1, 3)),
  bg_color: optional(value => value === 'transparent' || hexColor(value)),
  remove_bg_color: optional(hexColor), remove_white_bg: optional(boundedNumber(0, 100)),
  brightness: optional(signed), exposure: optional(signed), temperature: optional(signed),
  highlights: optional(signed), shadows: optional(signed), contrast: optional(signed),
  saturate: optional(signed), tint: optional(signed),
};
const regionStyleFields: Record<string, FieldRule> = {
  font_family: optional(isStudioFontFamilyName), font_size: optional(boundedNumber(8, 100)),
  font_weight: optional(value => value === 300 || value === 400 || value === 700),
  simulate_bold: optional(value => typeof value === 'boolean'),
  line_height: optional(boundedNumber(1, 2.2)), text_color: optional(hexColor),
  compact_apostrophes: optional(value => typeof value === 'boolean'),
  punctuation_spacing: optional(value => value === 'font' || value === 'apostrophes' || value === 'compact'),
  optical_quote_alignment: optional(value => typeof value === 'boolean'),
  text_align: optional(value => ['left', 'center', 'right'].includes(value as string)),
  readability_mode: optional(value => ['none', 'outline', 'halo', 'wash', 'panel'].includes(value as string)),
  readability_strength: optional(boundedNumber(0, 100)),
  max_width_percent: optional(boundedNumber(30, 96)),
};
const regionName = (value: unknown) => boundedText(120)(value) && Boolean((value as string).trim());
export function isStudioRegionEdit(value: unknown): value is PageRegionEdit {
  const kind = value && typeof value === 'object' && 'kind' in value && value.kind === 'text' ? 'text' : 'image';
  if (!readFields(value, {
    id: required(isStudioRegionId),
    kind: required(kind => kind === 'image' || kind === 'text'),
    action: required(action => ['create', 'update', 'remove'].includes(action as string)),
    name: optional(regionName), rect: optional(value => regionRectPatch(value, kind)), language_rect: optional(value => regionRectPatch(value, 'text')),
    clear_language_rect: optional(value => value === true),
    auto_height: optional(value => typeof value === 'boolean'),
    rotation: optional(boundedNumber(-180, 180)),
    clear_artwork: optional(value => value === true),
    scene: optional(isStudioSceneText), fit: optional(value => value === 'cover' || value === 'contain'),
    adjustments: optional(value => readFields(value, adjustmentsFields) && Object.keys(value as object).length > 0),
    text: optional(pageText), style: optional(value => readFields(value, regionStyleFields) && Object.keys(value as object).length > 0),
    role: optional(value => value === 'author'), slot: optional(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0),
  })) return false;
  const edit = value as PageRegionEdit;
  const keys = Object.keys(edit);
  if (edit.clear_artwork) return edit.kind === 'image' && edit.action === 'update' && keys.length === 4;
  if (edit.action === 'remove') return keys.length === 3;
  if (edit.action === 'create' && (!edit.name || !regionRectPatch(edit.rect, kind, true))) return false;
  if (edit.action === 'update' && (keys.length === 3 || edit.role !== undefined || edit.slot !== undefined)) return false;
  if (edit.language_rect !== undefined && edit.clear_language_rect) return false;
  if (edit.kind === 'image') return !keys.some(key => ['language_rect', 'clear_language_rect', 'auto_height', 'rotation', 'text', 'style', 'role', 'slot'].includes(key));
  return !keys.some(key => ['scene', 'fit', 'adjustments'].includes(key))
    && (edit.role === 'author' ? edit.slot === undefined || edit.slot === 0 : edit.slot !== 0)
    && (edit.style?.font_size === undefined || edit.role === 'author' || edit.action === 'update' || edit.style.font_size >= 12);
}

const isArtworkLocation = (value: unknown) => readFields(value, {
  pageId: required(isStoryboardPageId), regionId: optional(isStudioRegionId),
});

const actionFields: Record<StudioActionType, Record<string, FieldRule>> = {
  transferArtwork: { from: required(isArtworkLocation), to: required(isArtworkLocation),
    mode: required(value => value === 'move' || value === 'swap') },
  paginate: {
    cover: required(pageText),
    author: required(pageText),
    title: required(value => value === null || pageText(value)),
    pages: required(value => Array.isArray(value) && value.length > 0 && value.length <= MAX_STUDIO_PAGES
      && Array.from(value).every(page => readFields(page, { text: required(pageText), scene: required(isStudioSceneText) }))),
  },
  edit: {
    pageId: required(isStoryboardPageId), text: optional(pageText), scene: optional(isStudioSceneText),
    clearContent: optional(value => value === 'artwork' || value === 'all'),
    hideText: optional(value => typeof value === 'boolean'),
    textLayer: optional(value => value === 'main' || value === 'author'),
    typographyScope: optional(value => value === 'page' || value === 'bodyDefault'),
    fontFamily: optional(isStudioFontFamilyName), fontSize: optional(boundedNumber(8, 100)),
    fontWeight: optional(value => value === 300 || value === 400 || value === 700),
    lineHeight: optional(boundedNumber(1, 2.2)),
    offsetX: optional(boundedNumber(-16_384, 16_384)), offsetY: optional(boundedNumber(-16_384, 16_384)),
    color: optional(hexColor),
    alignment: optional(value => value === 'left' || value === 'center' || value === 'right'),
    readability: optional(value => ['none', 'outline', 'halo', 'wash', 'panel'].includes(value as string)),
    strength: optional(boundedNumber(0, 100)), maxWidth: optional(boundedNumber(30, 96)),
    outlineStrength: optional(boundedNumber(0, 100)), haloStrength: optional(boundedNumber(0, 100)),
    backdropTint: optional(hexColor), backdropFeather: optional(boundedNumber(0, 100)),
    brightness: optional(boundedNumber(-100, 100)), exposure: optional(boundedNumber(-100, 100)),
    temperature: optional(boundedNumber(-100, 100)), scale: optional(boundedNumber(0.1, 3)),
    imageOffsetX: optional(boundedNumber(-100, 100)), imageOffsetY: optional(boundedNumber(-100, 100)),
    highlights: optional(boundedNumber(-100, 100)), shadows: optional(boundedNumber(-100, 100)),
    contrast: optional(boundedNumber(-100, 100)), saturation: optional(boundedNumber(-100, 100)),
    tint: optional(boundedNumber(-100, 100)),
    canvasColor: optional(value => value === 'transparent' || hexColor(value)),
    removeColor: optional(hexColor), removeStrength: optional(boundedNumber(0, 100)),
    resetImage: optional(value => value === true),
  },
  style: { style: required(boundedText(8_000)) },
  scriptStructure: { operations: required(value => Array.isArray(value) && value.length > 0
    && value.length <= MAX_STUDIO_PAGES && Array.from(value).every(isScriptPageOperation)) },
  editScript: {
    edits: required(value => Array.isArray(value) && value.length <= MAX_STUDIO_PAGES
      && Array.from(value).every(edit => readFields(edit, { pageId: required(isStoryboardPageId), text: required(pageText) }))
      && new Set(value.map(edit => edit.pageId)).size === value.length),
    cover: optional(pageText),
    author: optional(pageText),
  },
  editScenes: {
    edits: required(value => Array.isArray(value) && value.length > 0 && value.length <= MAX_STUDIO_PAGES
      && Array.from(value).every(edit => readFields(edit, { pageId: required(isStoryboardPageId),
        scene: required(scene => isStudioSceneText(scene) && Boolean(scene.trim())) }))
      && new Set(value.map(edit => edit.pageId)).size === value.length),
  },
  editCharacter: { characterId: required(isStoryboardPageId), description: required(boundedText(MAX_CHARACTER_DESCRIPTION_LENGTH)) },
  layout: { pageId: required(isStoryboardPageId), preset: required(isPageLayoutPreset), keepImageRegionId: optional(isStudioRegionId) },
  regions: { pageId: required(isStoryboardPageId), edits: required(value => Array.isArray(value) && value.length > 0
    && value.length <= 64 && Array.from(value).every(isStudioRegionEdit)) },
  illustrate: { pageId: required(isStoryboardPageId), instructions: required(boundedText(8_000)),
    regionId: optional(isStudioRegionId), scene: optional(scene => isStudioSceneText(scene) && Boolean(scene.trim())),
    review: optional(value => typeof value === 'boolean'), candidateId: optional(isStoryboardPageId),
    autoRefine: optional(isIllustrationAutoRefine), restyle: optional(isIllustrationRestyle) },
  select: { pageId: required(isStoryboardPageId), regionId: optional(isStudioRegionId) },
  materials: {
    source: optional(boundedText(MAX_STUDIO_SOURCE_LENGTH)),
    references: optional(value => Array.isArray(value) && value.length <= MAX_STUDIO_REFERENCES
      && Array.from(value).every(isStudioImageFilename)),
    characters: optional(isCharacterList),
    detachPresetSample: optional(value => value === true),
  },
  artwork: { pageId: required(isStoryboardPageId), filename: required(isStudioImageFilename), baselineChanges: optional(isArtworkBaselineChanges),
    continuityRequirements: optional(isIllustrationContinuityRequirements), supersededLocks: optional(isIllustrationLockedRequirements) },
  regionArtwork: { pageId: required(isStoryboardPageId), regionId: required(isStudioRegionId),
    filename: required(isStudioImageFilename), scene: optional(isStudioSceneText),
    baselineChanges: optional(isArtworkBaselineChanges),
    continuityRequirements: optional(isIllustrationContinuityRequirements), supersededLocks: optional(isIllustrationLockedRequirements) },
  illustrationBaseline: { pageId: required(isStoryboardPageId), regionId: optional(isStudioRegionId),
    reference: required(value => value === null || isStoryboardReferenceFilename(value)) },
  illustrationLocks: { pageId: required(isStoryboardPageId), regionId: optional(isStudioRegionId),
    image: required(isStudioImageFilename), locks: required(isIllustrationLockedRequirements) },
};

function isArtworkBaselineChanges(value: unknown) {
  return isRecord(value) && readFields(value, { reference: required(isStoryboardReferenceFilename),
    quotes: required(isIllustrationLockedRequirements), acceptedRestyle: optional(value => value === true) })
    && (value.acceptedRestyle === true || Array.isArray(value.quotes) && value.quotes.length > 0);
}

function parseActions(value: unknown, local: boolean): StudioAction[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_STUDIO_ACTIONS) {
    throw new Error('STUDIO_INVALID_BATCH');
  }
  const actions = Array.from(value, (action: unknown, index: number) => {
    if (!isRecord(action) || !hasOwn(action, 'type') || typeof action.type !== 'string'
        || !hasOwn(actionFields, action.type)) {
      throw new Error(`STUDIO_INVALID_ACTION: ${index + 1}`);
    }
    const { type, ...fields } = action;
    if (!local && (type === 'materials' || type === 'artwork' || type === 'regionArtwork' || type === 'illustrationLocks' || type === 'illustrationBaseline')) {
      throw new Error('STUDIO_LOCAL_ACTION_ONLY');
    }
    if (!readFields(fields, actionFields[type as StudioActionType])) throw new Error(`STUDIO_INVALID_ACTION: ${index + 1}`);
    if (type === 'edit' && !isStudioPageEditScopeAllowed(action as unknown as StudioPageEdit)) {
      throw new Error(`STUDIO_INVALID_ACTION: ${index + 1}`);
    }
    if (type === 'layout' && fields.keepImageRegionId !== undefined && fields.preset !== 'single') {
      throw new Error(`STUDIO_INVALID_ACTION: ${index + 1}`);
    }
    if (type === 'editScript' && Array.isArray(fields.edits) && !fields.edits.length
        && fields.cover === undefined && fields.author === undefined) throw new Error(`STUDIO_INVALID_ACTION: ${index + 1}`);
    if (type === 'illustrate' && fields.candidateId !== undefined && fields.review !== true) throw new Error(`STUDIO_INVALID_ACTION: ${index + 1}`);
    if (type === 'illustrate' && fields.scene !== undefined && fields.regionId === undefined) throw new Error(`STUDIO_INVALID_ACTION: ${index + 1}`);
    return action as StudioAction;
  });
  if (JSON.stringify(actions).length > MAX_STUDIO_BATCH_LENGTH) throw new Error('STUDIO_BATCH_TOO_LARGE');
  if (!validStudioAutoRefinePlan(actions) || !validStudioRestylePlan(actions)) throw new Error('STUDIO_INVALID_BATCH');
  if (actions.length !== 1 && actions.some(action => action.type === 'scriptStructure' || action.type === 'editScenes' || action.type === 'illustrationLocks'
    || action.type === 'illustrationBaseline' || action.type === 'transferArtwork')) {
    throw new Error('STUDIO_INVALID_BATCH');
  }
  const scriptEdits = actions.filter(action => action.type === 'editScript');
  if (scriptEdits.length > 1 || (scriptEdits.length && actions.some(action => action.type !== 'editScript'
      && action.type !== 'edit' && action.type !== 'editCharacter'))) {
    throw new Error('STUDIO_INVALID_BATCH');
  }
  const roleEdits = actions.filter(action => action.type === 'editCharacter');
  if (new Set(roleEdits.map(action => action.characterId)).size !== roleEdits.length) {
    throw new Error('STUDIO_INVALID_BATCH');
  }
  return actions;
}

export function parseStudioActions(value: unknown): StudioAction[] {
  return parseActions(value, false);
}

export function parseLocalStudioActions(value: unknown): StudioAction[] {
  return parseActions(value, true);
}

export function requireStudioLanguage(expected: unknown, current: string) {
  if (typeof expected !== 'string' || expected !== current) throw new Error('STUDIO_LANGUAGE_CHANGED');
}
