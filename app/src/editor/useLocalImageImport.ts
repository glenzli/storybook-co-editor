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
}

function isTextTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(
    'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]',
  ));
}

function inStudio(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('[data-storybook-studio]'));
}

function isRegionImport(mode: ImageImportMode, anchor: ImageImportAnchor): boolean {
  return mode === 'region' || (mode === 'fill-or-insert' && Boolean(anchor.regionId));
}

export function useLocalImageImport({ workspaceId, enabled, getAnchor, onImported, dialogTitle }: {
  workspaceId: string | null;
  enabled: boolean;
  getAnchor: () => ImageImportAnchor;
  onImported: (images: ImportedImage[], anchor: ImageImportAnchor, mode: ImageImportMode) => ImportSummary;
  dialogTitle: string;
}) {
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [feedback, setFeedback] = useState<ImportFeedback | null>(null);
  const context = useRef({ workspaceId, enabled, getAnchor, onImported, dialogTitle });
  const running = useRef(false);
  const mounted = useRef(false);

  useEffect(() => {
    context.current = { workspaceId, enabled, getAnchor, onImported, dialogTitle };
  }, [workspaceId, enabled, getAnchor, onImported, dialogTitle]);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const run = useCallback(async (
    operation: (workspace: string, anchor: ImageImportAnchor) => Promise<ImageImportResult | null>,
    mode: ImageImportMode = 'fill-or-insert',
    quietIfEmpty = false,
  ) => {
    const initial = context.current;
    if (!initial.enabled || !initial.workspaceId || running.current) return;
    const workspace = initial.workspaceId;
    const anchor = initial.getAnchor();
    running.current = true;
    setDragging(false);
    setBusy(true);
    setFeedback(null);
    try {
      const result = await operation(workspace, anchor);
      if (!result || !mounted.current || context.current.workspaceId !== workspace) return;
      const summary = context.current.onImported(result.images, anchor, mode);
      setFeedback({ ...summary, failures: result.failures });
    } catch (error) {
      if (!mounted.current || context.current.workspaceId !== workspace) return;
      const message = error instanceof Error ? error.message : String(error);
      if (!quietIfEmpty || message !== 'IMAGE_IMPORT_CLIPBOARD_EMPTY') {
        setFeedback({ added: 0, duplicates: 0, trashed: 0, failures: [], error: message });
      }
    } finally {
      running.current = false;
      if (mounted.current) setBusy(false);
    }
  }, []);

  const importFiles = useCallback((paths: string[]) => run((workspace, anchor) => {
    if (isRegionImport('fill-or-insert', anchor) && paths.length > 1) throw new Error('IMAGE_IMPORT_REGION_SINGLE');
    return invoke<ImageImportResult>('import_local_images', { workspaceId: workspace, paths });
  }), [run]);

  const chooseFiles = useCallback((mode: ImageImportMode = 'fill-or-insert') => run(async (workspace, anchor) => {
    const paths = await open({
      title: context.current.dialogTitle,
      multiple: !isRegionImport(mode, anchor),
      filters: [{ name: context.current.dialogTitle, extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tif', 'tiff'] }],
    });
    if (!paths || (Array.isArray(paths) && paths.length === 0)) return null;
    if (!mounted.current || context.current.workspaceId !== workspace) return null;
    return invoke<ImageImportResult>('import_local_images', {
      workspaceId: workspace,
      paths: typeof paths === 'string' ? [paths] : paths,
    });
  }, mode), [run]);

  const pasteImage = useCallback((quietIfEmpty = false, mode: ImageImportMode = 'fill-or-insert') => run(workspace => (
    invoke<ImageImportResult>('import_clipboard_image', { workspaceId: workspace })
  ), mode, quietIfEmpty), [run]);

  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    let manuscriptDrag = false;
    getCurrentWebview().onDragDropEvent(event => {
      if (disposed) return;
      const payload = event.payload;
      if (payload.type === 'leave') {
        manuscriptDrag = false;
        setDragging(false);
        return;
      }
      if (payload.type === 'enter' || payload.type === 'drop') {
        manuscriptDrag = payload.paths.some(path => /\.(txt|md|docx)$/i.test(path));
      }
      if (payload.type === 'drop') setDragging(false);
      const { x, y } = payload.position;
      const target = document.elementFromPoint(x / window.devicePixelRatio, y / window.devicePixelRatio);
      const studioTarget = inStudio(target)
        || (manuscriptDrag && context.current.enabled && Boolean(target?.closest('[data-conversation-sidebar]')));
      if (payload.type === 'drop') manuscriptDrag = false;
      if (studioTarget) {
        setDragging(false);
        if (payload.type === 'drop') {
          window.dispatchEvent(new CustomEvent('storybook-studio-drop', { detail: { paths: payload.paths } }));
        }
        return;
      }
      if (!context.current.enabled || running.current) return;
      setDragging(payload.type !== 'drop');
      if (payload.type === 'drop') void importFiles(payload.paths);
    }).then(unlisten => {
      if (disposed) unlisten();
      else stop = unlisten;
    }).catch(error => console.error('Could not listen for image drops', error));
    return () => { disposed = true; stop?.(); };
  }, [importFiles]);

  useEffect(() => {
    const canPaste = (target: EventTarget | null) => (
      context.current.enabled && !isTextTarget(target) && !inStudio(target)
        && !document.querySelector('[aria-modal="true"], [role="dialog"]')
    );
    const keydown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === 'v'
          && canPaste(event.target)) {
        event.preventDefault();
        if (!event.repeat) void pasteImage(true);
      }
    };
    const paste = (event: ClipboardEvent) => {
      if (!canPaste(event.target) || event.clipboardData?.types.includes('text/plain')) return;
      event.preventDefault();
      void pasteImage(true);
    };
    window.addEventListener('keydown', keydown);
    window.addEventListener('paste', paste);
    return () => {
      window.removeEventListener('keydown', keydown);
      window.removeEventListener('paste', paste);
    };
  }, [pasteImage]);

  return { busy, dragging, feedback, chooseFiles, pasteImage, dismissFeedback: () => setFeedback(null) };
}
