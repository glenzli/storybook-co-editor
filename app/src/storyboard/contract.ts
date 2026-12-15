import type { ProjectState, StoryCharacter, TextReadabilityMode } from '../project/model';
import { isStoryboardPageId, isStoryCharacter, MAX_CHARACTER_DESCRIPTION_LENGTH, MAX_CHARACTER_NAME_LENGTH, MAX_STORY_CHARACTERS } from '../project/storyboard';
import { getStoryTags } from '../story/script';
import type { StoryImageLayer, StoryPage, StoryTextLayer } from '../utils/storyPageRenderer';
import type { useStudioModels } from '../components/studio/studioModels';

export type StudioAction =
  | { type: 'paginate'; cover: string; author: string; title: string | null; pages: { text: string; scene: string }[] }
  | { type: 'edit'; pageId: string; text?: string; scene?: string; offsetX?: number; offsetY?: number;
      color?: string; readability?: TextReadabilityMode; strength?: number; maxWidth?: number;
      brightness?: number; exposure?: number; temperature?: number; scale?: number }
  | { type: 'style'; style: string }
  | { type: 'illustrate'; pageId: string; instructions: string }
  | { type: 'select'; pageId: string }
  | { type: 'materials'; source?: string; references?: string[]; characters?: StoryCharacter[] }
  | { type: 'artwork'; pageId: string; filename: string };

export interface StudioPageContext {
  id: string;
  index: number;
  role: StoryPage['role'];
  number: number | null;
  text: string;
  scene: string;
  hasImage: boolean;
  printOnly: boolean;
  textStyle?: Omit<StoryTextLayer, 'id' | 'text'>;
  imageAdjustments: Omit<StoryImageLayer, 'source'>;
}

export interface StudioCharacterBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface StudioCharacterExtraction {
  pageId: string;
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
  canvasWidth: number;
  canvasHeight: number;
  author: string;
  style: string;
  referenceCount: number;
  characters: Pick<StoryCharacter, 'id' | 'name' | 'description'>[];
  pages: StudioPageContext[];
}

export type StudioActivity = 'idle' | 'working' | 'review';

export interface StudioDockProps {
  workspaceId: string;
  project: ProjectState;
  language: string;
  selectedIndex: number | null;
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
  apply: (actions: StudioAction[], expectedLastModified: string) => void;
  preview: (pageId?: string, signal?: AbortSignal) => Promise<string>;
  extractCharacterReferences: (pageId: string, boxes: (StudioCharacterBox | null)[], expectedLastModified: string, signal?: AbortSignal) => Promise<(string | undefined)[]>;
  context: () => StudioContext;
  undo: () => void;
  canUndo: boolean;
  registerImages: (handler: ((actions: StudioAction[]) => number) | null) => void;
}

type StudioActionType = StudioAction['type'];
type FieldRule = { validate: (value: unknown) => boolean; optional?: true };

export const MAX_STUDIO_PAGES = 120;
export const MAX_STUDIO_SOURCE_LENGTH = 256_000;
export const MAX_STUDIO_REFERENCES = 6;
export const STUDIO_CHARACTER_BOX_SCALE = 1000;

const MAX_STUDIO_ACTIONS = 120;
const MAX_STUDIO_BATCH_LENGTH = 512_000;
const boundedText = (limit: number) => (value: unknown) => (
  typeof value === 'string' && value.length <= limit && !value.includes('\0')
);
const pageText = (value: unknown) => typeof value === 'string' && boundedText(8_000)(value) && getStoryTags(value).length === 0;
const sceneText = boundedText(4_000);
const boundedNumber = (min: number, max: number) => (value: unknown) => (
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
);
export const isStudioImageFilename = (value: unknown): value is string => (
  typeof value === 'string' && value.length <= 255 && /^[\p{L}\p{N}_-][\p{L}\p{N} ()_.-]*\.(png|jpe?g|webp|gif|bmp|tiff?)$/iu.test(value)
);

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

const characterCoordinate = required(value => typeof value === 'number' && Number.isInteger(value)
  && value >= 0 && value <= STUDIO_CHARACTER_BOX_SCALE);

export function isStudioCharacterBox(value: unknown): value is StudioCharacterBox {
  if (!readFields(value, { left: characterCoordinate, top: characterCoordinate, right: characterCoordinate, bottom: characterCoordinate })) return false;
  const box = value as StudioCharacterBox;
  return box.left < box.right && box.top < box.bottom;
}

export function parseStudioCharacterExtraction(value: unknown, context: StudioContext): StudioCharacterExtraction | null {
  if (value === undefined || value === null) return null;
  const selectedPage = context.pages.find(page => page.id === context.selectedPageId);
  const knownIds = new Set(context.characters.map(character => character.id));
  const cardFields = {
    name: required(name => typeof name === 'string' && Boolean(name.trim()) && boundedText(MAX_CHARACTER_NAME_LENGTH)(name)),
    description: required(boundedText(MAX_CHARACTER_DESCRIPTION_LENGTH)),
    existingCharacterId: required(id => id === null || (isStoryboardPageId(id) && knownIds.has(id))),
    box: required(box => box === null || isStudioCharacterBox(box)),
  };
  if (!selectedPage?.hasImage || selectedPage.printOnly || !readFields(value, {
    pageId: required(id => isStoryboardPageId(id) && id === selectedPage.id),
    cards: required(cards => Array.isArray(cards) && cards.length <= MAX_STORY_CHARACTERS
      && Array.from(cards).every(card => readFields(card, cardFields))),
  })) throw new Error('STUDIO_INVALID_CHARACTER_EXTRACTION');

  const extraction = value as StudioCharacterExtraction;
  return { ...extraction, cards: extraction.cards.map(card => ({ ...card, name: card.name.trim() })) };
}

const actionFields: Record<StudioActionType, Record<string, FieldRule>> = {
  paginate: {
    cover: required(pageText),
    author: required(pageText),
    title: required(value => value === null || pageText(value)),
    pages: required(value => Array.isArray(value) && value.length > 0 && value.length <= MAX_STUDIO_PAGES
      && Array.from(value).every(page => readFields(page, { text: required(pageText), scene: required(sceneText) }))),
  },
  edit: {
    pageId: required(isStoryboardPageId), text: optional(pageText), scene: optional(sceneText),
    offsetX: optional(boundedNumber(-16_384, 16_384)), offsetY: optional(boundedNumber(-16_384, 16_384)),
    color: optional(value => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)),
    readability: optional(value => ['none', 'outline', 'halo', 'wash', 'panel'].includes(value as string)),
    strength: optional(boundedNumber(0, 100)), maxWidth: optional(boundedNumber(30, 96)),
    brightness: optional(boundedNumber(-100, 100)), exposure: optional(boundedNumber(-100, 100)),
    temperature: optional(boundedNumber(-100, 100)), scale: optional(boundedNumber(0.1, 3)),
  },
  style: { style: required(boundedText(8_000)) },
  illustrate: { pageId: required(isStoryboardPageId), instructions: required(boundedText(8_000)) },
  select: { pageId: required(isStoryboardPageId) },
  materials: {
    source: optional(boundedText(MAX_STUDIO_SOURCE_LENGTH)),
    references: optional(value => Array.isArray(value) && value.length <= MAX_STUDIO_REFERENCES
      && Array.from(value).every(isStudioImageFilename)),
    characters: optional(isCharacterList),
  },
  artwork: { pageId: required(isStoryboardPageId), filename: required(isStudioImageFilename) },
};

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
    if (!local && (type === 'materials' || type === 'artwork')) throw new Error('STUDIO_LOCAL_ACTION_ONLY');
    if (!readFields(fields, actionFields[type as StudioActionType])) throw new Error(`STUDIO_INVALID_ACTION: ${index + 1}`);
    return action as StudioAction;
  });
  if (JSON.stringify(actions).length > MAX_STUDIO_BATCH_LENGTH) throw new Error('STUDIO_BATCH_TOO_LARGE');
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
