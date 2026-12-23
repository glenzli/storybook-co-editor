import { ImagePlus, Pencil, Plus, Sparkles, UserRound, X, ZoomIn } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { sameProjectValue } from '../../project/history';
import type { StoryCharacter } from '../../project/model';
import type { WorkspaceAssets } from '../../project/instance';
import {
  isStoryCharacter, MAX_CHARACTER_DESCRIPTION_LENGTH, MAX_CHARACTER_NAME_LENGTH, MAX_STORY_CHARACTERS,
} from '../../project/storyboard';
import { StudioImageZoomDialog } from './StudioPanels';
import type { useStudioCharacterDesign } from './useStudioCharacterDesign';
import type { useStudioMaterials } from './useStudioMaterials';

interface CharacterDraft {
  original: StoryCharacter | null;
  value: StoryCharacter;
}

type CharacterDesignReview = Pick<ReturnType<typeof useStudioCharacterDesign>, 'candidates' | 'adopt' | 'discard'>;

function StudioCharacterCandidate({ assets, candidate, adopt, discard }: {
  assets: WorkspaceAssets;
  candidate: CharacterDesignReview['candidates'][number];
  adopt: CharacterDesignReview['adopt'];
  discard: CharacterDesignReview['discard'];
}) {
  const { t } = useTranslation();
  const heading = useId();
  const [preview, setPreview] = useState<'loading' | 'loaded' | 'failed'>('loading');
  const [attempt, setAttempt] = useState(0);
  const [zoomed, setZoomed] = useState(false);
  const { design } = candidate.target;
  const label = t(design.layout === 'front-side-back' ? 'studio.characterDesignThreeViewPreview' : 'studio.characterDesignPreview',
    { name: candidate.name });
  const src = assets.generated(candidate.image);

  return (
    <li className="studio-character-candidate" data-studio-character-candidate={candidate.id}
      data-studio-character-candidate-name={candidate.name}>
      <h3 id={heading}>{candidate.name}<span>{t('studio.characterDesignCandidate')}</span></h3>
      {design.description && <p className="studio-help studio-character-design-description">{design.description}</p>}
      {preview === 'failed' ? <div className="studio-actions">
        <p className="studio-error-text" role="alert">{t('studio.candidateLoadFailed')}</p>
        <button type="button" className="studio-button" onClick={() => {
          setPreview('loading');
          setAttempt(current => current + 1);
        }}>{t('studio.retry')}</button>
      </div> : <figure className="studio-reference-preview">
        <button type="button" className="studio-artwork-zoom" aria-label={t('studio.enlargeImage', { image: label })}
          disabled={preview !== 'loaded'} onClick={() => setZoomed(true)}>
          <img key={attempt} src={src} loading="lazy" alt="" onLoad={() => setPreview('loaded')} onError={() => setPreview('failed')} />
          <span className="studio-zoom-icon"><ZoomIn size={15} aria-hidden="true" /></span>
        </button>
      </figure>}
      {zoomed && <StudioImageZoomDialog src={src} label={label} onClose={() => setZoomed(false)} />}
      {candidate.error && <p className="studio-error-text" role="alert">{candidate.error}</p>}
      <div className="studio-actions" role="group" aria-labelledby={heading}>
        <button type="button" className="studio-button" disabled={candidate.adopting}
          data-studio-discard-character-design onClick={() => discard(candidate.id)}>{t('studio.discardCharacterDesign')}</button>
        <button type="button" className="studio-button studio-button--primary" disabled={candidate.adopting || preview !== 'loaded'}
          data-studio-adopt-character-design onClick={() => void adopt(candidate.id)}>
          {t(candidate.adopting ? 'studio.adoptingCharacterDesign' : 'studio.adoptCharacterDesign')}
        </button>
      </div>
    </li>
  );
}

export function StudioCharactersPanel({ assets, characters, active, canExtract, canDesign, requestDesign, materials, save, candidates, adopt, discard }: {
  assets: WorkspaceAssets;
  characters: StoryCharacter[];
  active: boolean;
  canExtract: boolean;
  canDesign: boolean;
  requestDesign: (character?: StoryCharacter) => void;
  materials: Pick<ReturnType<typeof useStudioMaterials>, 'chooseCharacterReference' | 'loading'>;
  save: (characters: StoryCharacter[]) => boolean;
} & CharacterDesignReview) {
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
      {candidates.length > 0 && <ul className="studio-character-list">
        {candidates.map(candidate => <StudioCharacterCandidate key={candidate.id} assets={assets} candidate={candidate} adopt={adopt} discard={discard} />)}
      </ul>}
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
            <img src={assets.image(draft.value.reference)} alt={t('studio.characterImage')} />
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
          {!characters.length && !candidates.length && <p className="studio-help">
            {t(canExtract ? 'studio.charactersFromChat' : 'studio.charactersEmpty')}
          </p>}
          <div className="studio-actions">
            {canDesign && <button type="button" className="studio-button studio-button--primary" data-studio-design-new-character
              disabled={full} onClick={() => requestDesign()}><Sparkles size={15} aria-hidden="true" />{t('studio.designNewCharacter')}</button>}
            <button ref={addButton} type="button" className="studio-button" disabled={full} onClick={() => begin(null)}>
              <Plus size={15} aria-hidden="true" />{t('studio.addCharacter')}
            </button>
            {full && <p className="studio-help">{t('studio.charactersFull', { count: MAX_STORY_CHARACTERS })}</p>}
          </div>
          {characters.length > 0 && <ul className="studio-character-list" ref={list}>
            {characters.map(character => <li key={character.id} className="studio-character-card-row">
              <button type="button" className="studio-character-card" data-character-id={character.id}
                aria-label={t('studio.editCharacter', { name: character.name })} onClick={() => begin(character)}>
                <span className="studio-character-thumb">{character.reference
                  ? <img src={assets.image(character.reference)} alt="" loading="lazy" />
                  : <UserRound size={18} aria-hidden="true" />}</span>
                <span className="studio-character-caption">
                  <strong>{character.name}</strong>
                  {character.description.trim() && <span>{character.description}</span>}
                </span>
                <Pencil size={14} aria-hidden="true" />
              </button>
              {canDesign && <button type="button" className="studio-button studio-character-design-button" data-studio-design-character={character.id}
                aria-label={t('studio.designCharacter', { name: character.name })} title={t('studio.designCharacter', { name: character.name })}
                onClick={() => requestDesign(character)}><Sparkles size={14} aria-hidden="true" />{t('studio.designCharacterShort')}</button>}
            </li>)}
          </ul>}
        </>
      )}
    </section>
  );
}
