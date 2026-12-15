import { ImagePlus, Pencil, Plus, UserRound, X } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { sameProjectValue } from '../../project/history';
import type { StoryCharacter } from '../../project/model';
import {
  isStoryCharacter, MAX_CHARACTER_DESCRIPTION_LENGTH, MAX_CHARACTER_NAME_LENGTH, MAX_STORY_CHARACTERS,
} from '../../project/storyboard';
import { studioImageUrl } from './studioRequests';
import type { useStudioMaterials } from './useStudioMaterials';

interface CharacterDraft {
  original: StoryCharacter | null;
  value: StoryCharacter;
}

export function StudioCharactersPanel({ characters, active, canExtract, materials, save }: {
  characters: StoryCharacter[];
  active: boolean;
  canExtract: boolean;
  materials: Pick<ReturnType<typeof useStudioMaterials>, 'chooseCharacterReference' | 'loading'>;
  save: (characters: StoryCharacter[]) => boolean;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [draft, setDraft] = useState<CharacterDraft | null>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const returnFocus = useRef<string | null>(null);
  const editingId = draft?.value.id;
  const latest = characters.find(character => character.id === editingId) ?? null;
  const conflict = draft && !sameProjectValue(draft.original, latest);
  const full = characters.length >= MAX_STORY_CHARACTERS;

  useLayoutEffect(() => {
    if (!active) return;
    if (editingId) {
      nameInput.current?.focus();
    } else if (returnFocus.current !== null) {
      const card = list.current?.querySelector<HTMLButtonElement>(`[data-character-id="${returnFocus.current}"]`);
      (card ?? addButton.current)?.focus();
      returnFocus.current = null;
    }
  }, [active, editingId]);

  const begin = (character: StoryCharacter | null) => setDraft({
    original: character,
    value: character ? { ...character } : { id: crypto.randomUUID(), name: '', description: '' },
  });
  const close = (characterId?: string) => {
    returnFocus.current = characterId ?? '';
    setDraft(null);
  };
  const change = (fields: Partial<StoryCharacter>) => {
    setDraft(current => current && { ...current, value: { ...current.value, ...fields } });
  };
  const chooseImage = async () => {
    const reference = await materials.chooseCharacterReference();
    if (reference) setDraft(current => current && current.value.id === editingId
      ? { ...current, value: { ...current.value, reference } } : current);
  };

  return (
    <section className="studio-characters" aria-label={t('studio.characters')} data-studio-characters>
      {draft ? (
        <form className="studio-field studio-character-editor" data-studio-character-form
          onSubmit={event => {
            event.preventDefault();
            const value = { ...draft.value, name: draft.value.name.trim() };
            if (materials.loading || conflict || (!draft.original && full) || !isStoryCharacter(value)) return;
            const next = draft.original ? characters.map(character => character.id === value.id ? value : character) : [...characters, value];
            if (save(next)) close(value.id);
          }}
          onKeyDown={event => {
            if (event.key === 'Escape' && !event.nativeEvent.isComposing && !materials.loading) {
              event.stopPropagation();
              close(draft.original?.id);
            }
          }}>
          <label htmlFor={`${id}-name`}>{t('studio.characterName')}</label>
          <input ref={nameInput} id={`${id}-name`} type="text" required autoComplete="off"
            maxLength={MAX_CHARACTER_NAME_LENGTH} value={draft.value.name}
            onChange={event => change({ name: event.target.value })} />
          <label htmlFor={`${id}-description`}>{t('studio.characterDescription')}</label>
          <textarea id={`${id}-description`} rows={3} maxLength={MAX_CHARACTER_DESCRIPTION_LENGTH} value={draft.value.description}
            placeholder={t('studio.characterDescriptionHint')} onChange={event => change({ description: event.target.value })} />
          {draft.value.reference && <figure className="studio-reference-preview">
            <img src={studioImageUrl(draft.value.reference)} alt={t('studio.characterImage')} />
          </figure>}
          <div className="studio-actions">
            <button type="button" className="studio-button" disabled={materials.loading} onClick={() => void chooseImage()}>
              <ImagePlus size={15} aria-hidden="true" />{t(draft.value.reference ? 'studio.replaceCharacterImage' : 'studio.chooseCharacterImage')}
            </button>
            {draft.value.reference && <button type="button" className="studio-button" disabled={materials.loading}
              onClick={() => change({ reference: undefined })}><X size={14} aria-hidden="true" />{t('studio.removeCharacterImage')}</button>}
          </div>
          {conflict && <div className="studio-passive" role="status">
            <p>{t('studio.characterChanged')}</p>
            {latest && <button type="button" className="studio-button" onClick={() => begin(latest)}>{t('studio.reload')}</button>}
          </div>}
          <div className="studio-actions studio-character-actions">
            {draft.original && !conflict && <button type="button" className="studio-button studio-character-remove" disabled={materials.loading}
              onClick={() => { if (save(characters.filter(character => character.id !== editingId))) close(); }}>
              {t('studio.removeCharacter')}
            </button>}
            <button type="button" className="studio-button" disabled={materials.loading} onClick={() => close(draft.original?.id)}>
              {t('common.cancel')}
            </button>
            <button type="submit" className="studio-button studio-button--primary"
              disabled={materials.loading || Boolean(conflict) || (!draft.original && full) || !isStoryCharacter(draft.value)}>
              {t('studio.saveCharacter')}
            </button>
          </div>
        </form>
      ) : (
        <>
          {!characters.length && <p className="studio-help">
            {t(canExtract ? 'studio.charactersFromChat' : 'studio.charactersEmpty')}
          </p>}
          <div className="studio-actions">
            <button ref={addButton} type="button" className="studio-button" disabled={full} onClick={() => begin(null)}>
              <Plus size={15} aria-hidden="true" />{t('studio.addCharacter')}
            </button>
            {full && <p className="studio-help">{t('studio.charactersFull', { count: MAX_STORY_CHARACTERS })}</p>}
          </div>
          {characters.length > 0 && <ul className="studio-character-list" ref={list}>
            {characters.map(character => <li key={character.id}>
              <button type="button" className="studio-character-card" data-character-id={character.id}
                aria-label={t('studio.editCharacter', { name: character.name })} onClick={() => begin(character)}>
                <span className="studio-character-thumb">{character.reference
                  ? <img src={studioImageUrl(character.reference)} alt="" loading="lazy" />
                  : <UserRound size={18} aria-hidden="true" />}</span>
                <span className="studio-character-caption">
                  <strong>{character.name}</strong>
                  {character.description.trim() && <span>{character.description}</span>}
                </span>
                <Pencil size={14} aria-hidden="true" />
              </button>
            </li>)}
          </ul>}
        </>
      )}
    </section>
  );
}
