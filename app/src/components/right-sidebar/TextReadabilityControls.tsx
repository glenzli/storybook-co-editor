import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TextEffects, TextReadabilityMode } from '../../project/model';
import {
  effectsFromLegacyMode, effectsFromMode, getDefaultBackdropTint, getDefaultNaturalBackdropTint, normalizeEffects,
} from '../../text-design/effects';
import { SliderControl } from '../canvas-tools/InspectorControls';
import { requestBackdropTint, type BackdropSamplingContext } from './backdropSampling';

const MODES: TextReadabilityMode[] = ['none', 'outline', 'halo', 'wash', 'panel'];

export function TextReadabilityControls({ effects, onEffectsChange, textColor, mode, strength, pageSpecific, backdropSampling,
  onModeChange, onStrengthChange }: {
  effects?: TextEffects;
  textColor: string;
  onEffectsChange: (effects: TextEffects | undefined) => void;
  mode: TextReadabilityMode;
  strength: number;
  pageSpecific: boolean;
  backdropSampling?: BackdropSamplingContext;
  onModeChange: (mode: TextReadabilityMode, effects: TextEffects) => void;
  onStrengthChange: (strength: number) => void;
}) {
  const { t } = useTranslation();
  const current = effects ? normalizeEffects(effects) : effectsFromLegacyMode(mode, strength);
  const softBackdrop = current.backdrop === 'wash' && current.wash_style === 'soft';
  const legacyBackdrop = current.backdrop === 'wash' && !softBackdrop;
  const activeMode = current.backdrop !== 'none' ? current.backdrop : current.outline > 0 ? 'outline' : current.halo > 0 ? 'halo' : 'none';
  const activeStrength = activeMode === 'outline' ? current.outline : activeMode === 'halo' ? current.halo : current.strength;
  const activeEffects = Number(current.outline > 0) + Number(current.halo > 0) + Number(current.backdrop !== 'none');
  const samplingKey = backdropSampling?.key;
  const [sampling, setSampling] = useState(false);
  const pendingSampling = useRef<(() => void) | null>(null);
  const live = useRef({ samplingKey, onModeChange, onEffectsChange });
  useLayoutEffect(() => {
    live.current = { samplingKey, onModeChange, onEffectsChange };
  }, [samplingKey, onModeChange, onEffectsChange]);
  useLayoutEffect(() => {
    setSampling(false);
    return () => {
      pendingSampling.current?.();
      pendingSampling.current = null;
    };
  }, [samplingKey]);

  const cancelSampling = () => {
    if (!pendingSampling.current) return;
    pendingSampling.current();
    pendingSampling.current = null;
    setSampling(false);
  };
  const update = (patch: Partial<TextEffects>) => {
    cancelSampling();
    onEffectsChange(normalizeEffects({ ...current, ...patch }));
  };
  const chooseNaturalBackdrop = (next: TextEffects, preset = false) => {
    cancelSampling();
    const apply = (color: string | undefined) => {
      const textEffects = normalizeEffects({ ...next, color });
      if (preset) live.current.onModeChange('wash', textEffects);
      else live.current.onEffectsChange(textEffects);
    };
    if (!backdropSampling) {
      apply(undefined);
      return;
    }
    const context = backdropSampling;
    setSampling(true);
    pendingSampling.current = requestBackdropTint({
      ...context,
      isCurrent: () => live.current.samplingKey === context.key && context.isCurrent(),
    }, apply, () => {
      pendingSampling.current = null;
      setSampling(false);
    });
  };
  const selectMode = (option: TextReadabilityMode) => {
    if (option === 'wash') {
      chooseNaturalBackdrop(effectsFromMode('wash', current.strength), true);
    } else {
      cancelSampling();
      onModeChange(option, effectsFromMode(option, strength));
    }
  };
  const selectBackdrop = (value: string) => {
    if (value === 'wash') {
      chooseNaturalBackdrop({ ...effectsFromMode('wash', current.strength), outline: current.outline, halo: current.halo, seed: current.seed });
    } else if (value === 'none' || value === 'panel') {
      update({ backdrop: value, wash_style: undefined });
    }
  };
  const changeStrength = (value: number) => {
    if (!effects) {
      cancelSampling();
      onStrengthChange(value);
    } else if (activeMode === 'outline' || activeMode === 'halo') update({ [activeMode]: value });
    else update({ strength: value });
  };
  const legacyActions = 'rounded border border-border px-2 py-1 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary';

  return (
    <section className="grid min-w-0 gap-2.5 border-t border-border pt-2.5" data-canvas-inspector-section="readability"
      data-backdrop-style={softBackdrop ? 'soft' : legacyBackdrop ? 'legacy' : current.backdrop}>
      <div className="flex min-w-0 items-center justify-between gap-2">
        <h3 className="text-xs font-semibold text-foreground">{t('rightSidebar.readability')}</h3>
        <span className="truncate text-[10px] text-muted-foreground">
          {legacyBackdrop ? t('textDesign.legacyWash') : activeEffects > 1 ? t('textDesign.combined') : pageSpecific ? t('rightSidebar.currentPage') : ''}
        </span>
      </div>
      <div className="grid grid-cols-6 gap-1" role="group" aria-label={t('rightSidebar.readability')}>
        {MODES.map((option, index) => <button key={option} type="button" data-readability-mode={option}
          aria-pressed={activeMode === option} title={t(`rightSidebar.readabilityHints.${option}`)} onClick={() => selectMode(option)}
          className={`${index < 3 ? 'col-span-2' : 'col-span-3'} min-w-0 rounded border px-1 py-1 text-[11px] leading-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${activeMode === option ? 'border-primary/70 bg-muted font-semibold text-foreground' : 'border-border text-muted-foreground hover:bg-muted hover:text-foreground'}`}>
          {t(`rightSidebar.readabilityModes.${option}`)}
        </button>)}
      </div>
      {sampling && <div role="status" data-backdrop-sampling className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <span className="flex items-center gap-1"><span aria-hidden="true" className="size-3 shrink-0 animate-spin rounded-full border-2 border-current border-r-transparent" />{t('textDesign.samplingBackdropTint')}</span>
        <button type="button" data-backdrop-sampling-cancel onClick={cancelSampling}
          className="rounded px-1.5 py-0.5 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">{t('common.cancel')}</button>
      </div>}
      {activeMode !== 'none' && <SliderControl field="readability-strength" label={t('rightSidebar.readabilityStrength')} value={activeStrength}
        min={activeMode === 'wash' ? 0 : Math.min(20, activeStrength)} max={100} defaultValue={55} unit="%" onChange={changeStrength} />}
      {current.backdrop !== 'none' && <div className="flex min-w-0 flex-wrap items-center justify-between gap-1.5">
        <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">{t('textDesign.tint')}
          <input type="color" data-backdrop-tint className="h-6 w-9 rounded border border-border bg-background p-0.5"
            value={current.color || (softBackdrop ? getDefaultNaturalBackdropTint(textColor) : getDefaultBackdropTint(textColor, current.backdrop))}
            onChange={event => update({ color: event.target.value })} />
        </label>
        {softBackdrop && <button type="button" data-natural-backdrop-resample disabled={!backdropSampling}
          onClick={() => chooseNaturalBackdrop(current)} className={legacyActions + ' disabled:opacity-40'}>{t('textDesign.sampleBackdropTint')}</button>}
      </div>}

      <details className="text-xs" data-readability-advanced>
        <summary className="cursor-pointer rounded py-0.5 text-[11px] font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">{t('textDesign.combine')}</summary>
        <div className="grid min-w-0 gap-2.5 pt-2">
          {activeMode !== 'outline' && <SliderControl field="readability-outline" label={t('textDesign.outline')} value={current.outline}
            min={0} max={100} defaultValue={0} unit="%" onChange={outline => update({ outline })} />}
          {activeMode !== 'halo' && <SliderControl field="readability-halo" label={t('textDesign.halo')} value={current.halo}
            min={0} max={100} defaultValue={0} unit="%" onChange={halo => update({ halo })} />}
          {(activeMode === 'outline' || activeMode === 'halo') && <button type="button" data-readability-clear={activeMode}
            className={legacyActions} onClick={() => update({ [activeMode]: 0 })}>
            {t(activeMode === 'outline' ? 'textDesign.removeOutline' : 'textDesign.removeHalo')}
          </button>}
          <label className="flex min-w-0 items-center justify-between gap-2 text-[11px] text-muted-foreground">{t('textDesign.backdrop')}
            <select className="h-7 min-w-0 rounded border border-border bg-background px-1 text-xs text-foreground" data-backdrop-mode
              value={legacyBackdrop ? 'legacy-wash' : current.backdrop} onChange={event => selectBackdrop(event.target.value)}>
              {legacyBackdrop && <option value="legacy-wash" disabled>{t('textDesign.legacyWash')}</option>}
              {(['none', 'wash', 'panel'] as const).map(value => <option key={value} value={value}>{t(`rightSidebar.readabilityModes.${value}`)}</option>)}
            </select>
          </label>
          {softBackdrop && <SliderControl field="backdrop-feather" label={t('textDesign.softFeather')} value={current.feather}
            min={0} max={100} defaultValue={80} unit="%" onChange={feather => update({ feather })} />}
          {legacyBackdrop && <>
            <SliderControl field="backdrop-roughness" label={t('textDesign.roughness')} value={current.roughness} min={0} max={100} defaultValue={35} unit="%" onChange={roughness => update({ roughness })} />
            <SliderControl field="backdrop-feather" label={t('textDesign.feather')} value={current.feather} min={0} max={100} defaultValue={80} unit="%" onChange={feather => update({ feather })} />
            <div className="grid min-w-0 grid-cols-2 gap-1">
              <button type="button" className={legacyActions} onClick={() => {
                const defaults = effectsFromLegacyMode('wash', current.strength);
                update({ roughness: defaults.roughness, feather: defaults.feather });
              }}>{t('textDesign.resetEdges')}</button>
              <button type="button" className={legacyActions} onClick={() => update({ seed: (current.seed + 1) >>> 0 })}>{t('textDesign.newWash')}</button>
            </div>
          </>}
        </div>
      </details>
    </section>
  );
}
