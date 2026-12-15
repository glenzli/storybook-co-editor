import { getStoryboard, isStoryboardReferenceFilename, MAX_STORY_CHARACTERS } from '../../project/storyboard';
import type { StudioCharacterBox, StudioCharacterExtraction, StudioContext, StudioDockProps } from '../../storyboard/contract';
import { sameStudioRevision } from './studioRequests';

export interface CharacterExtractionSummary {
  added: number;
  updated: number;
  references: number;
  missingReferences: number;
  skipped: number;
}

type ExtractionHost = Pick<StudioDockProps, 'context' | 'project' | 'apply' | 'extractCharacterReferences'>;

function normalizedName(name: string) {
  return name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

export async function applyStudioCharacterExtraction(
  getHost: () => ExtractionHost,
  extraction: StudioCharacterExtraction,
  target: { context: StudioContext; sourceImage: string | undefined; hasPreview: boolean },
  signal: AbortSignal,
): Promise<CharacterExtractionSummary> {
  const { context, sourceImage, hasPreview } = target;
  const { pageId, cards } = extraction;
  const requireCurrentPage = () => {
    signal.throwIfAborted();
    const host = getHost();
    const current = host.context();
    const page = current.pages.find(candidate => candidate.id === pageId);
    if (!sameStudioRevision(context, current) || context.selectedPageId !== pageId
        || host.project.last_modified !== context.lastModified || !page?.hasImage || page.printOnly
        || !sourceImage || host.project.visible_images[page.index] !== sourceImage) {
      throw new Error('STUDIO_CHARACTER_EXTRACTION_STALE');
    }
    return host;
  };

  const host = requireCurrentPage();
  const before = getStoryboard(host.project).characters;
  const next = [...before];
  const indexesById = new Map(before.map((card, index) => [card.id, index]));
  const indexesByName = new Map<string, number | null>();
  const rememberName = (name: string, index: number) => {
    const prior = indexesByName.get(name);
    indexesByName.set(name, prior === undefined || prior === index ? index : null);
  };
  before.forEach((card, index) => rememberName(normalizedName(card.name), index));
  for (const candidate of cards) {
    const index = indexesById.get(candidate.existingCharacterId ?? '');
    if (index !== undefined) rememberName(normalizedName(candidate.name), index);
  }

  const matched = new Map<number, StudioCharacterBox | null>();
  const skipped = new Set<string>();
  for (const candidate of cards) {
    const name = candidate.name.trim();
    const key = normalizedName(name);
    const stableIndex = indexesById.get(candidate.existingCharacterId ?? '');
    const found = stableIndex ?? indexesByName.get(key);
    if (found === null || (found === undefined && next.length >= MAX_STORY_CHARACTERS)) {
      skipped.add(key);
      continue;
    }
    const index = found ?? next.length;
    const description = candidate.description.trim();
    if (found === undefined) {
      next.push({ id: crypto.randomUUID(), name, description });
    } else if (!next[index].description.trim() && description) {
      next[index] = { ...next[index], description };
    }
    skipped.delete(key);
    rememberName(key, index);
    matched.set(index, matched.get(index) ?? candidate.box);
  }

  const crops = [...matched].flatMap(([index, box]) => hasPreview && box && !next[index].reference ? [{ index, box }] : []);
  let references = 0;
  if (crops.length) {
    const imported = await host.extractCharacterReferences(pageId, crops.map(crop => crop.box), context.lastModified, signal);
    crops.forEach(({ index }, offset) => {
      const reference = imported[offset];
      if (isStoryboardReferenceFilename(reference)) {
        next[index] = { ...next[index], reference };
        references += 1;
      }
    });
  }

  const live = requireCurrentPage();
  const added = next.length - before.length;
  const updated = before.filter((card, index) => next[index] !== card).length;
  if (added || updated) live.apply([{ type: 'materials', characters: next }], context.lastModified);
  return {
    added, updated, references, skipped: skipped.size,
    missingReferences: [...matched.keys()].filter(index => !next[index].reference).length,
  };
}
