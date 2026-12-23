import { invoke } from '@tauri-apps/api/core';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { localizeAppError } from '../../i18n';
import { isProjectRecord, sameProjectValue } from '../../project/history';
import type { ProjectInfo } from '../../project/model';
import { getStoryboard, isStoryboardReferenceFilename } from '../../project/storyboard';
import { isStudioGeneratedImageFilename, isStudioImageFilename, MAX_STUDIO_REFERENCES,
  type StudioAction, type StudioContext, type StudioDockProps } from '../../storyboard/contract';
import { codexModelParams, type CodexStudioSelection } from './studioModels';
import { sameStudioRevision, type StudioStyleDesign, type StudioStyleReferences } from './studioRequests';

interface StyleDesignTarget {
  workspaceId: string;
  language: string;
  style: string;
  references: string[];
  pageSources: { pageId: string; filename: string }[];
}

interface StyleDesignCandidate {
  id: string;
  filename: string;
  description: string;
  proposedStyle?: string;
  target: StyleDesignTarget;
}

function pageSources(project: ProjectInfo, context: StudioContext, pageIds: string[]) {
  return pageIds.map(pageId => {
    const page = context.pages.find(page => page.id === pageId && page.role === 'body' && page.hasImage);
    const filename = page && project.state.visible_images[page.index];
    if (!page || !isStudioImageFilename(filename)) throw new Error('STORYBOARD_REFERENCE_INVALID');
    return { pageId, filename };
  });
}

function requireCurrentRevision(getProps: () => StudioDockProps, context: StudioContext) {
  const live = getProps();
  const project = live.getProjectSnapshot();
  if (project?.workspace_id !== context.workspaceId) throw new Error('PROJECT_WORKSPACE_CHANGED');
  if (!sameStudioRevision(context, live.context()) || project.state.last_modified !== context.lastModified) {
    throw new Error('STALE_PROJECT_STATE');
  }
  return { live, project };
}

function mergedReferences(existing: string[], additions: string[]) {
  const references = [...new Set([...existing, ...additions])];
  if (references.length > MAX_STUDIO_REFERENCES) throw new Error('STORYBOARD_REFERENCE_LIMIT');
  return references;
}

function requireStyleTarget(getProps: () => StudioDockProps, target: StyleDesignTarget, drawing: boolean) {
  const live = getProps();
  const project = live.getProjectSnapshot();
  if (project?.workspace_id !== target.workspaceId || live.workspaceId !== target.workspaceId) {
    throw new Error('PROJECT_WORKSPACE_CHANGED');
  }
  const context = live.context();
  const board = getStoryboard(project.state);
  if (context.lastModified !== project.state.last_modified || board.style !== target.style
      || (drawing && (!sameProjectValue(board.references, target.references)
        || (target.pageSources.length > 0 && (context.language !== target.language
          || !sameProjectValue(pageSources(project, context, target.pageSources.map(page => page.pageId)), target.pageSources)))))) {
    throw new Error('STALE_PROJECT_STATE');
  }
  return { live, project, board };
}

export async function applyStudioStyleReferences(
  getProps: () => StudioDockProps, context: StudioContext, sources: StudioStyleReferences,
  actions: Extract<StudioAction, { type: 'style' }>[], stillActive: () => boolean,
) {
  const { live, project } = requireCurrentRevision(getProps, context);
  pageSources(project, context, sources.pageIds);
  await live.prepareGeneration(context.workspaceId, context.lastModified);
  if (!stillActive()) return false;
  requireCurrentRevision(getProps, context);
  const additions = await invoke<unknown>('storyboard_collect_style_references', {
    workspaceId: context.workspaceId, expectedLastModified: context.lastModified, language: context.language,
    ...sources,
  });
  if (!stillActive()) return false;
  const latest = requireCurrentRevision(getProps, context);
  if (!Array.isArray(additions) || additions.length !== sources.attachmentFilenames.length + sources.pageIds.length
      || !Array.from(additions).every(isStoryboardReferenceFilename)) throw new Error('STORYBOARD_REFERENCE_INVALID');
  const board = getStoryboard(latest.project.state);
  const references = mergedReferences(board.references, additions);
  const changes: StudioAction[] = actions.filter(action => action.style !== board.style);
  if (!sameProjectValue(board.references, references)) changes.push({ type: 'materials', references });
  if (!changes.length) return false;
  latest.live.apply(changes, context.lastModified);
  const applied = latest.live.getProjectSnapshot();
  if (applied?.workspace_id !== context.workspaceId
      || !sameProjectValue(getStoryboard(applied.state).references, references)
      || actions.some(action => getStoryboard(applied.state).style !== action.style)) throw new Error('STALE_PROJECT_STATE');
  return true;
}

export async function drawStudioStyleDesign(
  getProps: () => StudioDockProps, project: ProjectInfo, context: StudioContext, design: StudioStyleDesign,
  selection: CodexStudioSelection, requestId: string, stillActive: () => boolean,
): Promise<StyleDesignCandidate | null> {
  const board = getStoryboard(project.state);
  const target = {
    workspaceId: project.workspace_id, language: context.language, style: board.style, references: [...board.references],
    pageSources: pageSources(project, context, design.references.pageIds),
  };
  const { live } = requireCurrentRevision(getProps, context);
  await live.prepareGeneration(context.workspaceId, context.lastModified);
  if (!stillActive()) return null;
  requireCurrentRevision(getProps, context);
  const result = await invoke<unknown>('storyboard_generate_style_reference', {
    request: {
      workspaceId: context.workspaceId, requestId, ...codexModelParams(selection), expectedLastModified: context.lastModified, language: context.language,
      style: target.style, description: design.description, instructions: design.instructions,
      references: target.references.filter(isStoryboardReferenceFilename).slice(0, MAX_STUDIO_REFERENCES),
      attachments: design.references.attachmentFilenames, pageIds: design.references.pageIds,
    },
  });
  if (!stillActive()) return null;
  requireStyleTarget(getProps, target, true);
  if (!isProjectRecord(result) || !isStudioGeneratedImageFilename(result.filename)) {
    throw new Error('CODEX_IMAGE_VARIANT_INVALID');
  }
  const proposedStyle = design.proposedStyle ?? undefined;
  return { id: requestId, filename: result.filename, description: design.description, proposedStyle, target };
}

export async function applyStudioStyleDesign(getProps: () => StudioDockProps, candidate: StyleDesignCandidate, stillActive: () => boolean) {
  if (!stillActive()) return false;
  const { target, filename } = candidate;
  requireStyleTarget(getProps, target, false);
  const reference = await invoke<unknown>('storyboard_promote_character_reference', { workspaceId: target.workspaceId, filename });
  if (!stillActive()) return false;
  if (!isStoryboardReferenceFilename(reference)) throw new Error('STORYBOARD_REFERENCE_INVALID');
  const { live, project, board } = requireStyleTarget(getProps, target, false);
  const references = mergedReferences(board.references, [reference]);
  const changes: StudioAction[] = [];
  if (!sameProjectValue(board.references, references)) changes.push({ type: 'materials', references });
  if (candidate.proposedStyle && candidate.proposedStyle !== board.style) changes.push({ type: 'style', style: candidate.proposedStyle });
  if (changes.length) live.apply(changes, project.state.last_modified);
  const applied = live.getProjectSnapshot();
  if (applied?.workspace_id !== target.workspaceId
      || !sameProjectValue(getStoryboard(applied.state).references, references)
      || (candidate.proposedStyle && getStoryboard(applied.state).style !== candidate.proposedStyle)) throw new Error('STALE_PROJECT_STATE');
  return true;
}

type CandidateDraft = StyleDesignCandidate & { adopting?: boolean; error?: string };

export function useStudioStyleDesign(getProps: () => StudioDockProps, onDecision: (id: string, decision: 'adopted' | 'discarded') => void) {
  const { t } = useTranslation();
  const [candidates, setCandidates] = useState<CandidateDraft[]>([]);
  const current = useRef<CandidateDraft[]>([]);
  const mounted = useRef(false);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const change = useCallback((update: (values: CandidateDraft[]) => CandidateDraft[]) => {
    current.current = update(current.current);
    setCandidates(current.current);
  }, []);
  const stage = useCallback((candidate: StyleDesignCandidate) => {
    if (!mounted.current) return false;
    change(values => [candidate, ...values]);
    return true;
  }, [change]);
  const resolve = (id: string, decision: 'adopted' | 'discarded') => {
    change(values => values.filter(value => value.id !== id));
    onDecision(id, decision);
  };
  const adopt = async (id: string) => {
    const candidate = current.current.find(item => item.id === id);
    if (!candidate || candidate.adopting) return false;
    change(values => values.map(value => value.id === id ? { ...value, adopting: true, error: undefined } : value));
    try {
      const applied = await applyStudioStyleDesign(getProps, candidate, () => mounted.current);
      if (applied) resolve(id, 'adopted');
      return applied;
    } catch (error) {
      if (mounted.current) change(values => values.map(value => value.id === id
        ? { ...value, adopting: false, error: t('studio.styleDesignAdoptionFailed', { error: localizeAppError(error) }) } : value));
      return false;
    }
  };
  const discard = (id: string) => {
    if (current.current.some(value => value.id === id && !value.adopting)) resolve(id, 'discarded');
  };
  return { candidates, stage, adopt, discard, getCandidates: () => current.current,
    hasCandidates: () => current.current.length > 0 };
}
