import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { localizeAppError } from '../../i18n';
import type { StudioDockProps } from '../../storyboard/contract';
import { applyStudioCharacterDesign, type StudioCharacterDesignCandidate } from './studioCharacterDesign';

interface CandidateDraft extends StudioCharacterDesignCandidate {
  adopting?: boolean;
  error?: string;
}

export function useStudioCharacterDesign(
  getProps: () => StudioDockProps,
  onDecision: (candidate: StudioCharacterDesignCandidate, decision: 'adopted' | 'discarded') => void,
) {
  const { t } = useTranslation();
  const [candidates, setCandidates] = useState<CandidateDraft[]>([]);
  const liveCandidates = useRef<CandidateDraft[]>([]);
  const mounted = useRef(false);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const changeCandidates = useCallback((update: (current: CandidateDraft[]) => CandidateDraft[]) => {
    const next = update(liveCandidates.current);
    liveCandidates.current = next;
    setCandidates(next);
  }, []);

  const stage = useCallback((candidate: StudioCharacterDesignCandidate) => {
    if (!mounted.current) return false;
    changeCandidates(current => [candidate, ...current]);
    return true;
  }, [changeCandidates]);

  const resolve = useCallback((candidate: StudioCharacterDesignCandidate, decision: 'adopted' | 'discarded') => {
    changeCandidates(current => current.filter(item => item.id !== candidate.id));
    onDecision(candidate, decision);
  }, [changeCandidates, onDecision]);

  const adopt = async (id: string) => {
    const candidate = liveCandidates.current.find(item => item.id === id);
    if (!candidate || candidate.adopting) return;
    changeCandidates(current => current.map(item => item.id === id ? { ...item, adopting: true, error: undefined } : item));
    try {
      if (await applyStudioCharacterDesign(getProps, candidate, () => mounted.current)) resolve(candidate, 'adopted');
    } catch (error) {
      if (mounted.current) changeCandidates(current => current.map(item => item.id === id
        ? { ...item, adopting: false, error: t('studio.characterDesignAdoptionFailed', { error: localizeAppError(error) }) } : item));
    }
  };

  const discard = (id: string) => {
    const candidate = liveCandidates.current.find(item => item.id === id);
    if (candidate && !candidate.adopting) resolve(candidate, 'discarded');
  };

  return { candidates, stage, adopt, discard, getCandidates: () => liveCandidates.current,
    hasCandidates: () => liveCandidates.current.length > 0 };
}
