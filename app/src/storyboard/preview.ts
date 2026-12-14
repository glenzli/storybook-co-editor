import { resolveProjectLanguageState } from '../project/languages';
import type { ProjectInfo } from '../project/model';
import { isPagePrintOnly } from '../project/pageSettings';
import { getStoryboard } from '../project/storyboard';
import { parseStoryScript } from '../story/script';
import { waitForProjectFonts } from '../utils/fonts';
import { buildStoryPages, renderStoryPageToCanvas } from '../utils/storyPageRenderer';
import type { StudioContext } from './contract';

export function workspaceImageUrl(filename: string): string {
  return filename.startsWith('blank://') ? filename : `http://127.0.0.1:14320/images/${encodeURIComponent(filename)}`;
}

export function buildStudioContext(snapshot: ProjectInfo, language: string, selectedPageId: string | null): StudioContext {
  const state = resolveProjectLanguageState(snapshot.state, language);
  const board = getStoryboard(state);
  const script = parseStoryScript(state.global_script || '');
  return {
    workspaceId: snapshot.workspace_id,
    lastModified: state.last_modified,
    language,
    selectedPageId,
    canvasWidth: state.canvas_width,
    canvasHeight: state.canvas_height,
    author: script.author,
    style: board.style,
    referenceCount: board.references.length,
    pages: buildStoryPages(state).map(page => {
      const id = board.page_ids[page.index];
      const { source, ...imageAdjustments } = page.image;
      const main = page.textLayers.find(layer => layer.id === 'main');
      const textStyle = main && {
        color: main.color,
        effects: main.effects,
        fontFamily: main.fontFamily,
        fontSize: main.fontSize,
        fontWeight: main.fontWeight,
        maxWidthPercent: main.maxWidthPercent,
        offsetX: main.offsetX,
        offsetY: main.offsetY,
        readabilityMode: main.readabilityMode,
        readabilityStrength: main.readabilityStrength,
      };
      return {
        id,
        index: page.index,
        role: page.role,
        number: page.role === 'body' ? page.index - Number(script.hasTitle) : null,
        text: main?.text || '',
        scene: board.scenes[id] || '',
        hasImage: !source.startsWith('blank://'),
        printOnly: isPagePrintOnly(state, page.index),
        textStyle,
        imageAdjustments,
      };
    }),
  };
}

export async function previewWorkspacePage(snapshot: ProjectInfo, language: string, pageId: string): Promise<string> {
  const state = resolveProjectLanguageState(snapshot.state, language);
  const index = getStoryboard(state).page_ids.indexOf(pageId);
  if (index === -1) throw new Error(`STUDIO_PAGE_MISSING: ${pageId}`);
  const pages = buildStoryPages(state, state.visible_images.map(workspaceImageUrl));
  try {
    await waitForProjectFonts(state);
    // Keep the render and its intermediate artwork raster bounded before PNG encoding.
    const canvas = await renderStoryPageToCanvas(pages[index], 640);
    try {
      return canvas.toDataURL('image/png');
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  } catch {
    throw new Error('STUDIO_PREVIEW_FAILED');
  }
}
