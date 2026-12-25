import { ChevronDown, ImagePlus, Square, Sparkles } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { localizeAppError } from '../../i18n';
import type { WorkspaceAssets } from '../../project/instance';
import { MAX_STUDIO_REFERENCES } from '../../storyboard/contract';
import { StudioImageZoomDialog } from './StudioPanels';
import { StyleToolDialog, StyleToolImage, type StyleToolZoom } from './StudioStyleToolPrimitives';
import {
  chooseStyleFitModel, resolveStyleFitRound, styleFitRoundCanSave, styleFitRoundCounts,
  STYLE_FIT_DEFAULT_ROUNDS, STYLE_FIT_DEFAULT_THRESHOLD, STYLE_FIT_DEFAULT_VALIDATION_IMAGES,
  STYLE_FIT_DIMENSIONS, STYLE_FIT_MAX_ROUNDS, STYLE_FIT_MAX_VALIDATION_IMAGES, STYLE_PROFILE_NAME_LIMIT,
  type StyleFitJob, type StyleFitRound,
} from './styleToolsApi';
import { formatStudioModelName, modelEfforts, type useStudioModels } from './studioModels';
import type { useStudioMaterials } from './useStudioMaterials';
import { useStyleToolOperation, type StudioStyleToolState } from './useStudioStyleTools';

const FIT_INSTRUCTIONS_LIMIT = 4000;
type FitModel = ReturnType<typeof chooseStyleFitModel>;

function FitModelFields({ models, label, value, change }: {
  models: ReturnType<typeof useStudioModels>;
  label: string;
  value: FitModel;
  change: (model: FitModel) => void;
}) {
  const { t } = useTranslation();
  const catalog = models.catalog.filter(option => option.provider === 'codex');
  const selected = catalog.find(option => option.model === value.model);
  return <fieldset className="studio-style-fit-model">
    <legend>{label}</legend>
    <select aria-label={label} value={value.model} onChange={event => {
      change(chooseStyleFitModel(catalog, { model: event.currentTarget.value, effort: value.effort }));
    }}>
      {!selected && <option value="">{t('ai.noModels')}</option>}
      {catalog.map(option => <option key={option.model} value={option.model}>{formatStudioModelName(option.displayName || option.model)}</option>)}
    </select>
    <select aria-label={`${label} · ${t('studio.chooseEffort')}`} value={value.effort}
      onChange={event => change({ ...value, effort: event.currentTarget.value })}>
      {!modelEfforts(selected).includes(value.effort) && <option value="">{t('studio.defaultEffort')}</option>}
      {modelEfforts(selected).map(effort => <option value={effort} key={effort}>
        {t(`studio.efforts.${effort}`, { defaultValue: effort })}
      </option>)}
    </select>
  </fieldset>;
}

export function StudioStyleFitStart({ tools, assets, references, materials, models, drawingReady, unsavedStyle, close, started }: {
  tools: StudioStyleToolState;
  assets: WorkspaceAssets;
  references: string[];
  materials: ReturnType<typeof useStudioMaterials>;
  models: ReturnType<typeof useStudioModels>;
  drawingReady: boolean;
  unsavedStyle: boolean;
  close: () => void;
  started: (job: StyleFitJob) => void;
}) {
  const { t } = useTranslation();
  const [extra, setExtra] = useState<{ filename: string; name: string }[]>([]);
  const [selected, setSelected] = useState(() => [...new Set([...references, ...materials.attachments])].slice(0, MAX_STUDIO_REFERENCES));
  const [name, setName] = useState('');
  const [instructions, setInstructions] = useState('');
  const [rounds, setRounds] = useState(STYLE_FIT_DEFAULT_ROUNDS);
  const [validation, setValidation] = useState(STYLE_FIT_DEFAULT_VALIDATION_IMAGES);
  const [threshold, setThreshold] = useState(STYLE_FIT_DEFAULT_THRESHOLD);
  const [generator, setGenerator] = useState(() => chooseStyleFitModel(models.catalog, models.codexSelection));
  const [critic, setCritic] = useState(() => chooseStyleFitModel(models.catalog, models.codexSelection));
  const op = useStyleToolOperation();
  const options = [...new Set([...references, ...materials.attachments, ...extra.map(item => item.filename)])];
  const selectedReferences = selected.filter(reference => options.includes(reference));
  const effectiveGenerator = chooseStyleFitModel(models.catalog, generator);
  const effectiveCritic = chooseStyleFitModel(models.catalog, critic);
  const names = { ...materials.referenceNames, ...Object.fromEntries(extra.map(item => [item.filename, item.name])) };
  const valid = selectedReferences.length && drawingReady && !tools.active && !tools.jobsLoading
    && effectiveGenerator.model && effectiveCritic.model
    && rounds >= 1 && rounds <= STYLE_FIT_MAX_ROUNDS && validation >= 1 && validation <= STYLE_FIT_MAX_VALIDATION_IMAGES
    && threshold >= 0 && threshold <= 100;
  const busy = Boolean(op.pending) || materials.loading;
  const add = async () => {
    const selectedImages = await materials.chooseFitReferences(MAX_STUDIO_REFERENCES - selectedReferences.length);
    if (!selectedImages?.length) return;
    setExtra(current => [...current, ...selectedImages.filter(item => !current.some(existing => existing.filename === item.filename))]);
    setSelected(current => [...new Set([...current.filter(reference => options.includes(reference)), ...selectedImages.map(item => item.filename)])]
      .slice(0, MAX_STUDIO_REFERENCES));
  };
  const submit = () => op.run('start', async () => {
    if (!valid) return;
    const job = await tools.start({
      name: name.trim() || undefined, instructions: instructions.trim() || undefined, referenceFilenames: selectedReferences,
      generatorModel: effectiveGenerator.model, generatorEffort: effectiveGenerator.effort || undefined,
      criticModel: effectiveCritic.model, criticEffort: effectiveCritic.effort || undefined,
      maxRounds: rounds, validationImages: validation, threshold,
    });
    started(job);
  });

  return <StyleToolDialog title={t('studio.styleTools.fit')} className="studio-style-fit-start-dialog" busy={busy} close={close}>
    <form className="studio-style-fit-start" data-style-fit-start-form onSubmit={event => { event.preventDefault(); void submit(); }}>
      <div className="studio-style-dialog-scroll">
        <section className="studio-style-tool-section">
          <div className="studio-style-subheading">
            <h3>{t('studio.styleTools.fitReferences')}</h3>
            <span className="studio-help">{selectedReferences.length}/{MAX_STUDIO_REFERENCES}</span>
          </div>
          <div className="studio-style-fit-reference-options">
            {options.map((filename, index) => {
              const checked = selectedReferences.includes(filename);
              const label = names[filename] || t('studio.reference', { number: index + 1 });
              return <label key={filename} className="studio-style-fit-reference-option" data-selected={checked} title={label}>
                <img src={assets.image(filename)} alt="" loading="lazy" />
                <input type="checkbox" checked={checked} aria-label={label} disabled={busy || (!checked && selectedReferences.length >= MAX_STUDIO_REFERENCES)}
                  data-style-fit-reference={filename} onChange={event => {
                    const selected = event.currentTarget.checked;
                    setSelected(previous => selected ? [...previous.filter(reference => options.includes(reference)), filename]
                      : previous.filter(item => item !== filename));
                  }} />
              </label>;
            })}
            <button type="button" className="studio-style-fit-add-reference" data-style-fit-add-reference
              disabled={busy || selectedReferences.length >= MAX_STUDIO_REFERENCES} onClick={() => void add()}>
              <ImagePlus size={21} aria-hidden="true" /><span>{t('studio.styleTools.addFitImages')}</span>
            </button>
          </div>
          <p className="studio-help">{t('studio.styleTools.fitReferenceHint')}</p>
          {materials.error && <p className="studio-error-text" role="alert">{materials.error}</p>}
        </section>
        <label className="studio-style-input-label">{t('studio.styleTools.nameOptional')}
          <input value={name} maxLength={STYLE_PROFILE_NAME_LIMIT} type="text" data-style-fit-name
            placeholder={t('studio.styleTools.nameHint')} onChange={event => setName(event.currentTarget.value)} />
        </label>
        <label className="studio-style-input-label">{t('studio.styleTools.fitInstructions')}
          <textarea value={instructions} maxLength={FIT_INSTRUCTIONS_LIMIT} rows={2} data-style-fit-instructions
            placeholder={t('studio.styleTools.fitInstructionsHint')} onChange={event => setInstructions(event.currentTarget.value)} />
        </label>
        {unsavedStyle && <p className="studio-help">{t('studio.styleTools.unsavedFitStyle')}</p>}
        <div className="studio-style-fit-models">
          <FitModelFields models={models} label={t('studio.styleTools.generator')} value={effectiveGenerator} change={setGenerator} />
          <FitModelFields models={models} label={t('studio.styleTools.critic')} value={effectiveCritic} change={setCritic} />
        </div>
        <div className="studio-style-fit-budget">
          <label className="studio-style-input-label">{t('studio.styleTools.maxRounds')}
            <input type="number" min={1} max={STYLE_FIT_MAX_ROUNDS} required value={rounds} data-style-fit-max-rounds
              onChange={event => setRounds(event.currentTarget.valueAsNumber || 0)} />
          </label>
          <label className="studio-style-input-label">{t('studio.styleTools.validationImages')}
            <input type="number" min={1} max={STYLE_FIT_MAX_VALIDATION_IMAGES} required value={validation} data-style-fit-validation-images
              onChange={event => setValidation(event.currentTarget.valueAsNumber || 0)} />
          </label>
          <label className="studio-style-input-label">{t('studio.styleTools.threshold')}
            <input type="number" min={0} max={100} required value={threshold} data-style-fit-threshold
              onChange={event => setThreshold(event.currentTarget.valueAsNumber || 0)} />
          </label>
        </div>
        <p className="studio-help">{t('studio.styleTools.imageBudget', { count: rounds + validation })}</p>
        {!drawingReady && <p className="studio-help" role="status">{t('studio.unavailableQueue')}</p>}
        {tools.active && <p className="studio-help" role="status">{t('studio.styleTools.alreadyRunning')}</p>}
        {op.error && <p role="alert" className="studio-error-text">{op.error}</p>}
      </div>
      <footer className="studio-style-dialog-actions">
        <button type="button" className="studio-button" disabled={busy} onClick={close}>{t('common.cancel')}</button>
        <button type="submit" className="studio-button studio-button--primary" disabled={!valid || busy} data-style-fit-start>
          <Sparkles size={14} aria-hidden="true" />{op.pending === 'start' ? t('studio.styleTools.startingFit') : t('studio.styleTools.startFit')}
        </button>
      </footer>
    </form>
  </StyleToolDialog>;
}

function formatFitDuration(startedAt: number, completedAt: number) {
  const seconds = Math.floor(Math.max(0, completedAt - startedAt) / 1000);
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}

function FitElapsed({ job }: { job: StyleFitJob }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (job.status !== 'running') return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [job.status]);
  return <span>{t('studio.styleTools.elapsed', { time: formatFitDuration(job.createdAt, job.status === 'running' ? Math.max(now, job.updatedAt) : job.updatedAt) })}</span>;
}

function FitStatus({ job, stopping = false }: { job: StyleFitJob; stopping?: boolean }) {
  const { t } = useTranslation();
  const key = stopping && job.status === 'running' ? 'fitStatuses.stopping'
    : job.status === 'running' && job.phase !== 'idle' ? `fitPhases.${job.phase}` : `fitStatuses.${job.status}`;
  return <span className="studio-style-fit-status" data-fit-status={job.status} role="status">
    <span className="studio-style-fit-status-dot" aria-hidden="true" />{t(`studio.styleTools.${key}`)}
  </span>;
}

export function StudioStyleFitProgress({ job, workspaceId, compare, stop, stopping = false }: {
  job: StyleFitJob;
  workspaceId: string;
  compare: () => void;
  stop: () => Promise<void>;
  stopping?: boolean;
}) {
  const { t } = useTranslation();
  const op = useStyleToolOperation();
  const best = job.rounds.find(round => round.id === job.bestRoundId);
  const counts = styleFitRoundCounts(job);
  return <section className="studio-style-fit-card" aria-label={t('studio.styleTools.fitProgress')}
    data-style-fit-card={job.id} data-style-fit-status={job.status}>
    <div className="studio-style-fit-card-top">
      {best?.assetId && <div className="studio-style-fit-card-preview">
        <StyleToolImage asset={{ kind: 'fit', workspaceId, jobId: job.id, assetId: best.assetId }} label={t('studio.styleTools.bestRound')} />
      </div>}
      <div className="studio-style-fit-card-summary">
        <strong title={job.name}>{job.name}</strong>
        <FitStatus job={job} stopping={stopping} />
      </div>
      {job.status === 'running' && <button type="button" className="studio-icon-button studio-style-stop-fit"
        title={t('studio.styleTools.stopFit')} aria-label={t('studio.styleTools.stopFit')} data-style-fit-stop disabled={Boolean(op.pending) || stopping}
        onClick={() => void op.run('cancel', stop)}><Square size={14} aria-hidden="true" /></button>}
      <button type="button" className="studio-button studio-style-compare-fit" data-style-fit-compare onClick={compare}>
        {t('studio.compare')}<ChevronDown size={12} aria-hidden="true" />
      </button>
    </div>
    <div className="studio-style-fit-card-metrics">
      <span>{t('studio.styleTools.roundCount', { count: counts.fit, total: job.config.maxRounds })}</span>
      <span>{best?.evaluation ? t('studio.styleTools.bestScore', { score: best.evaluation.score }) : t('studio.styleTools.awaitingScore')}</span>
      <span>{t('studio.styleTools.targetScore', { score: job.config.threshold })}</span>
      <FitElapsed job={job} />
    </div>
    {counts.validation > 0 && <p className="studio-help">{t('studio.styleTools.validationCount', { count: counts.validation, total: job.config.validationImages })}</p>}
    {job.error && <p className="studio-error-text" role="alert">{localizeAppError(job.error)}</p>}
    {op.error && <p className="studio-error-text" role="alert">{op.error}</p>}
  </section>;
}

function FitSample({ round, job, workspaceId, label, zoom }: {
  round: StyleFitRound;
  job: StyleFitJob;
  workspaceId: string;
  label: string;
  zoom: (image: StyleToolZoom) => void;
}) {
  const { t } = useTranslation();
  return <figure className="studio-style-fit-sample">
    <StyleToolImage asset={round.assetId ? { kind: 'fit', workspaceId, jobId: job.id, assetId: round.assetId } : undefined}
      label={label} zoom={zoom} />
    <figcaption>
      <strong>{label}</strong>
      <span>{round.evaluation ? `${round.evaluation.score}/100` : t(`studio.styleTools.roundStatuses.${round.status}`)}</span>
    </figcaption>
  </figure>;
}

function FitEvaluation({ round }: { round: StyleFitRound }) {
  const { t } = useTranslation();
  const evaluation = round.evaluation;
  if (!evaluation) return round.error ? <p role="alert" className="studio-error-text">{localizeAppError(round.error)}</p> : null;
  return <div className="studio-style-fit-evaluation">
    <div className="studio-style-subheading">
      <h3>{t('studio.styleTools.evaluation')}</h3>
      <span className="studio-help">{t(evaluation.contentPass ? 'studio.styleTools.contentPass' : 'studio.styleTools.contentFail')}</span>
    </div>
    <div className="studio-style-fit-ratings">
      {STYLE_FIT_DIMENSIONS.map(dimension => <div key={dimension} data-style-fit-dimension={dimension}>
        <span>{t(`studio.styleTools.dimensions.${dimension}`)}</span>
        <progress max={4} value={evaluation.dimensions[dimension]} />
        <strong>{evaluation.dimensions[dimension]}/4</strong>
      </div>)}
    </div>
    {evaluation.observations && <div className="studio-style-fit-notes"><h4>{t('studio.styleTools.observations')}</h4>
      <p>{Array.isArray(evaluation.observations) ? evaluation.observations.join('\n') : evaluation.observations}</p></div>}
    {evaluation.improvements && <div className="studio-style-fit-notes"><h4>{t('studio.styleTools.improvements')}</h4>
      <p>{Array.isArray(evaluation.improvements) ? evaluation.improvements.join('\n') : evaluation.improvements}</p></div>}
  </div>;
}

function FitRoundContent({ job, round, workspaceId, label, zoom }: {
  job: StyleFitJob;
  round: StyleFitRound;
  workspaceId: string;
  label: (round: StyleFitRound) => string;
  zoom: (image: StyleToolZoom) => void;
}) {
  const { t } = useTranslation();
  const fits = job.rounds.filter(item => item.kind === 'fit');
  const index = fits.findIndex(item => item.id === round.id);
  const best = fits.find(item => item.id === job.bestRoundId);
  const prior = fits.slice(0, index).reverse().find(item => item.assetId);
  const comparison = best && best.id !== round.id ? best : prior;
  return <>
    <div className="studio-style-fit-comparison">
      <FitSample round={round} job={job} workspaceId={workspaceId} label={label(round)} zoom={zoom} />
      {comparison && <FitSample round={comparison} job={job} workspaceId={workspaceId}
        label={comparison.id === best?.id ? t('studio.styleTools.bestRound') : label(comparison)} zoom={zoom} />}
    </div>
    {round.completedAt && <p className="studio-help">{t('studio.styleTools.elapsed', { time: formatFitDuration(round.startedAt, round.completedAt) })}</p>}
    {(round.generationUsage || round.criticUsage) && <p className="studio-help studio-style-call-usage">
      {round.generationUsage && <span>{t('studio.styleTools.callDuration', { label: t('studio.styleTools.generator'), time: formatFitDuration(0, round.generationUsage.elapsedMs) })}</span>}
      {round.criticUsage && <span>{t('studio.styleTools.callDuration', { label: t('studio.styleTools.critic'), time: formatFitDuration(0, round.criticUsage.elapsedMs) })}</span>}
    </p>}
    <FitEvaluation round={round} />
    <details className="studio-style-report">
      <summary>{t('studio.styleTools.prompt')}</summary>
      <p className="studio-style-prompt-preview">{round.prompt}</p>
      <h4>{t('studio.styleTools.testScene')}</h4><p className="studio-style-prompt-preview">{round.scene}</p>
    </details>
  </>;
}

function FitValidation({ job, workspaceId, zoom }: {
  job: StyleFitJob;
  workspaceId: string;
  zoom: (image: StyleToolZoom) => void;
}) {
  const { t } = useTranslation();
  const validation = job.rounds.filter(round => round.kind === 'validation');
  return <section className="studio-style-tool-section studio-style-fit-validation" aria-label={t('studio.styleTools.independentValidation')}>
    <div className="studio-style-subheading"><h3>{t('studio.styleTools.independentValidation')}</h3>
      {job.validationPassed && <span className="studio-style-validation-pass">{t('studio.styleTools.validationPassed')}</span>}
    </div>
    {!validation.length ? <p className="studio-help">{t(job.status === 'running' ? 'studio.styleTools.validationPending' : 'studio.styleTools.validationMissing')}</p>
      : <div className="studio-style-validation-samples">
        {validation.map((round, index) => <div key={round.id} className="studio-style-validation-sample" data-condition={round.condition}>
          <FitSample job={job} round={round} workspaceId={workspaceId} zoom={zoom} label={t(`studio.styleTools.conditions.${round.condition}`, { number: index + 1 })} />
          {round.evaluation && <p className="studio-help">{t(round.evaluation.contentPass ? 'studio.styleTools.contentPass' : 'studio.styleTools.contentFail')}</p>}
          {round.error && <p className="studio-error-text" role="alert">{localizeAppError(round.error)}</p>}
          {round.evaluation && <details className="studio-style-report">
            <summary>{t('studio.styleTools.evaluation')}</summary>
            <FitEvaluation round={round} />
            <p className="studio-style-prompt-preview">{round.scene}</p>
          </details>}
        </div>)}
      </div>}
  </section>;
}

function FitSave({ job, round, tools, label, close, operation }: {
  job: StyleFitJob;
  round: StyleFitRound;
  tools: StudioStyleToolState;
  label: string;
  close: () => void;
  operation: ReturnType<typeof useStyleToolOperation>;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [name, setName] = useState(() => {
    const suffix = ` · ${label}`;
    const base = job.name.slice(0, Math.max(0, STYLE_PROFILE_NAME_LIMIT - suffix.length)).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
    return `${base}${suffix}`.slice(0, STYLE_PROFILE_NAME_LIMIT);
  });
  const [saved, setSaved] = useState<{ name: string; id: string } | null>(null);
  const currentSaved = saved?.name === name.trim() ? saved : null;
  const save = async (apply = false) => operation.run(apply ? 'apply' : 'save', async () => {
    if (!name.trim()) return;
    const profileId = currentSaved?.id ?? (await tools.saveRound(job.id, round.id, name.trim())).id;
    setSaved({ id: profileId, name: name.trim() });
    if (apply && await tools.apply(profileId)) close();
  });
  return <form className="studio-style-fit-save" onSubmit={event => { event.preventDefault(); void save(); }}>
    <label htmlFor={id} className="studio-style-input-label">{t('studio.styleTools.name')}
      <input id={id} value={name} data-style-fit-profile-name type="text" maxLength={STYLE_PROFILE_NAME_LIMIT}
        onChange={event => setName(event.currentTarget.value)} />
    </label>
    <div className="studio-actions">
      <button type="submit" className="studio-button" disabled={!name.trim() || Boolean(operation.pending) || !!currentSaved}
        data-style-fit-save-profile>{t('studio.styleTools.saveToLibrary')}</button>
      <button type="button" className="studio-button studio-button--primary" disabled={!name.trim() || Boolean(operation.pending)}
        data-style-fit-adopt onClick={() => void save(true)}>{t(currentSaved ? 'studio.styleTools.apply' : 'studio.styleTools.saveAndApply')}</button>
    </div>
    {currentSaved ? <p role="status" className="studio-style-validation-pass studio-style-fit-save-note">{t('studio.styleTools.savedToLibrary')}</p>
      : <p className="studio-help studio-style-fit-save-note">{t('studio.styleTools.fitLibraryContents')}</p>}
  </form>;
}

function FitContinue({ job, tools, operation }: {
  job: StyleFitJob;
  tools: StudioStyleToolState;
  operation: ReturnType<typeof useStyleToolOperation>;
}) {
  const { t } = useTranslation();
  const remaining = Math.max(0, STYLE_FIT_MAX_ROUNDS - job.config.maxRounds);
  const recovering = job.status === 'failed' || job.status === 'cancelled';
  const retryable = recovering && (styleFitRoundCounts(job).fit < job.config.maxRounds
    || job.rounds.some(round => Boolean(round.assetId) && !round.evaluation));
  const [rounds, setRounds] = useState(retryable ? 0 : Math.min(2, remaining));
  const [feedback, setFeedback] = useState('');
  if (job.status === 'running' || (!remaining && !retryable)) return null;
  return <details className="studio-style-fit-continue">
    <summary>{t('studio.styleTools.continueFit')}</summary>
    <form onSubmit={event => {
      event.preventDefault();
      void operation.run('continue', async () => {
        await tools.resume(job.id, rounds || undefined, feedback.trim() || undefined);
        setFeedback('');
      });
    }}>
      {remaining > 0 && <label className="studio-style-input-label">{t('studio.styleTools.additionalRounds')}
        <input type="number" min={retryable ? 0 : 1} max={remaining} required value={Math.min(rounds, remaining)} data-style-fit-additional-rounds
          onChange={event => setRounds(event.currentTarget.valueAsNumber || 0)} />
      </label>}
      {retryable && rounds === 0 && <p className="studio-help">{t('studio.styleTools.resumeBudget')}</p>}
      <label className="studio-style-input-label">{t('studio.styleTools.feedback')}
        <textarea rows={2} maxLength={FIT_INSTRUCTIONS_LIMIT} value={feedback} data-style-fit-feedback
          placeholder={t('studio.styleTools.feedbackHint')} onChange={event => setFeedback(event.currentTarget.value)} />
      </label>
      <button type="submit" className="studio-button studio-button--primary" disabled={rounds < (retryable ? 0 : 1) || rounds > remaining || Boolean(operation.pending) || tools.active}
        data-style-fit-continue>{t('studio.styleTools.continueFit')}</button>
    </form>
  </details>;
}

function FitJobDetail({ job, workspaceId, tools, zoom, close, operation }: {
  job: StyleFitJob;
  workspaceId: string;
  tools: StudioStyleToolState;
  zoom: (image: StyleToolZoom) => void;
  close: () => void;
  operation: ReturnType<typeof useStyleToolOperation>;
}) {
  const { t } = useTranslation();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const fits = job.rounds.filter(round => round.kind === 'fit');
  const validations = job.rounds.filter(round => round.kind === 'validation');
  const round = resolveStyleFitRound(job, selectedId);
  const label = (item: StyleFitRound) => {
    if (item.kind === 'validation') return t(`studio.styleTools.conditions.${item.condition}`, { number: validations.findIndex(candidate => candidate.id === item.id) + 1 });
    const index = fits.findIndex(candidate => candidate.id === item.id);
    return index === 0 ? t('studio.styleTools.initialRound') : t('studio.styleTools.iteration', { number: index });
  };
  const busy = Boolean(operation.pending);
  const stopping = tools.stoppingJobs.includes(job.id);
  return <div className="studio-style-fit-job-shell">
    <div className="studio-style-dialog-scroll studio-style-fit-job-detail">
    <div className="studio-style-fit-detail-head">
      <div><strong>{job.name}</strong><FitStatus job={job} stopping={stopping} /></div>
      <FitElapsed job={job} />
      {job.status === 'running' && <button type="button" data-style-fit-detail-stop className="studio-button" disabled={busy || stopping}
        onClick={() => void operation.run('cancel', async () => { await tools.cancel(job.id); })}>
        <Square size={13} aria-hidden="true" />{t('studio.styleTools.stopFit')}
      </button>}
    </div>
    <p className="studio-help">{t('studio.styleTools.generator')}: {job.config.generatorModel} · {job.config.generatorEffort || t('studio.defaultEffort')}
      {' / '}{t('studio.styleTools.critic')}: {job.config.criticModel} · {job.config.criticEffort || t('studio.defaultEffort')}</p>
    <p className="studio-help">{t('studio.styleTools.passCriteria', { score: job.config.threshold })}</p>
    <section className="studio-style-tool-section">
      <h3>{t('studio.styleTools.fitReferences')}</h3>
      <div className="studio-style-detail-references">
        {job.references.map((reference, index) => <figure key={reference.id}>
          <StyleToolImage asset={{ kind: 'fit', workspaceId, jobId: job.id, assetId: reference.id }}
            label={t('studio.reference', { number: index + 1 })} zoom={zoom} />
          <figcaption>{t(reference.role === 'heldOutEvaluationReference' ? 'studio.styleTools.heldOutReference' : 'studio.styleTools.generationReference')}</figcaption>
        </figure>)}
      </div>
    </section>
    {round && fits.length > 0 ? <section className="studio-style-tool-section">
      <div className="studio-style-subheading">
        <h3>{t('studio.styleTools.fitIterations')}</h3>
        <select value={round.id} aria-label={t('studio.styleTools.fitIterations')} data-style-fit-round-select
          onChange={event => { setSelectedId(event.currentTarget.value); operation.clear(); }}>
          {[fits, validations].filter(group => group.length).map(group => <optgroup key={group[0].kind}
            label={t(group[0].kind === 'fit' ? 'studio.styleTools.fitIterations' : 'studio.styleTools.independentValidation')}>
            {group.map(item => <option key={item.id} value={item.id}>
              {label(item)} · {item.evaluation ? `${item.evaluation.score}/100` : t(`studio.styleTools.roundStatuses.${item.status}`)}
              {item.id === job.bestRoundId ? ` · ${t('studio.styleTools.bestRound')}` : ''}
            </option>)}
          </optgroup>)}
        </select>
      </div>
      <FitRoundContent job={job} round={round} workspaceId={workspaceId} label={label} zoom={zoom} />
    </section> : <p role="status" className="studio-help">{t('studio.styleTools.noFitRounds')}</p>}
    <FitValidation job={job} workspaceId={workspaceId} zoom={zoom} />
    {job.error && <p role="alert" className="studio-error-text">{localizeAppError(job.error)}</p>}
    {!!job.failures?.length && <details className="studio-style-report">
      <summary>{t('studio.styleTools.failureHistory', { count: job.failures.length })}</summary>
      <ul className="studio-style-failure-list">
        {job.failures.map((failure, index) => <li key={`${failure.at}:${index}`}>
          <span>{new Date(failure.at).toLocaleString()} · {t(`studio.styleTools.fitPhases.${failure.phase}`, { defaultValue: failure.phase })}</span>
          <p>{localizeAppError(failure.error)}</p>
        </li>)}
      </ul>
    </details>}
    {job.usage && job.usage.completedCalls > 0 && <p className="studio-help">
      {t('studio.styleTools.fitUsage', { calls: job.usage.completedCalls, usageCalls: job.usage.callsWithUsage,
        tokens: job.usage.reportedTotalTokens.toLocaleString() })}
    </p>}
    <FitContinue key={job.config.maxRounds} job={job} tools={tools} operation={operation} />
    </div>
    {operation.error && <p role="alert" className="studio-error-text studio-style-fit-operation-error">{operation.error}</p>}
    {round && styleFitRoundCanSave(round) && <div className="studio-style-fit-save-footer">
      <FitSave key={round.id} job={job} round={round} tools={tools} label={label(round)} close={close} operation={operation} />
    </div>}
  </div>;
}

export function StudioStyleFitDetail({ tools, workspaceId, initialJobId, close }: {
  tools: StudioStyleToolState;
  workspaceId: string;
  initialJobId: string;
  close: () => void;
}) {
  const { t } = useTranslation();
  const [jobId, setJobId] = useState(initialJobId);
  const [image, setImage] = useState<StyleToolZoom | null>(null);
  const op = useStyleToolOperation();
  const job = tools.jobs.find(candidate => candidate.id === jobId) ?? tools.latestJob;
  return <StyleToolDialog title={t('studio.styleTools.fitComparison')} className="studio-style-fit-detail-dialog" busy={Boolean(op.pending)} close={close}>
    <div className="studio-style-fit-detail-shell" data-style-fit-detail={job?.id}>
      {tools.jobs.length > 1 && <label className="studio-style-input-label studio-style-fit-history">
        {t('studio.styleTools.fitHistory')}
        <select value={job?.id ?? ''} data-style-fit-job-select onChange={event => { setJobId(event.currentTarget.value); op.clear(); }}>
          {tools.jobs.map(item => <option key={item.id} value={item.id}>{item.name} · {new Date(item.createdAt).toLocaleString()} · {t(`studio.styleTools.fitStatuses.${item.status}`)}</option>)}
        </select>
      </label>}
      {job ? <FitJobDetail key={job.id} job={job} workspaceId={workspaceId} tools={tools} zoom={setImage} close={close} operation={op} />
        : <p className="studio-help" role="status">{t('studio.styleTools.loading')}</p>}
    </div>
    {image && <StudioImageZoomDialog src={image.src} label={image.label} onClose={() => setImage(null)} />}
  </StyleToolDialog>;
}
