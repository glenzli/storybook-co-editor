import { getDefaultProjectLanguage, getProjectLanguage, getProjectLanguageTags, updateProjectLanguage } from '../project/languages';
import type { ProjectState } from '../project/model';
import { getArtworkTrashAfterChange } from '../project/pageComposition';
import { getStoryboard, newStoryPageId, storyPlaceholder } from '../project/storyboard';
import { parseStoryScript, replaceStoryPageText } from '../story/script';
import { changePageCollection, getFrontMatterPageCount, getPageInsertionRange, pageHasArtwork } from './pageCollection';
import { parseScriptPages, remapScriptEdition } from './scriptPages';

export interface ScriptPagePlacement {
  pageId: string;
  side: 'before' | 'after';
}

type PageInsertion = { action: 'insert'; at?: ScriptPagePlacement; text?: string; scene?: string };
export type ScriptPageOperation = PageInsertion
  | { action: 'move'; pageId: string; at: ScriptPagePlacement }
  | { action: 'delete'; pageId: string };

export interface ScriptPageRemoval {
  removed: number;
  removedWithArtwork: number;
  removedWithTranslations: number;
}

/** Applying Raw can materialize pages that exist only in an older primary script. */
export function scriptStructureRawReviewEdition(state: ProjectState): string | undefined {
  const limit = Math.max(getFrontMatterPageCount(state), state.visible_images.length);
  const primary = getDefaultProjectLanguage(state);
  return getProjectLanguageTags(state).find(language => {
    const { script } = getProjectLanguage(state, language);
    const parsed = parseScriptPages(script, Number.MAX_SAFE_INTEGER);
    return !parsed.ok || language === primary
      && [...parsed.pages.body.keys()].some(page => page + Number(parsed.pages.hasTitle) >= limit);
  });
}

function insertionSlot(pages: string[], front: number, back: number, at?: ScriptPagePlacement): number {
  if (!at) return pages.length - back;
  const anchor = pages.indexOf(at.pageId);
  if (anchor < 0) throw new Error(`STUDIO_PAGE_MISSING: ${at.pageId}`);
  const slot = anchor + Number(at.side === 'after');
  if (slot < front || slot > pages.length - back) throw new Error('SCRIPT_FIXED_PAGE');
  return slot;
}

export function retainScriptBodySlots(state: ProjectState, language: string, script: string): string {
  if (language !== getDefaultProjectLanguage(state)) return script;
  const { last } = getPageInsertionRange(state);
  const parsed = parseStoryScript(script);
  // An image-only legacy project may already have uncaptioned physical pages.
  // Record their empty slots so applying the Raw script preserves every page.
  for (let index = 1 + Number(parsed.hasTitle); index < last; index += 1) {
    if (!parsed.pageRegions.has(index)) script = replaceStoryPageText(script, index, '', true);
  }
  return script;
}

/** Build one undoable edit by page ID. Page numbers in each saved script are derived from the resulting order. */
export function applyScriptStructure(state: ProjectState, language: string, operations: readonly ScriptPageOperation[], restoredPageId?: string) {
  const reviewEdition = scriptStructureRawReviewEdition(state);
  if (reviewEdition) throw new Error(`SCRIPT_STRUCTURE_REVIEW_RAW|${reviewEdition}`);
  const editions = getProjectLanguageTags(state);
  if (!editions.includes(language)) throw new Error('STUDIO_LANGUAGE_CHANGED');
  const primary = getDefaultProjectLanguage(state);
  const original = getStoryboard(state).page_ids;
  const pages = [...original];
  const { first, last } = getPageInsertionRange(state);
  const back = original.length - last;
  const inserts = new Map<string, PageInsertion>();

  for (const operation of operations) {
    if (operation.action === 'insert') {
      const slot = insertionSlot(pages, first, back, operation.at);
      const id = restoredPageId ?? newStoryPageId(true);
      if (pages.includes(id)) throw new Error('VERSION_HISTORY_PAGE_EXISTS');
      pages.splice(slot, 0, id);
      inserts.set(id, operation);
      continue;
    }
    const from = pages.indexOf(operation.pageId);
    if (from < 0) throw new Error(`STUDIO_PAGE_MISSING: ${operation.pageId}`);
    if (from < first || from >= pages.length - back) throw new Error('SCRIPT_FIXED_PAGE');
    if (operation.action === 'delete') {
      pages.splice(from, 1);
    } else {
      const slot = insertionSlot(pages, first, back, operation.at);
      pages.splice(from, 1);
      pages.splice(slot - Number(from < slot), 0, operation.pageId);
    }
  }

  if (pages.length === original.length && pages.every((id, index) => id === original[index])) {
    return { state, removed: 0, removedWithArtwork: 0, removedWithTranslations: 0 };
  }
  const missingFront = getFrontMatterPageCount(state) - first;
  if (inserts.size > 0 && missingFront > 0) {
    pages.splice(first, 0, ...Array.from({ length: missingFront }, () => newStoryPageId(true)));
  }
  const oldIndexes = new Map(original.map((id, index) => [id, index]));
  const newIndexes = new Map(pages.map((id, index) => [id, index]));
  const sources = pages.map(id => state.visible_images[oldIndexes.get(id) ?? -1] ?? storyPlaceholder(id));
  const retained = new Map(original.flatMap((id, index) => {
    const target = newIndexes.get(id);
    return target === undefined ? [] : [[index, target] as const];
  }));
  const removedIndexes = original.flatMap((id, index) => newIndexes.has(id) ? [] : [index]);
  const updates = changePageCollection(state, sources, index => retained.get(index) ?? null, pages, false);
  let next = { ...state, ...updates };
  const removedWithTranslations = new Set<number>();
  const sharedTitle = parseStoryScript(getProjectLanguage(state, primary).script).hasTitle;
  for (const edition of editions) {
    const { script } = getProjectLanguage(state, edition);
    const remapped = remapScriptEdition(script, edition, sharedTitle, original.length, pages.length,
      retained, edition === primary ? new Set() : removedWithTranslations, true);
    if ('issue' in remapped) throw new Error(`SCRIPT_STRUCTURE_REVIEW_RAW|${edition}`);
    if (remapped.script !== script) next = { ...next, ...updateProjectLanguage(next, edition, { script: remapped.script }) };
  }

  let selection: string | undefined;
  const primaryScript = getProjectLanguage(next, primary).script;
  const withSlots = retainScriptBodySlots(next, primary, primaryScript);
  if (withSlots !== primaryScript) next = { ...next, ...updateProjectLanguage(next, primary, { script: withSlots }) };
  let script = getProjectLanguage(next, language).script;
  const board = getStoryboard(next);
  for (const [id, operation] of inserts) {
    const index = newIndexes.get(id);
    if (index === undefined) continue;
    if (operation.text) script = replaceStoryPageText(script, index, operation.text, true);
    if (operation.scene?.trim()) board.scenes[id] = operation.scene.trim();
    selection = id;
  }
  if (script !== getProjectLanguage(next, language).script) next = { ...next, ...updateProjectLanguage(next, language, { script }) };
  if (!state.languages?.[primary] && typeof state.global_script === 'string') {
    next.global_script = getProjectLanguage(next, primary).script;
  }
  next = { ...next, storyboard: board };
  const problemEdition = scriptStructureRawReviewEdition(next);
  if (problemEdition) throw new Error(`SCRIPT_STRUCTURE_REVIEW_RAW|${problemEdition}`);
  if (removedIndexes.length > 0) next = { ...next, trashed_images: getArtworkTrashAfterChange(state, next) };
  return { state: next, selectedPageId: selection, removed: removedIndexes.length,
    removedWithArtwork: removedIndexes.filter(index => pageHasArtwork(state, index)).length,
    removedWithTranslations: removedWithTranslations.size };
}
