import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { Check, ChevronDown, ChevronLeft, ChevronRight, RefreshCw, RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useEditorMenu } from '../../editor/editorMenus';
import { formatStudioModelName, modelEfforts, studioModelName, studioModelOption, type StudioModelSelection, type useStudioModels } from './studioModels';
import type { AiProvider } from '../ai/aiSettings';
import { StudioQuotaPanel } from './StudioQuotaPanel';
import { lowestStudioQuotaWindow, quotaPercentLabel, quotaProviderName, quotaWindowSummary, useStudioQuota, type StudioQuotaTurn } from './studioQuota';

interface StudioModelPickerProps {
  models: ReturnType<typeof useStudioModels>;
  selection?: StudioModelSelection;
  panelActive: boolean;
  completedTurn?: StudioQuotaTurn;
  onOpen: () => void;
  onSelectionChange?: () => void;
}

const effortNames = new Map([
  ['none', 'None'], ['minimal', 'Minimal'], ['low', 'Low'], ['medium', 'Medium'],
  ['high', 'High'], ['xhigh', 'XHigh'], ['max', 'Max'], ['ultra', 'Ultra'],
]);

export function StudioModelPicker({ models, selection = models.selection, panelActive, completedTurn, onOpen, onSelectionChange }: StudioModelPickerProps) {
  const { t, i18n } = useTranslation();
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const quotaTrigger = useRef<HTMLButtonElement>(null);
  const modelButton = useRef<HTMLButtonElement>(null);
  const selectedModel = useRef<HTMLButtonElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const [popup, setPopup] = useEditorMenu<'model' | 'quota'>('studio');
  const [showModels, setShowModels] = useState(false);
  const [quotaHintDismissed, setQuotaHintDismissed] = useState(false);
  const { model, effort, provider = 'codex' } = selection;
  const option = studioModelOption(models.catalog, selection);
  const modelName = studioModelName(models.catalog, selection);
  const availableName = modelName || t(models[provider].loading ? 'studio.modelLoadShort' : 'ai.noModels');
  const expanded = popup !== null && panelActive;
  const modelExpanded = expanded && popup === 'model';
  const quotaExpanded = expanded && popup === 'quota';
  const quota = useStudioQuota(provider, panelActive, quotaExpanded,
    { codex: models.codex.runtimeRevision, agy: models.agy.runtimeRevision }, completedTurn);
  const lowestWindow = lowestStudioQuotaWindow(quota.entry);
  const lowestPercent = lowestWindow?.remainingPercent;
  const providerName = quotaProviderName(t, provider);
  const windowName = lowestWindow && quotaWindowSummary(t, provider, lowestWindow);
  const quotaName = t('studio.quota.open', { provider: providerName });
  const quotaTitle = lowestPercent === undefined ? t('studio.quota.unknownBalance', { provider: providerName })
    : t(windowName ? 'studio.quota.remainingInWindow' : 'studio.quota.lowestWindow', {
      provider: providerName, window: windowName, percent: quotaPercentLabel(lowestPercent, i18n.resolvedLanguage || i18n.language),
    });
  const efforts = modelEfforts(option);
  const level = effort ? efforts.indexOf(effort) : -1;
  const providers: AiProvider[] = models.agyEnabled ? ['codex', 'agy'] : ['codex'];
  const loading = models.codex.loading || models.agy.loading;
  const setEffort = (value: string) => {
    if (!option) return;
    models.setEffort(value, option);
    onSelectionChange?.();
  };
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
  }, [expanded, popup]);

  useLayoutEffect(() => {
    if (quotaExpanded) panel.current?.focus({ preventScroll: true });
    else if (modelExpanded && showModels) (selectedModel.current ?? back.current)?.focus();
    else if (modelExpanded) modelButton.current?.focus();
  }, [modelExpanded, quotaExpanded, showModels]);

  useLayoutEffect(() => {
    if (!panelActive) setPopup(null);
  }, [panelActive, setPopup]);

  useEffect(() => {
    if (!expanded) return;
    const dismiss = (event: Event) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setPopup(null);
    };
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('contextmenu', dismiss, true);
    document.addEventListener('focusin', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('contextmenu', dismiss, true);
      document.removeEventListener('focusin', dismiss);
    };
  }, [expanded, setPopup]);

  return (
    <div ref={root} className="studio-model-picker" onKeyDown={event => {
      if (event.key !== 'Escape') return;
      if (!expanded) {
        if (event.target !== quotaTrigger.current || quotaHintDismissed) return;
        event.stopPropagation();
        setQuotaHintDismissed(true);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setPopup(null);
      (popup === 'quota' ? quotaTrigger.current : trigger.current)?.focus();
      if (popup === 'quota') setQuotaHintDismissed(true);
    }}>
      <button type="button" ref={quotaTrigger} className="studio-quota-trigger" data-studio-quota-trigger
        data-provider={provider} data-quota-lowest-percent={lowestPercent} data-quota-limiting-window={lowestWindow?.label}
        data-quota-state={lowestPercent === undefined ? 'unknown' : lowestPercent === 0 ? 'zero' : 'available'} aria-expanded={quotaExpanded}
        aria-controls={quotaExpanded ? `${id}-quota` : undefined} aria-haspopup="dialog" aria-label={quotaName}
        aria-describedby={`${id}-quota-tooltip`} onFocus={() => setQuotaHintDismissed(false)} onPointerEnter={() => setQuotaHintDismissed(false)}
        onClick={() => {
          if (!quotaExpanded) onOpen();
          setPopup(quotaExpanded ? null : 'quota');
        }}>
        <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" className="studio-quota-ring">
          {lowestPercent !== undefined && <>
            <circle cx="10" cy="10" r="7.5" className="studio-quota-ring-track" data-quota-track />
            {lowestPercent > 0 && <circle cx="10" cy="10" r="7.5" pathLength="100" strokeDasharray={`${lowestPercent} 100`}
              transform="rotate(-90 10 10)" className="studio-quota-ring-fill" data-quota-arc />}
          </>}
          <path d="M10 6.65 13.35 10 10 13.35 6.65 10Z" className="studio-quota-ring-diamond" data-quota-diamond />
        </svg>
      </button>
      <span id={`${id}-quota-tooltip`} className="studio-quota-tooltip" role="tooltip" data-studio-quota-tooltip
        hidden={!panelActive || expanded || quotaHintDismissed}>{quotaTitle}</span>
      <button type="button" ref={trigger} className="studio-model-trigger" aria-expanded={modelExpanded}
        data-studio-model-id={model} data-studio-model-provider={provider}
        aria-controls={modelExpanded ? id : undefined} aria-label={t('studio.modelAndEffort', { model: availableName, effort: effortDetails })}
        title={`${t(`ai.runtimeNames.${provider}`)} · ${availableName} · ${effortDetails}`} onClick={() => {
          if (!modelExpanded) { onOpen(); setShowModels(false); }
          setPopup(modelExpanded ? null : 'model');
        }}>
        <span className="studio-active-model">{availableName}</span>
        {model && (provider === 'codex' || effort) && <span className="studio-active-effort">{effortName}</span>}
        <ChevronDown size={12} className="studio-model-chevron" aria-hidden="true" />
      </button>
      {quotaExpanded && <StudioQuotaPanel id={`${id}-quota`} panelRef={panel} provider={provider} entry={quota.entry} refresh={quota.refresh} />}
      {modelExpanded && <div ref={panel} id={id} className="studio-model-settings" role="group" aria-label={t('studio.modelOptions')}>
        {showModels ? (
          <>
            <header className="studio-model-list-heading">
              <button type="button" ref={back} className="studio-icon-button" aria-label={t('studio.backToEffort')}
                title={t('studio.backToEffort')} onClick={() => setShowModels(false)}><ChevronLeft size={17} /></button>
              <strong>{t('studio.chooseModel')}</strong>
              <button type="button" className="studio-icon-button" disabled={loading} aria-label={t('studio.refreshModels')}
                title={t('studio.refreshModels')} onClick={() => models.retry()}><RefreshCw size={15} /></button>
            </header>
            <ul className="studio-model-list">
              {providers.map(service => <li key={service} className="studio-model-group" data-studio-model-group={service}>
                <h4 className="studio-model-group-label">{t(`ai.runtimeNames.${service}`)}</h4>
                <ul>
                  {models.catalog.filter(item => item.provider === service).map(item => (
                    <li key={item.key}>
                      <button type="button" ref={item.key === option?.key ? selectedModel : undefined} aria-pressed={item.key === option?.key}
                        data-studio-model-option={item.key} data-model-provider={service}
                        data-model-id={item.variants?.[0]?.model ?? item.model}
                        data-model-variants={item.variants?.map(variant => variant.model).join(' ')}
                        title={item.description || item.variants?.map(variant => variant.model).join(' · ') || item.model}
                        onClick={() => { models.setModel(item); onSelectionChange?.(); setShowModels(false); }}>
                        <span>{formatStudioModelName(item.displayName || item.model)}</span>
                        {item.key === option?.key && <Check size={15} />}
                      </button>
                    </li>
                  ))}
                </ul>
                {!models.catalog.some(item => item.provider === service) && <p className="studio-model-empty" role="status">
                  {t(models[service].loading ? 'studio.modelLoadShort' : 'ai.noModels')}
                </p>}
              </li>)}
            </ul>
          </>
        ) : (
          <>
            <div className="studio-model-summary">
              <button type="button" className="studio-icon-button" disabled={loading} aria-label={t('studio.refreshModels')}
                title={t('studio.refreshModels')} onClick={() => models.retry()}><RefreshCw size={16} /></button>
              <div className="studio-model-names">
                <strong className="studio-reasoning-label" title={effortDetails}>{effortName}</strong>
                <button type="button" className="studio-model-drilldown" ref={modelButton} onClick={() => setShowModels(true)}
                  aria-label={t('studio.changeModel', { model: availableName })} title={availableName}>
                  <span>{availableName}</span><ChevronRight size={14} />
                </button>
              </div>
              <button type="button" className="studio-icon-button" disabled={!option || !effort} aria-label={t('studio.resetEffort')}
                title={t('studio.resetEffort')} onClick={() => setEffort('')}><RotateCcw size={16} /></button>
            </div>
            {efforts.length > 1 && level >= 0 && (
              <div className="studio-effort-track" style={{ '--studio-effort-progress': `${100 * level / (efforts.length - 1)}%` } as CSSProperties}>
                <div className="studio-effort-marks" aria-hidden="true">
                  {efforts.map((value, index) => <span key={value} data-passed={index <= level} />)}
                </div>
                <input type="range" data-studio-model-effort min={0} max={efforts.length - 1} step={1} value={level} aria-label={t('studio.chooseEffort')}
                  aria-valuetext={effortDetails} onChange={event => setEffort(efforts[event.currentTarget.valueAsNumber])} />
              </div>
            )}
            {efforts.length > 0 && (level < 0 || efforts.length === 1) && (
              <div className="studio-effort-choices" role="group" aria-label={t('studio.chooseEffort')}>
                {efforts.map(value => (
                  <button key={value} type="button" className="studio-button" title={fullLabel(value)} aria-pressed={effort === value}
                    onClick={() => setEffort(value)}>{label(value)}</button>
                ))}
              </div>
            )}
          </>
        )}
      </div>}
    </div>
  );
}
