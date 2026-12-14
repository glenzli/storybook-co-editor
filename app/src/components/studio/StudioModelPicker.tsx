import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { Check, ChevronDown, ChevronLeft, ChevronRight, RefreshCw, RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { useStudioModels } from './studioModels';

interface StudioModelPickerProps {
  models: ReturnType<typeof useStudioModels>;
  panelActive: boolean;
  onOpen: () => void;
}

const effortNames = new Map([
  ['none', 'None'], ['minimal', 'Minimal'], ['low', 'Low'], ['medium', 'Medium'],
  ['high', 'High'], ['xhigh', 'XHigh'], ['max', 'Max'], ['ultra', 'Ultra'],
]);

function formatModelName(name: string) {
  return name.replace(/^(GPT-\d+(?:\.\d+)*)-(Sol|Astra|Carbon)$/, '$1 $2');
}

export function StudioModelPicker({ models, panelActive, onOpen }: StudioModelPickerProps) {
  const { t } = useTranslation();
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const modelButton = useRef<HTMLButtonElement>(null);
  const selectedModel = useRef<HTMLButtonElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [showModels, setShowModels] = useState(false);
  const { model, effort } = models.selection;
  const modelName = formatModelName(models.catalog.find(option => option.model === model)?.displayName || model);
  const availableName = modelName || t(models.loading ? 'studio.modelLoadShort' : 'ai.noModels');
  const expanded = open && panelActive;
  const level = effort ? models.efforts.indexOf(effort) : -1;
  const label = (value: string) => effortNames.get(value) ?? value;
  const fullLabel = (value: string) => t('studio.effortLabel', { label: t(`studio.efforts.${value}`, { defaultValue: label(value) }), value });
  const effortName = effort ? label(effort) : t('studio.defaultEffort');
  const effortDetails = effort ? fullLabel(effort) : effortName;

  useLayoutEffect(() => {
    const settings = panel.current;
    const footer = root.current?.closest<HTMLElement>('.studio-composer-footer');
    const dock = root.current?.closest<HTMLElement>('.studio-dock');
    if (!expanded || !settings || !footer || !dock) return;
    const measure = () => {
      const space = footer.getBoundingClientRect().top - dock.getBoundingClientRect().top - 6;
      settings.style.setProperty('--studio-model-space', `${Math.max(0, space)}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(dock);
    const composer = footer.closest<HTMLElement>('.studio-composer');
    if (composer) observer.observe(composer);
    return () => observer.disconnect();
  }, [expanded]);

  useLayoutEffect(() => {
    if (!expanded) return;
    if (showModels) (selectedModel.current ?? back.current)?.focus();
    else modelButton.current?.focus();
  }, [expanded, showModels]);

  useLayoutEffect(() => {
    if (!panelActive) setOpen(false);
  }, [panelActive]);

  useEffect(() => {
    if (!expanded) return;
    const dismiss = (event: Event) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
    };
  }, [expanded]);

  return (
    <div ref={root} className="studio-model-picker" onKeyDown={event => {
      if (!expanded || event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
    }}>
      <button type="button" ref={trigger} className="studio-model-trigger" aria-expanded={expanded}
        aria-controls={expanded ? id : undefined} aria-label={t('studio.modelAndEffort', { model: availableName, effort: effortDetails })}
        title={`${availableName} · ${effortDetails}`} onClick={() => {
          if (!expanded) { onOpen(); setShowModels(false); }
          setOpen(!expanded);
        }}>
        <span className="studio-active-model">{availableName}</span>
        {model && <span className="studio-active-effort">{effortName}</span>}
        <ChevronDown size={12} className="studio-model-chevron" aria-hidden="true" />
      </button>
      {expanded && <div ref={panel} id={id} className="studio-model-settings" role="group" aria-label={t('studio.modelOptions')}>
        {showModels ? (
          <>
            <header className="studio-model-list-heading">
              <button type="button" ref={back} className="studio-icon-button" aria-label={t('studio.backToEffort')}
                title={t('studio.backToEffort')} onClick={() => setShowModels(false)}><ChevronLeft size={17} /></button>
              <strong>{t('studio.chooseModel')}</strong>
              <button type="button" className="studio-icon-button" disabled={models.loading} aria-label={t('studio.refreshModels')}
                title={t('studio.refreshModels')} onClick={models.retry}><RefreshCw size={15} /></button>
            </header>
            <ul className="studio-model-list">
              {models.catalog.map(option => (
                <li key={option.model}>
                  <button type="button" ref={option.model === model ? selectedModel : undefined} aria-pressed={option.model === model}
                    title={option.description || option.model} onClick={() => { models.setModel(option.model); setShowModels(false); }}>
                    <span>{formatModelName(option.displayName || option.model)}</span>
                    {option.model === model && <Check size={15} />}
                  </button>
                </li>
              ))}
            </ul>
            {!models.catalog.length && <p className="studio-model-empty" role="status">{t(models.loading ? 'studio.modelLoadShort' : 'ai.noModels')}</p>}
          </>
        ) : (
          <>
            <div className="studio-model-summary">
              <button type="button" className="studio-icon-button" disabled={models.loading} aria-label={t('studio.refreshModels')}
                title={t('studio.refreshModels')} onClick={models.retry}><RefreshCw size={16} /></button>
              <div className="studio-model-names">
                <strong className="studio-reasoning-label" title={effortDetails}>{effortName}</strong>
                <button type="button" className="studio-model-drilldown" ref={modelButton} onClick={() => setShowModels(true)}
                  aria-label={t('studio.changeModel', { model: availableName })} title={availableName}>
                  <span>{availableName}</span><ChevronRight size={14} />
                </button>
              </div>
              <button type="button" className="studio-icon-button" disabled={!effort} aria-label={t('studio.resetEffort')}
                title={t('studio.resetEffort')} onClick={() => models.setEffort('')}><RotateCcw size={16} /></button>
            </div>
            {models.efforts.length > 1 && level >= 0 && (
              <div className="studio-effort-track" style={{ '--studio-effort-progress': `${100 * level / (models.efforts.length - 1)}%` } as CSSProperties}>
                <div className="studio-effort-marks" aria-hidden="true">
                  {models.efforts.map((value, index) => <span key={value} data-passed={index <= level} />)}
                </div>
                <input type="range" min={0} max={models.efforts.length - 1} step={1} value={level} aria-label={t('studio.chooseEffort')}
                  aria-valuetext={effortDetails} onChange={event => models.setEffort(models.efforts[event.currentTarget.valueAsNumber])} />
              </div>
            )}
            {models.efforts.length > 0 && (level < 0 || models.efforts.length === 1) && (
              <div className="studio-effort-choices" role="group" aria-label={t('studio.chooseEffort')}>
                {models.efforts.map(value => (
                  <button key={value} type="button" className="studio-button" title={fullLabel(value)} aria-pressed={effort === value}
                    onClick={() => models.setEffort(value)}>{label(value)}</button>
                ))}
              </div>
            )}
          </>
        )}
      </div>}
    </div>
  );
}
