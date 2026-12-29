import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { localizeAppError } from '../../i18n';
import { isStoryboardReferenceFilename } from '../../project/storyboard';
import { MAX_STUDIO_ATTACHMENTS, MAX_STUDIO_REFERENCES, MAX_STUDIO_SOURCE_LENGTH, type StudioDockProps } from '../../storyboard/contract';
import { describeStudioPage } from './studioRequests';

const SOURCE_FILE = /\.(txt|md|docx)$/i;
const REFERENCE_FILE = /\.(png|jpe?g|webp|gif|bmp|tiff?)$/i;
const MAX_REFERENCE_BYTES = 50 * 1024 * 1024;
const REFERENCE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tif', 'tiff'];
type ReferenceInput = { path: string } | { dataUrl: string; name: string } | { clipboard: true };
type MaterialHost = Pick<StudioDockProps, 'workspaceId' | 'project' | 'context' | 'apply' | 'prepareGeneration'>;

function readDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error());
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export function useStudioMaterials(getProps: () => MaterialHost, scope = '') {
  const { t } = useTranslation();
  type ManuscriptDraft = { text: string; filename?: string; attached: boolean } | null;
  const [drafts, setDrafts] = useState(new Map<string, ManuscriptDraft>());
  const draft = drafts.get(scope) ?? null;
  const [referenceNames, setReferenceNames] = useState<Record<string, string>>({});
  const [attachmentLists, setAttachmentLists] = useState(new Map<string, string[]>());
  const attachments = attachmentLists.get(scope) ?? [];
  const attachmentDrafts = useRef(new Map<string, string[]>());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const importing = useRef(false);

  const setDraft = useCallback((next: ManuscriptDraft | ((current: ManuscriptDraft) => ManuscriptDraft)) => {
    setDrafts(current => new Map(current).set(scope, typeof next === 'function' ? next(current.get(scope) ?? null) : next));
  }, [scope]);
  const readAttachments = useCallback(() => attachmentDrafts.current.get(scope) ?? [], [scope]);
  const updateAttachments = useCallback((next: string[]) => {
    attachmentDrafts.current.set(scope, next);
    setAttachmentLists(current => new Map(current).set(scope, next));
  }, [scope]);

  const appendAttachment = useCallback((filename: string) => {
    const current = readAttachments();
    if (current.includes(filename)) return true;
    if (current.length >= MAX_STUDIO_ATTACHMENTS) return false;
    updateAttachments([...current, filename]);
    return true;
  }, [readAttachments, updateAttachments]);

  const runImport = useCallback(async <T>(operation: () => Promise<T>) => {
    if (importing.current) return;
    importing.current = true;
    setLoading(true);
    setError('');
    try {
      return await operation();
    } catch (error) {
      setError(t('studio.addFailed', { error: localizeAppError(error) }));
    } finally {
      importing.current = false;
      setLoading(false);
    }
  }, [t]);

  const saveSourceDraft = useCallback((text: string, filename?: string) => {
    if (text.length > MAX_STUDIO_SOURCE_LENGTH) {
      throw new Error(t('studio.sourceTooLong', { limit: MAX_STUDIO_SOURCE_LENGTH }));
    }
    setDraft({ text, filename, attached: true });
  }, [setDraft, t]);

  const importSource = useCallback(async (path: string) => {
    const text = await invoke<string>('storyboard_read_source', { path });
    saveSourceDraft(text, path.split(/[/\\]/).pop());
  }, [saveSourceDraft]);

  const importReference = useCallback(async (workspaceId: string, input: ReferenceInput) => {
    const { name, ...params } = 'name' in input ? input : { ...input, name: 'path' in input ? input.path.split(/[/\\]/).pop() : undefined };
    const filename = await invoke<string>('storyboard_import_reference', { workspaceId, ...params });
    if (!isStoryboardReferenceFilename(filename)) throw new Error(t('studio.badAttachment'));
    return { filename, name };
  }, [t]);

  const importReferences = useCallback(async (inputs: ReferenceInput[]) => {
    if (inputs.length === 0) return;
    const workspaceId = getProps().workspaceId;
    const limitError = () => new Error(t('studio.referencesFull', { count: MAX_STUDIO_REFERENCES }));
    if ((getProps().project.storyboard?.references?.length ?? 0) >= MAX_STUDIO_REFERENCES) throw limitError();

    const added = new Map<string, string>();
    let readError: unknown;
    try {
      for (const input of inputs.slice(0, MAX_STUDIO_REFERENCES)) {
        const live = getProps();
        const existing = live.project.storyboard?.references ?? [];
        if (new Set([...existing, ...added.keys()]).size >= MAX_STUDIO_REFERENCES) throw limitError();
        const { filename, name } = await importReference(workspaceId, input);
        added.set(filename, name ?? '');
      }
      if (inputs.length > MAX_STUDIO_REFERENCES) throw limitError();
    } catch (error) {
      readError = error;
    }

    const live = getProps();
    if (live.workspaceId !== workspaceId) return;
    if (added.size) {
      const existing = live.project.storyboard?.references ?? [];
      const filenames = [...new Set([...existing, ...added.keys()])].slice(0, MAX_STUDIO_REFERENCES);
      if (filenames.length > existing.length) {
        live.apply([{ type: 'materials', references: filenames }], live.context().lastModified);
      }
      setReferenceNames(current => ({ ...current, ...Object.fromEntries(added) }));
    }
    if (readError) throw readError;
  }, [getProps, importReference, t]);

  // Draft image attachments reuse the native reference-asset store but have their own
  // limit and lifetime. They only change project materials through an explicit adoption.
  const importAttachments = useCallback(async (inputs: ReferenceInput[]) => {
    const workspaceId = getProps().workspaceId;
    const limitError = () => new Error(t('studio.attachmentsFull', { count: MAX_STUDIO_ATTACHMENTS }));
    for (const input of inputs.slice(0, MAX_STUDIO_ATTACHMENTS)) {
      if (readAttachments().length >= MAX_STUDIO_ATTACHMENTS) throw limitError();
      const { filename, name } = await importReference(workspaceId, input);
      if (getProps().workspaceId !== workspaceId) return;
      if (!appendAttachment(filename)) throw limitError();
      if (name) setReferenceNames(current => ({ ...current, [filename]: name }));
    }
    if (inputs.length > MAX_STUDIO_ATTACHMENTS) throw limitError();
  }, [appendAttachment, getProps, importReference, readAttachments, t]);

  const importPaths = useCallback((paths: string[]) => runImport(async () => {
    const sources = paths.filter(path => SOURCE_FILE.test(path));
    const images = paths.filter(path => REFERENCE_FILE.test(path));
    if (sources.length) await importSource(sources[0]);
    await importAttachments(images.map(path => ({ path })));
    if (sources.length > 1 || paths.length !== sources.length + images.length) {
      throw new Error(t(sources.length > 1 ? 'studio.singleManuscript' : 'studio.badAttachment'));
    }
  }), [importAttachments, importSource, runImport, t]);

  const importFiles = useCallback((files: File[]) => runImport(async () => {
    const images = files.filter(file => file.type.startsWith('image/') || REFERENCE_FILE.test(file.name));
    const sources = files.filter(file => /\.(txt|md)$/i.test(file.name));
    if (sources.length) {
      if (sources[0].size > MAX_STUDIO_SOURCE_LENGTH * 4) {
        throw new Error(t('studio.sourceTooLong', { limit: MAX_STUDIO_SOURCE_LENGTH }));
      }
      saveSourceDraft(await sources[0].text(), sources[0].name);
    }
    for (const file of images.slice(0, MAX_STUDIO_ATTACHMENTS)) {
      if (readAttachments().length >= MAX_STUDIO_ATTACHMENTS) {
        throw new Error(t('studio.attachmentsFull', { count: MAX_STUDIO_ATTACHMENTS }));
      }
      if (file.size > MAX_REFERENCE_BYTES) throw new Error(t('studio.imageTooLarge'));
      await importAttachments([{ dataUrl: await readDataUrl(file), name: file.name }]);
    }
    if (images.length > MAX_STUDIO_ATTACHMENTS) throw new Error(t('studio.attachmentsFull', { count: MAX_STUDIO_ATTACHMENTS }));
    if (sources.length > 1) throw new Error(t('studio.singleManuscript'));
    if (files.some(file => /\.docx$/i.test(file.name))) throw new Error(t('studio.chooseDocument'));
    if (files.length !== images.length + sources.length) throw new Error(t('studio.badAttachment'));
  }), [importAttachments, readAttachments, runImport, saveSourceDraft, t]);

  const chooseSource = () => runImport(async () => {
    const path = await open({ title: t('studio.openManuscript'), multiple: false, filters: [
      { name: t('studio.manuscriptFile'), extensions: ['txt', 'md', 'docx'] },
    ] });
    if (typeof path === 'string') await importSource(path);
  });

  const chooseReferences = () => runImport(async () => {
    const paths = await open({ title: t('studio.openReferences'), multiple: true, filters: [
      { name: t('common.imageFile'), extensions: REFERENCE_EXTENSIONS },
    ] });
    if (Array.isArray(paths)) await importReferences(paths.map(path => ({ path })));
  });

  const chooseAttachments = () => runImport(async () => {
    const paths = await open({ title: t('studio.attachImages'), multiple: true, filters: [
      { name: t('common.imageFile'), extensions: REFERENCE_EXTENSIONS },
    ] });
    if (Array.isArray(paths)) await importAttachments(paths.map(path => ({ path })));
    else if (typeof paths === 'string') await importAttachments([{ path: paths }]);
  });

  const chooseFitReferences = (limit: number) => runImport(async () => {
    const workspaceId = getProps().workspaceId;
    const paths = await open({ title: t('studio.openReferences'), multiple: true, filters: [
      { name: t('common.imageFile'), extensions: REFERENCE_EXTENSIONS },
    ] });
    const files = Array.isArray(paths) ? paths : typeof paths === 'string' ? [paths] : [];
    if (files.length > limit) throw new Error(t('studio.styleTools.fitReferenceLimit', { count: limit }));
    const selected = new Map<string, string>();
    for (const path of files) {
      const { filename, name } = await importReference(workspaceId, { path });
      if (getProps().workspaceId !== workspaceId) return [];
      selected.set(filename, name || '');
    }
    return [...selected].map(([filename, name]) => ({ filename, name }));
  });

  const attachPageArt = (pageId: string) => runImport(async () => {
    const live = getProps();
    const { workspaceId, lastModified, language, pages } = live.context();
    const page = pages.find(item => item.id === pageId && item.role === 'body' && item.hasImage);
    if (!page) throw new Error(t('studio.staleImage'));
    if (readAttachments().length >= MAX_STUDIO_ATTACHMENTS) {
      throw new Error(t('studio.attachmentsFull', { count: MAX_STUDIO_ATTACHMENTS }));
    }
    await live.prepareGeneration(workspaceId, lastModified);
    const filenames = await invoke<unknown>('storyboard_collect_style_references', {
      workspaceId, expectedLastModified: lastModified, language, attachmentFilenames: [], pageIds: [pageId],
    });
    const latest = getProps().context();
    if (latest.workspaceId !== workspaceId || latest.lastModified !== lastModified) throw new Error(t('studio.staleImage'));
    if (!Array.isArray(filenames) || filenames.length !== 1 || !isStoryboardReferenceFilename(filenames[0])) {
      throw new Error(t('studio.badAttachment'));
    }
    const filename = filenames[0];
    if (!appendAttachment(filename)) throw new Error(t('studio.attachmentsFull', { count: MAX_STUDIO_ATTACHMENTS }));
    setReferenceNames(current => ({ ...current, [filename]: t('studio.pageAttachment', { page: describeStudioPage(t, page) }) }));
  });

  const chooseCharacterReference = () => runImport(async () => {
    const workspaceId = getProps().workspaceId;
    const path = await open({ title: t('studio.chooseCharacterImage'), multiple: false, filters: [
      { name: t('common.imageFile'), extensions: REFERENCE_EXTENSIONS },
    ] });
    if (typeof path === 'string') return (await importReference(workspaceId, { path })).filename;
  });

  const removeReference = (filename: string) => {
    try {
      const live = getProps();
      const references = (live.project.storyboard?.references ?? []).filter(reference => reference !== filename);
      live.apply([{ type: 'materials', references }], live.context().lastModified);
      setError('');
    } catch (error) {
      setError(localizeAppError(error));
    }
  };

  return {
    draft, referenceNames, attachments, loading, error, importPaths, importFiles,
    chooseSource, chooseAttachments, attachPageArt, chooseReferences, chooseFitReferences, chooseCharacterReference, removeReference,
    reuseAttachment: (filename: string) => {
      if (!isStoryboardReferenceFilename(filename)) {
        setError(t('studio.badAttachment'));
        return false;
      }
      if (!appendAttachment(filename)) {
        setError(t('studio.attachmentsFull', { count: MAX_STUDIO_ATTACHMENTS }));
        return false;
      }
      setError('');
      return true;
    },
    removeAttachment: (filename: string) => updateAttachments(readAttachments().filter(current => current !== filename)),
    consumeAttachments: (sent: string[]) => updateAttachments(readAttachments().filter(filename => !sent.includes(filename))),
    setSource: (text: string) => setDraft(current => ({ ...current, text, attached: true })),
    pasteSource: (text: string) => { void runImport(async () => saveSourceDraft(text)); },
    attachSource: (text: string) => setDraft(current => ({ ...current, text, attached: true })),
    detachSource: (expected?: string) => setDraft(current => current && (expected === undefined || current.text === expected)
      ? { ...current, attached: false } : current),
    pasteReference: () => runImport(() => importReferences([{ clipboard: true }])),
    pasteAttachment: () => runImport(() => importAttachments([{ clipboard: true }])),
    dismissError: () => setError(''),
  };
}
