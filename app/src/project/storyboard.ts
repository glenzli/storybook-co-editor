import { isProjectRecord } from './history';
import type { IllustrationContinuity, ProjectState, Storyboard, StoryCharacter } from './model';

const PLACEHOLDER_PREFIX = 'blank://story-';
export const MAX_STORY_CHARACTERS = 16;
export const MAX_CHARACTER_NAME_LENGTH = 80;
export const MAX_CHARACTER_DESCRIPTION_LENGTH = 1000;
export const MAX_ILLUSTRATION_CONTINUITY_REQUIREMENTS = 12;
export const MAX_ILLUSTRATION_REQUIREMENT_LENGTH = 500;

type StoredStoryboardState = Pick<ProjectState, 'storyboard' | 'visible_images' | 'page_compositions'>;
type NormalizedStoryboard = Storyboard & { characters: StoryCharacter[] };

export function isStoryboardPageId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,96}$/.test(value)
    && !Object.prototype.hasOwnProperty.call(Object.prototype, value);
}

export function isStoryPlaceholder(filename: string): boolean {
  return filename.startsWith(PLACEHOLDER_PREFIX);
}

export function newStoryPageId(planned = false): string {
  return `${planned ? 'draft' : 'page'}-${crypto.randomUUID()}`;
}

export function storyPlaceholder(pageId: string): string {
  return `${PLACEHOLDER_PREFIX}${pageId}`;
}

export function isStoryboardReferenceFilename(value: unknown): value is string {
  return typeof value === 'string' && /^style-ref-[0-9a-f]{64}\.(png|jpg|webp|gif)$/.test(value);
}

export function isStoryCharacter(value: unknown): value is StoryCharacter {
  return isProjectRecord(value)
    && Object.keys(value).every(key => ['id', 'name', 'description', 'reference'].includes(key))
    && isStoryboardPageId(value.id)
    && typeof value.name === 'string' && Boolean(value.name.trim())
    && value.name.length <= MAX_CHARACTER_NAME_LENGTH && !value.name.includes('\0')
    && typeof value.description === 'string' && value.description.length <= MAX_CHARACTER_DESCRIPTION_LENGTH
    && !value.description.includes('\0')
    && (value.reference === undefined || isStoryboardReferenceFilename(value.reference));
}

function readCharacters(value: unknown): StoryCharacter[] {
  if (!Array.isArray(value)) return [];
  const characters: StoryCharacter[] = [];
  const ids = new Set<string>();
  for (const character of value) {
    if (characters.length === MAX_STORY_CHARACTERS) break;
    if (!isStoryCharacter(character) || ids.has(character.id)) continue;
    ids.add(character.id);
    const { id, name, description, reference } = character;
    characters.push({ id, name: name.trim(), description, ...(reference && { reference }) });
  }
  return characters;
}

export function isIllustrationContinuityRequirements(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= MAX_ILLUSTRATION_CONTINUITY_REQUIREMENTS
    && Array.from(value).every(text => typeof text === 'string' && text.trim().length > 0
      && text.length <= MAX_ILLUSTRATION_REQUIREMENT_LENGTH && !text.includes('\0'))
    && new Set(value.map(text => text.trim())).size === value.length;
}

export function isIllustrationLockedRequirements(value: unknown): value is string[] {
  return Array.isArray(value) && (!value.length || (isIllustrationContinuityRequirements(value)
    && value.every(text => !/[\uD800-\uDFFF]/u.test(text))));
}

function readIllustrationLocks(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const locks = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== 'string') continue;
    const text = raw.trim();
    if (isIllustrationLockedRequirements([text])) locks.add(text);
    if (locks.size === MAX_ILLUSTRATION_CONTINUITY_REQUIREMENTS) break;
  }
  return [...locks];
}

function readContinuity(state: StoredStoryboardState, pageIds: string[]): Storyboard['illustration_continuity'] {
  const stored = state.storyboard?.illustration_continuity;
  if (!isProjectRecord(stored)) return undefined;
  const pages: NonNullable<Storyboard['illustration_continuity']> = {};
  pageIds.forEach((pageId, index) => {
    const targets = stored[pageId];
    if (!isProjectRecord(targets)) return;
    const composition = state.page_compositions?.[pageId];
    const sources = composition
      ? (Array.isArray(composition.image_regions) ? composition.image_regions.filter(isProjectRecord).map(region => [region.id, region.source] as const) : [])
      : [['@page', state.visible_images[index]] as const];
    const active: Record<string, IllustrationContinuity> = {};
    for (const [target, image] of sources) {
      const entry = targets[target];
      if ((target === '@page' || isStoryboardPageId(target)) && typeof image === 'string' && image && !image.startsWith('blank://')
          && isProjectRecord(entry) && entry.image === image) {
        const requirements = isIllustrationContinuityRequirements(entry.requirements) ? entry.requirements.map(text => text.trim()) : [];
        const locks = readIllustrationLocks(entry.locked_requirements);
        if (requirements.length || locks.length) active[target] = { image, requirements, ...(locks.length && { locked_requirements: locks }) };
      }
    }
    if (Object.keys(active).length > 0) pages[pageId] = active;
  });
  return Object.keys(pages).length > 0 ? pages : undefined;
}

export function storyboardStyleReferences(board: Pick<Storyboard, 'preset_style_sample' | 'references'>): string[] {
  return [...new Set(board.preset_style_sample ? [board.preset_style_sample, ...board.references] : board.references)];
}

export function getIllustrationContinuity(board: Pick<Storyboard, 'illustration_continuity'>, pageId: string, regionId?: string) {
  return board.illustration_continuity?.[pageId]?.[regionId ?? '@page'];
}

export function withIllustrationContinuity(state: ProjectState, pageId: string, regionId: string | undefined,
  image: string, requirements: string[], lockedRequirements?: string[]): ProjectState {
  const board = getStoryboard(state);
  const existing = board.illustration_continuity ?? {};
  const details = { image, requirements, locked_requirements: lockedRequirements };
  const continuity = { ...existing, [pageId]: { ...existing[pageId], [regionId ?? '@page']: details } };
  return { ...state, storyboard: getStoryboard({ ...state, storyboard: { ...board, illustration_continuity: continuity } }) };
}

/** Normalize stored materials and preserve valid IDs already stored alongside page sources. */
export function getStoryboard(state: StoredStoryboardState): NormalizedStoryboard {
  const current = state.storyboard;
  const assigned = new Set<string>();
  const storedIds = Array.isArray(current?.page_ids) ? current.page_ids : [];
  const reserved = new Set(storedIds.filter(isStoryboardPageId));
  const pageIds = state.visible_images.map((filename, index) => {
    const stored = storedIds[index];
    const placeholderId = isStoryPlaceholder(filename) ? filename.slice(PLACEHOLDER_PREFIX.length) : null;
    let id = isStoryboardPageId(stored) && !assigned.has(stored) ? stored : null;
    if (!id && isStoryboardPageId(placeholderId) && !assigned.has(placeholderId) && !reserved.has(placeholderId)) {
      id = placeholderId;
    }
    if (!id) {
      const legacyId = `legacy-${index + 1}`;
      id = legacyId;
      let suffix = 0;
      while (assigned.has(id) || reserved.has(id)) id = `${legacyId}-${++suffix}`;
    }
    assigned.add(id);
    return id;
  });
  const continuity = readContinuity(state, pageIds);
  return {
    page_ids: pageIds,
    scenes: Object.fromEntries(pageIds.flatMap(id => (
      typeof current?.scenes?.[id] === 'string' ? [[id, current.scenes[id]]] : []
    ))),
    source: typeof current?.source === 'string' ? current.source : '',
    style: typeof current?.style === 'string' ? current.style : '',
    references: Array.isArray(current?.references) ? current.references.filter(ref => typeof ref === 'string') : [],
    characters: readCharacters(current?.characters),
    ...(isStoryboardReferenceFilename(current?.preset_style_sample) && { preset_style_sample: current.preset_style_sample }),
    ...(continuity && { illustration_continuity: continuity }),
  };
}
