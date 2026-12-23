import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { open } from '@tauri-apps/plugin-dialog';
import type { ImageImportAnchor, ImageImportMode, ImageImportResult, ImportedImage } from './localImageImport';

interface ImportSummary {
  added: number;
  duplicates: number;
  trashed: number;
}

export interface ImportFeedback extends ImportSummary {
  failures: ImageImportResult['failures'];
  error?: string;
  mode?: ImageImportMode;
}

export type ImageDropRoute = { mode: 'artwork' | 'new-pages'; anchor: ImageImportAnchor } | { error: string };

function inStudio(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('[data-storybook-studio]'));
}

export function useLocalImageImport({ workspaceId, enabled, getAnchor, getDropRoute, readClipboard, onImported, dialogTitle }: {
  workspaceId: string | null;
  enabled: boolean;
  getAnchor: (mode: ImageImportMode) => ImageImportAnchor | undefined;
  getDropRoute: (target: Element | null) => ImageDropRoute | undefined;
  readClipboard: (workspaceId: string) => Promise<ImageImportResult>;
  onImported: (images: ImportedImage[], anchor: ImageImportAnchor, mode: ImageImportMode) => ImportSummary;
  dialogTitle: string;
}) {
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState<'artwork' | 'new-pages' | 'unavailable' | null>(null);
  const [feedback, setFeedback] = useState<ImportFeedback | null>(null);
  const context = useRef({ workspaceId, enabled, getAnchor, getDropRoute, readClipboard, onImported, dialogTitle });
  const running = useRef(false);
  const mounted = useRef(false);

  useEffect(() => {
    context.current = { workspaceId, enabled, getAnchor, getDropRoute, readClipboard, onImported, dialogTitle };
  }, [workspaceId, enabled, getAnchor, getDropRoute, readClipboard, onImported, dialogTitle]);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const reportError = useCallback((error: string) => {
    setFeedback({ added: 0, duplicates: 0, trashed: 0, failures: [], error });
  }, []);

  const run = useCallback(async (
    operation: (workspace: string, anchor: ImageImportAnchor) => Promise<ImageImportResult | null>,
    mode: ImageImportMode,
    explicitAnchor?: ImageImportAnchor,
  ) => {
    const initial = context.current;
    if (!initial.enabled || !initial.workspaceId || running.current) return;
    const workspace = initial.workspaceId;
    const anchor = explicitAnchor ?? initial.getAnchor(mode);
    if (!anchor) { reportError('IMAGE_IMPORT_ARTWORK_TARGET_REQUIRED'); return; }
    running.current = true;
    setDragging(null);
    setBusy(true);
    setFeedback(null);
    try {
      const result = await operation(workspace, anchor);
      if (!result || !mounted.current || context.current.workspaceId !== workspace) return;
      const summary = context.current.onImported(result.images, anchor, mode);
      setFeedback({ ...summary, failures: result.failures, mode });
    } catch (error) {
      if (!mounted.current || context.current.workspaceId !== workspace) return;
      const message = error instanceof Error ? error.message : String(error);
      reportError(message);
    } finally {
      running.current = false;
      if (mounted.current) setBusy(false);
    }
  }, [reportError]);

  const importFiles = useCallback((paths: string[], mode: ImageImportMode, anchor: ImageImportAnchor) => run(workspace => {
    if (mode !== 'new-pages' && paths.length > 1) throw new Error('IMAGE_IMPORT_REGION_SINGLE');
    return invoke<ImageImportResult>('import_local_images', { workspaceId: workspace, paths });
  }, mode, anchor), [run]);

  const chooseFiles = useCallback((mode: ImageImportMode, anchor?: ImageImportAnchor) => run(async workspace => {
    const paths = await open({
      title: context.current.dialogTitle,
      multiple: mode === 'new-pages',
      filters: [{ name: context.current.dialogTitle, extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tif', 'tiff'] }],
    });
    if (!paths || (Array.isArray(paths) && paths.length === 0)) return null;
    if (!mounted.current || context.current.workspaceId !== workspace) return null;
    return invoke<ImageImportResult>('import_local_images', {
      workspaceId: workspace,
      paths: typeof paths === 'string' ? [paths] : paths,
    });
  }, mode, anchor), [run]);

  const pasteImage = useCallback((mode: ImageImportMode, anchor?: ImageImportAnchor) => run(workspace => (
    context.current.readClipboard(workspace)
  ), mode, anchor), [run]);

  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    let manuscriptDrag = false;
    getCurrentWebview().onDragDropEvent(event => {
      if (disposed) return;
      const payload = event.payload;
      if (payload.type === 'leave') {
        manuscriptDrag = false;
        setDragging(null);
        return;
      }
      if (payload.type === 'enter' || payload.type === 'drop') {
        manuscriptDrag = payload.paths.some(path => /\.(txt|md|docx)$/i.test(path));
      }
      if (payload.type === 'drop') setDragging(null);
      const { x, y } = payload.position;
      const target = document.elementFromPoint(x / window.devicePixelRatio, y / window.devicePixelRatio);
      const studioTarget = inStudio(target)
        || (manuscriptDrag && context.current.enabled && Boolean(target?.closest('[data-conversation-sidebar]')));
      if (payload.type === 'drop') manuscriptDrag = false;
      if (studioTarget) {
        setDragging(null);
        if (payload.type === 'drop') {
          window.dispatchEvent(new CustomEvent('storybook-studio-drop', { detail: { paths: payload.paths } }));
        }
        return;
      }
      if (!context.current.enabled || running.current) return;
      const route = context.current.getDropRoute(target);
      if (payload.type === 'drop') {
        if (route && 'mode' in route) void importFiles(payload.paths, route.mode, route.anchor);
        else if (route?.error) reportError(route.error);
      } else setDragging(route ? 'mode' in route ? route.mode : 'unavailable' : null);
    }).then(unlisten => {
      if (disposed) unlisten();
      else stop = unlisten;
    }).catch(error => console.error('Could not listen for image drops', error));
    return () => { disposed = true; stop?.(); };
  }, [importFiles, reportError]);

  return { busy, dragging, feedback, chooseFiles, pasteImage, reportError, dismissFeedback: () => setFeedback(null) };
}
