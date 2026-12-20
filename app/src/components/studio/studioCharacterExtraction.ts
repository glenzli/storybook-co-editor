import { sameProjectValue } from '../../project/history';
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

type ExtractionHost = Pick<StudioDockProps, 'context' | 'getProjectSnapshot' | 'apply' | 'extractCharacterReferences'>;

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
  const cropSource = extraction.cropSource === 'artwork' ? 'artwork' : extraction.cropSource !== null && hasPreview ? 'preview' : undefined;
  const requireCurrentPage = () => {
    signal.throwIfAborted();
    const host = getHost();
    const current = host.context();
    const snapshot = host.getProjectSnapshot();
    const page = current.pages.find(candidate => candidate.id === pageId);
    const capturedPage = context.pages.find(candidate => candidate.id === pageId);
    if (!sameStudioRevision(context, current) || snapshot?.workspace_id !== context.workspaceId
        || snapshot.state.last_modified !== context.lastModified || !page?.hasImage
        || !sameProjectValue(capturedPage, page) || !sourceImage || snapshot.state.visible_images[page.index] !== sourceImage) {
      throw new Error('STUDIO_CHARACTER_EXTRACTION_STALE');
    }
    return { host, project: snapshot.state };
  };

  const { host, project } = requireCurrentPage();
  const before = getStoryboard(project).characters;
  const next = [...before];
  const indexesById = new Map(before.map((card, index) => [card.id, index]));
  const newNames = new Set<string>();
  const matched = new Map<number, StudioCharacterBox | null>();
  const skipped = new Set<string>();
  for (const candidate of cards) {
    const name = candidate.name.trim();
    const key = normalizedName(name);
    const nameMatches = before.filter(card => normalizedName(card.name) === key);
    const found = candidate.existingCharacterId === null ? undefined : indexesById.get(candidate.existingCharacterId);
    if (candidate.existingCharacterId !== null) {
      if (found === undefined || (nameMatches.length > 0 && !nameMatches.some(card => card.id === candidate.existingCharacterId))) {
        throw new Error('STUDIO_INVALID_CHARACTER_EXTRACTION');
      }
    } else {
      if (nameMatches.length || newNames.has(key)) throw new Error('STUDIO_INVALID_CHARACTER_EXTRACTION');
      newNames.add(key);
      if (next.length >= MAX_STORY_CHARACTERS) {
        skipped.add(key);
        continue;
      }
    }
    const index = found ?? next.length;
    const description = candidate.description.trim();
    if (found === undefined) {
      next.push({ id: crypto.randomUUID(), name, description });
    } else if (!next[index].description.trim() && description) {
      next[index] = { ...next[index], description };
    }
    matched.set(index, matched.get(index) ?? candidate.box);
  }

  const crops = [...matched].flatMap(([index, box]) => cropSource && box && !next[index].reference ? [{ index, box }] : []);
  let references = 0;
  if (crops.length) {
    const imported = await host.extractCharacterReferences(pageId, crops.map(crop => crop.box), context.lastModified, signal, cropSource);
    crops.forEach(({ index }, offset) => {
      const reference = imported[offset];
      if (isStoryboardReferenceFilename(reference)) {
        next[index] = { ...next[index], reference };
        references += 1;
      }
    });
  }

  const live = requireCurrentPage();
  if (!sameProjectValue(before, getStoryboard(live.project).characters)) throw new Error('STUDIO_CHARACTER_EXTRACTION_STALE');
  const added = next.length - before.length;
  const updated = before.filter((card, index) => next[index] !== card).length;
  if (added || updated) live.host.apply([{ type: 'materials', characters: next }], context.lastModified);
  return {
    added, updated, references, skipped: skipped.size,
    missingReferences: [...matched.keys()].filter(index => !next[index].reference).length,
  };
}
