import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { localizeAppError } from '../../i18n';
import { isStoryboardReferenceFilename } from '../../project/storyboard';
import { MAX_STUDIO_REFERENCES, MAX_STUDIO_SOURCE_LENGTH, type StudioDockProps } from '../../storyboard/contract';

const SOURCE_FILE = /\.(txt|md|docx)$/i;
const REFERENCE_FILE = /\.(png|jpe?g|webp|gif|bmp|tiff?)$/i;
const MAX_REFERENCE_BYTES = 50 * 1024 * 1024;
const REFERENCE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tif', 'tiff'];
type ReferenceInput = { path: string } | { dataUrl: string; name: string } | { clipboard: true };

function readDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error());
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export function useStudioMaterials(getProps: () => StudioDockProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<{ text: string; filename?: string; attached: boolean } | null>(null);
  const [referenceNames, setReferenceNames] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const importing = useRef(false);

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
  }, [t]);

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

  const importPaths = useCallback((paths: string[]) => runImport(async () => {
    const sources = paths.filter(path => SOURCE_FILE.test(path));
    const references = paths.filter(path => REFERENCE_FILE.test(path));
    if (sources.length) await importSource(sources[0]);
    await importReferences(references.map(path => ({ path })));
    if (sources.length > 1 || paths.length !== sources.length + references.length) {
      throw new Error(t(sources.length > 1 ? 'studio.singleManuscript' : 'studio.badAttachment'));
    }
  }), [importReferences, importSource, runImport, t]);

  const importFiles = useCallback((files: File[]) => runImport(async () => {
    const images = files.filter(file => file.type.startsWith('image/') || REFERENCE_FILE.test(file.name));
    const sources = files.filter(file => /\.(txt|md)$/i.test(file.name));
    if (sources.length) {
      if (sources[0].size > MAX_STUDIO_SOURCE_LENGTH * 4) {
        throw new Error(t('studio.sourceTooLong', { limit: MAX_STUDIO_SOURCE_LENGTH }));
      }
      saveSourceDraft(await sources[0].text(), sources[0].name);
    }
    const references = [];
    for (const file of images.slice(0, MAX_STUDIO_REFERENCES)) {
      if (file.size > MAX_REFERENCE_BYTES) throw new Error(t('studio.imageTooLarge'));
      references.push({ dataUrl: await readDataUrl(file), name: file.name });
    }
    await importReferences(references);
    if (images.length > MAX_STUDIO_REFERENCES) throw new Error(t('studio.referencesFull', { count: MAX_STUDIO_REFERENCES }));
    if (sources.length > 1) throw new Error(t('studio.singleManuscript'));
    if (files.some(file => /\.docx$/i.test(file.name))) throw new Error(t('studio.chooseDocument'));
    if (files.length !== images.length + sources.length) throw new Error(t('studio.badAttachment'));
  }), [importReferences, runImport, saveSourceDraft, t]);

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
    draft, referenceNames, loading, error, importPaths, importFiles, chooseSource, chooseReferences, chooseCharacterReference, removeReference,
    setSource: (text: string) => setDraft(current => ({ ...current, text, attached: true })),
    pasteSource: (text: string) => { void runImport(async () => saveSourceDraft(text)); },
    attachSource: (text: string) => setDraft(current => ({ ...current, text, attached: true })),
    detachSource: (expected?: string) => setDraft(current => current && (expected === undefined || current.text === expected)
      ? { ...current, attached: false } : current),
    pasteReference: () => runImport(() => importReferences([{ clipboard: true }])),
    dismissError: () => setError(''),
  };
}
