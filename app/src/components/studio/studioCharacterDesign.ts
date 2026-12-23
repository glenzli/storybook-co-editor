import { invoke } from '@tauri-apps/api/core';
import { isProjectRecord, sameProjectValue } from '../../project/history';
import type { ProjectInfo, StoryCharacter } from '../../project/model';
import {
  getStoryboard, isStoryboardPageId, isStoryboardReferenceFilename,
  MAX_CHARACTER_DESCRIPTION_LENGTH, MAX_CHARACTER_NAME_LENGTH, MAX_STORY_CHARACTERS,
} from '../../project/storyboard';
import { isStudioAttachments, isStudioGeneratedImageFilename, MAX_STUDIO_REFERENCES, type StudioDockProps } from '../../storyboard/contract';
import { codexModelParams, type CodexStudioSelection } from './studioModels';

export interface StudioCharacterDesign {
  name: string;
  description: string;
  existingCharacterId: string | null;
  instructions: string;
  layout: 'single' | 'front-side-back';
}

interface CharacterDesignTarget {
  workspaceId: string;
  design: StudioCharacterDesign;
  original: StoryCharacter | null;
  style: string;
  references: string[];
}

export interface StudioCharacterDesignCandidate {
  id: string;
  name: string;
  image: string;
  target: CharacterDesignTarget;
}

type CharacterDesignHost = Pick<StudioDockProps, 'workspaceId' | 'getProjectSnapshot' | 'apply'>;

const DESIGN_FIELDS = ['name', 'description', 'existingCharacterId', 'instructions', 'layout'];
const REFERENCE_FILENAME = /^style-ref-[0-9a-f]{64}\.png$/;

export function readStudioCharacterDesign(value: unknown): StudioCharacterDesign | null {
  if (!isProjectRecord(value) || Object.keys(value).some(key => !DESIGN_FIELDS.includes(key))) return null;
  const { name, description, existingCharacterId, instructions, layout } = value;
  if (typeof name !== 'string' || !name.trim() || name.length > MAX_CHARACTER_NAME_LENGTH || name.includes('\0')
      || typeof description !== 'string' || description.length > MAX_CHARACTER_DESCRIPTION_LENGTH || description.includes('\0')
      || (existingCharacterId !== null && !isStoryboardPageId(existingCharacterId))
      || typeof instructions !== 'string' || !instructions.trim() || instructions.length > 8000 || instructions.includes('\0')
      || (layout !== 'single' && layout !== 'front-side-back')) return null;
  return { name: name.trim(), description: description.trim(), existingCharacterId, instructions: instructions.trim(), layout };
}

function normalizedName(name: string) {
  return name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function resolveExistingCharacter(characters: StoryCharacter[], design: StudioCharacterDesign) {
  const name = normalizedName(design.name);
  const nameMatches = characters.filter(character => normalizedName(character.name) === name);
  if (design.existingCharacterId) {
    const byId = characters.find(character => character.id === design.existingCharacterId);
    if (!byId || (nameMatches.length > 0 && !nameMatches.includes(byId))) {
      throw new Error('STUDIO_CHARACTER_DESIGN_CONFLICT');
    }
    return byId;
  }
  if (nameMatches.length) throw new Error('STUDIO_CHARACTER_DESIGN_CONFLICT');
  return null;
}

function readCharacterDesignTarget(project: ProjectInfo, design: StudioCharacterDesign) {
  const { characters, style, references } = getStoryboard(project.state);
  const target: CharacterDesignTarget = {
    workspaceId: project.workspace_id, design, style,
    original: resolveExistingCharacter(characters, design),
    references: [...new Set(references.filter(isStoryboardReferenceFilename))].slice(0, MAX_STUDIO_REFERENCES),
  };
  return { target, characters };
}

function requireCurrentTarget(getHost: () => CharacterDesignHost, target: CharacterDesignTarget, matchStyle = false) {
  const live = getHost();
  const snapshot = live.getProjectSnapshot();
  if (live.workspaceId !== target.workspaceId || snapshot?.workspace_id !== target.workspaceId) {
    throw new Error('PROJECT_WORKSPACE_CHANGED');
  }
  const characters = getStoryboard(snapshot.state).characters;
  let current: CharacterDesignTarget;
  try {
    current = readCharacterDesignTarget(snapshot, target.design).target;
  } catch {
    throw new Error('STUDIO_CHARACTER_DESIGN_STALE');
  }
  if (!sameProjectValue(current.original, target.original)
      || (matchStyle && (current.style !== target.style || !sameProjectValue(current.references, target.references)))) {
    throw new Error('STUDIO_CHARACTER_DESIGN_STALE');
  }
  if (!target.original && characters.length >= MAX_STORY_CHARACTERS) {
    throw new Error('STUDIO_CHARACTER_DESIGN_FULL');
  }
  return { live, snapshot, characters };
}

export async function drawStudioCharacterDesign(
  getHost: () => CharacterDesignHost,
  project: ProjectInfo,
  design: StudioCharacterDesign,
  selection: CodexStudioSelection,
  requestId: string,
  stillActive: () => boolean,
  attachments: string[] = [],
): Promise<StudioCharacterDesignCandidate | null> {
  if (!stillActive()) return null;
  if (!isStudioAttachments(attachments)) throw new Error('STORYBOARD_REFERENCE_INVALID');
  const { target } = readCharacterDesignTarget(project, design);
  requireCurrentTarget(getHost, target, true);
  const name = target.original?.name ?? design.name;
  const existingReference = target.original?.reference;
  const result = await invoke<unknown>('storyboard_generate_character_reference', {
    request: {
      workspaceId: target.workspaceId, requestId, ...codexModelParams(selection), name,
      description: design.description || target.original?.description || '',
      style: target.style, instructions: design.instructions, layout: design.layout,
      references: target.references,
      ...(existingReference && { existingReference }),
      ...(attachments.length && { attachments: [...attachments] }),
    },
  });
  if (!stillActive()) return null;
  requireCurrentTarget(getHost, target, true);
  if (!isProjectRecord(result) || !isStudioGeneratedImageFilename(result.filename)) {
    throw new Error('STUDIO_INVALID_CHARACTER_DESIGN');
  }
  return { id: requestId, name, image: result.filename, target };
}

export async function applyStudioCharacterDesign(
  getHost: () => CharacterDesignHost,
  candidate: StudioCharacterDesignCandidate,
  stillActive: () => boolean,
) {
  if (!stillActive()) return false;
  const { target, image } = candidate;
  requireCurrentTarget(getHost, target);
  const reference = await invoke<unknown>('storyboard_promote_character_reference', { workspaceId: target.workspaceId, filename: image });
  if (!stillActive()) return false;
  const { live, snapshot, characters } = requireCurrentTarget(getHost, target);
  if (typeof reference !== 'string' || !REFERENCE_FILENAME.test(reference)) throw new Error('STUDIO_INVALID_CHARACTER_DESIGN');
  const { design, original } = target;
  const next = original
    ? characters.map(card => card.id === original.id
      ? { ...card, reference, description: !card.description.trim() && design.description ? design.description : card.description } : card)
    : [...characters, { id: crypto.randomUUID(), name: design.name, description: design.description, reference }];
  live.apply([{ type: 'materials', characters: next }], snapshot.state.last_modified);
  return true;
}
