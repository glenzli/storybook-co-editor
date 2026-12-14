import type { ProjectState, Storyboard } from './model';

const PLACEHOLDER_PREFIX = 'blank://story-';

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

/** Migrate once at load and preserve valid IDs already stored alongside page sources. */
export function getStoryboard(state: Pick<ProjectState, 'storyboard' | 'visible_images'>): Storyboard {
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
  return {
    page_ids: pageIds,
    scenes: Object.fromEntries(pageIds.flatMap(id => (
      typeof current?.scenes?.[id] === 'string' ? [[id, current.scenes[id]]] : []
    ))),
    source: typeof current?.source === 'string' ? current.source : '',
    style: typeof current?.style === 'string' ? current.style : '',
    references: Array.isArray(current?.references) ? current.references.filter(ref => typeof ref === 'string') : [],
  };
}
