import { invoke } from '@tauri-apps/api/core';
import { ArrowLeft, Check, Languages, Loader2, Sparkles, X } from 'lucide-react';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { localizeAppError } from '../i18n';
import {
  getProjectLanguage,
  isProjectLanguageTagTaken,
  MAX_PROJECT_LANGUAGE_TAG_LENGTH,
  normalizeProjectLanguageTag,
  suggestNewContentLanguage,
  type ProjectLanguageSeed,
} from '../project/languages';
import type { ProjectState, PublicationMetadata } from '../project/model';
import { validateStoryScript } from '../story/script';
import {
  formatStudioModelName, modelEfforts, type StudioModelSelection, type useStudioModels,
} from './studio/studioModels';
import { ContentLanguagePicker } from './ContentLanguagePicker';

type CreationMode = 'blank' | 'translate';

interface TranslationResult {
  script: string;
  publication_metadata?: PublicationMetadata;
  notes: string;
}

interface TranslationProposal extends TranslationResult {
  sourceLanguage: string;
  targetLanguage: string;
  revision: string;
}

interface AddContentLanguageDialogProps {
  projectState: ProjectState;
  languages: string[];
  activeLanguage: string;
  aiEnabled: boolean;
  models: Pick<ReturnType<typeof useStudioModels>, 'catalog' | 'selection' | 'codex' | 'agy' | 'agyEnabled' | 'retry'>;
  onClose: () => void;
  onAdd: (language: string, seed?: ProjectLanguageSeed) => void;
}

const fieldClass = 'h-9 w-full rounded-md border border-border bg-background px-3 text-sm outline-none focus:ring-1 focus:ring-primary disabled:cursor-not-allowed disabled:opacity-50';
const translationModelKey = 'storybook-translation-model';
const translationProviders = ['codex', 'agy'] as const;

function modelKey(selection: StudioModelSelection) {
  return `${selection.provider ?? 'codex'}:${selection.model}`;
}

export function AddContentLanguageDialog({
  projectState,
  languages,
  activeLanguage,
  aiEnabled,
  models,
  onClose,
  onAdd,
}: AddContentLanguageDialogProps) {
  const { t } = useTranslation();
  const [targetLanguage, setTargetLanguage] = useState(() => suggestNewContentLanguage(languages, activeLanguage));
  const [sourceLanguage, setSourceLanguage] = useState(activeLanguage);
  const [mode, setMode] = useState<CreationMode>(aiEnabled ? 'translate' : 'blank');
  const [requestedModel, setSelectedModel] = useState(() => {
    const legacyModel = localStorage.getItem('storybook-codex-translate-model');
    return localStorage.getItem(translationModelKey) ?? (legacyModel ? `codex:${legacyModel}` : '');
  });
  const choices = models.catalog.flatMap(option => (option.variants ?? [option]).map(variant => {
    const effort = option.variants ? ('effort' in variant ? variant.effort : undefined)
      : models.selection.model === option.model && (models.selection.provider ?? 'codex') === 'codex'
          && modelEfforts(option).includes(models.selection.effort ?? '') ? models.selection.effort : option.defaultReasoningEffort;
    const selection = { provider: option.provider, model: variant.model, effort };
    return { selection, key: modelKey(selection), label: formatStudioModelName(variant.displayName || variant.model) };
  }));
  const selectedModel = requestedModel
    ? choices.find(option => option.key === requestedModel)
    : choices.find(option => option.key === modelKey(models.selection)) ?? choices[0];
  const loadingModels = models.codex.loading || models.agy.loading;
  const [isTranslating, setIsTranslating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [proposal, setProposal] = useState<TranslationProposal | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const latestRevisionRef = useRef(projectState.last_modified);

  useLayoutEffect(() => {
    latestRevisionRef.current = projectState.last_modified;
  }, [projectState.last_modified]);

  useLayoutEffect(() => {
    if (dialog.current && !dialog.current.open) {
      dialog.current.showModal();
      dialog.current.querySelector<HTMLButtonElement>('[data-target-language-picker]')?.focus();
    }
  }, []);

  const sourceContent = useMemo(
    () => getProjectLanguage(projectState, sourceLanguage),
    [projectState, sourceLanguage],
  );
  const proposalIssues = proposal ? validateStoryScript(proposal.script) : [];

  const normalizedTarget = normalizeProjectLanguageTag(targetLanguage);
  const targetIsDuplicate = normalizedTarget ? isProjectLanguageTagTaken(languages, normalizedTarget) : false;
  const canTranslate = aiEnabled && selectedModel && sourceContent.script.trim();

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (isTranslating) return;
    const target = normalizeProjectLanguageTag(targetLanguage);
    if (!target) {
      setError(t('contentLanguage.invalid'));
      return;
    }
    if (target.length > MAX_PROJECT_LANGUAGE_TAG_LENGTH) {
      setError(t('contentLanguage.tagTooLong', { max: MAX_PROJECT_LANGUAGE_TAG_LENGTH }));
      return;
    }
    if (isProjectLanguageTagTaken(languages, target)) {
      setError(t('contentLanguage.duplicate', { language: target }));
      return;
    }
    if (mode === 'blank') {
      onAdd(target);
      dialog.current?.close();
      return;
    }
    if (!canTranslate || !selectedModel) return;

    const expectedRevision = projectState.last_modified;
    setIsTranslating(true);
    setError(null);
    localStorage.setItem(translationModelKey, selectedModel.key);
    try {
      const result = await invoke<TranslationResult>('translate_story', {
        script: sourceContent.script,
        sourceLanguage,
        targetLanguage: target,
        publicationMetadata: sourceContent.publication_metadata || null,
        ...selectedModel.selection,
      });
      if (latestRevisionRef.current !== expectedRevision) {
        setError(localizeAppError('STALE_PROJECT_STATE'));
        return;
      }
      setProposal({ ...result, sourceLanguage, targetLanguage: target, revision: expectedRevision });
    } catch (reason) {
      setError(t('contentLanguage.translationFailed', { error: localizeAppError(reason) }));
    } finally {
      setIsTranslating(false);
    }
  };

  const applyProposal = () => {
    if (!proposal || !proposal.script.trim() || proposalIssues.length > 0) return;
    if (projectState.last_modified !== proposal.revision) {
      setProposal(null);
      setError(localizeAppError('STALE_PROJECT_STATE'));
      return;
    }
    if (isProjectLanguageTagTaken(languages, proposal.targetLanguage)) {
      setError(t('contentLanguage.duplicate', { language: proposal.targetLanguage }));
      setProposal(null);
      return;
    }
    onAdd(proposal.targetLanguage, {
      script: proposal.script.trim(),
      publication_metadata: proposal.publication_metadata,
    });
    dialog.current?.close();
  };

  const metadata = proposal?.publication_metadata;
  const metadataRows = metadata ? [
    [t('publication.fields.workTitle'), metadata.title],
    [
      t('publication.fields.contributors'),
      metadata.contributors
        ?.map(contributor => `${t(`publication.roles.${contributor.role}`)}：${contributor.name}`)
        .join('；'),
    ],
    [t('publication.fields.publisher'), metadata.publisher],
    [t('publication.fields.description'), metadata.description],
    [t('publication.fields.keywords'), metadata.keywords?.join('、')],
    [t('publication.fields.copyrightHolder'), metadata.copyright_holder],
    [t('publication.fields.copyrightNotice'), metadata.copyright_notice],
  ].filter((row): row is [string, string] => Boolean(row[1]?.trim())) : [];

  return (
    <dialog ref={dialog}
      className="m-auto max-h-[90vh] w-11/12 max-w-2xl overflow-hidden rounded-lg border border-border bg-background p-0 text-foreground shadow-2xl backdrop:bg-black/45"
      aria-modal="true"
      aria-labelledby="add-content-language-title"
      onClose={onClose}
      onCancel={event => { if (isTranslating) event.preventDefault(); }}
      onClick={event => {
        if (isTranslating || event.target !== event.currentTarget) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        if (event.clientX < bounds.left || event.clientX > bounds.right
          || event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.current?.close();
      }}>
      <section className="flex max-h-[90vh] min-h-0 flex-col overflow-hidden">
        <header className="flex items-center justify-between border-b border-border px-5 py-4">
          <div className="flex items-center gap-2">
            <Languages size={18} className="text-primary" />
            <h2 id="add-content-language-title" className="text-base font-semibold">
              {proposal ? t('contentLanguage.reviewTitle') : t('contentLanguage.addTitle')}
            </h2>
          </div>
          <button
            type="button"
            onClick={() => dialog.current?.close()}
            disabled={isTranslating}
            className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
            title={t('common.close')}
            aria-label={t('common.close')}
          >
            <X size={16} />
          </button>
        </header>

        {proposal ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
              <p className="text-sm text-muted-foreground">
                {t('contentLanguage.reviewDescription', {
                  source: proposal.sourceLanguage,
                  target: proposal.targetLanguage,
                })}
              </p>
              <label className="grid gap-1.5">
                <span className="text-xs font-medium text-muted-foreground">
                  {t('contentLanguage.translatedScript')}
                </span>
                <textarea
                  value={proposal.script}
                  onChange={event => setProposal(current => current ? { ...current, script: event.target.value } : current)}
                  className="min-h-64 w-full resize-y rounded-md border border-border bg-background p-3 font-mono text-sm outline-none focus:ring-1 focus:ring-primary"
                />
              </label>
              {proposalIssues.length > 0 && (
                <p className="text-sm text-red-500">{t('contentLanguage.invalidProposal')}</p>
              )}
              <section className="space-y-2">
                <h3 className="text-xs font-medium text-muted-foreground">
                  {t('contentLanguage.translatedMetadata')}
                </h3>
                {metadataRows.length > 0 ? (
                  <dl className="grid gap-2 rounded-md border border-border bg-muted/20 p-3 text-sm">
                    {metadataRows.map(([label, value]) => (
                      <div key={label} className="grid grid-cols-[140px_1fr] gap-3">
                        <dt className="text-muted-foreground">{label}</dt>
                        <dd className="whitespace-pre-wrap break-words">{value}</dd>
                      </div>
                    ))}
                  </dl>
                ) : (
                  <p className="text-sm text-muted-foreground">{t('contentLanguage.noMetadata')}</p>
                )}
              </section>
              {proposal.notes && (
                <section className="rounded-md border border-border bg-muted/20 p-3 text-sm">
                  <h3 className="mb-1 text-xs font-medium text-muted-foreground">
                    {t('contentLanguage.notes')}
                  </h3>
                  <p className="whitespace-pre-wrap">{proposal.notes}</p>
                </section>
              )}
            </div>
            <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-5 py-4">
              <button
                type="button"
                onClick={() => setProposal(null)}
                className="inline-flex h-9 items-center gap-1.5 rounded-md border border-border px-3 text-sm hover:bg-muted"
              >
                <ArrowLeft size={14} /> {t('contentLanguage.back')}
              </button>
              <button
                type="button"
                onClick={applyProposal}
                disabled={!proposal.script.trim() || proposalIssues.length > 0}
                className="inline-flex h-9 items-center gap-1.5 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Check size={14} /> {t('contentLanguage.createTranslated')}
              </button>
            </footer>
          </div>
        ) : (
          <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
            <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
              <ContentLanguagePicker value={targetLanguage} existing={languages} disabled={isTranslating}
                onChange={language => { setTargetLanguage(language); setError(null); }} />

              <section className="grid gap-2">
                <span className="text-xs font-medium text-muted-foreground">
                  {t('contentLanguage.creationMode')}
                </span>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={isTranslating}
                    onClick={() => {
                      setMode('blank');
                      setError(null);
                    }}
                    className={`rounded-md border px-3 py-2 text-sm ${mode === 'blank' ? 'border-primary bg-primary/10 text-foreground' : 'border-border text-muted-foreground hover:bg-muted'}`}
                  >
                    {t('contentLanguage.blank')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMode('translate');
                      setError(null);
                    }}
                    disabled={isTranslating}
                    className={`inline-flex items-center justify-center gap-1.5 rounded-md border px-3 py-2 text-sm disabled:cursor-not-allowed disabled:opacity-40 ${mode === 'translate' ? 'border-primary bg-primary/10 text-foreground' : 'border-border text-muted-foreground hover:bg-muted'}`}
                  >
                    <Sparkles size={14} /> {t('contentLanguage.translateWithAi')}
                  </button>
                </div>
              </section>

              {mode === 'translate' && (
                <section className="space-y-4 rounded-md border border-border bg-muted/15 p-4">
                  <label className="grid gap-1.5">
                    <span className="text-xs font-medium text-muted-foreground">
                      {t('contentLanguage.sourceLanguage')}
                    </span>
                    <select
                      value={sourceLanguage}
                      onChange={event => setSourceLanguage(event.target.value)}
                      className={fieldClass}
                      disabled={isTranslating}
                    >
                      {languages.map(language => <option key={language} value={language}>{language}</option>)}
                    </select>
                  </label>
                  <label className="grid gap-1.5">
                    <span className="text-xs font-medium text-muted-foreground">
                      {t('contentLanguage.model')}
                    </span>
                    <select
                      value={selectedModel?.key ?? ''}
                      onChange={event => setSelectedModel(event.target.value)}
                      className={fieldClass}
                      disabled={!aiEnabled || !choices.length || isTranslating}
                    >
                      {!selectedModel && <option value="" disabled>{t(loadingModels ? 'contentLanguage.loadingModels'
                        : choices.length ? 'contentLanguage.chooseTranslationModel' : 'ai.noModels')}</option>}
                      {translationProviders.map(provider => {
                        const options = choices.filter(option => option.selection.provider === provider);
                        return options.length > 0 && <optgroup key={provider} label={t(`ai.runtimeNames.${provider}`)}>
                          {options.map(option => <option key={option.key} value={option.key}>{option.label}</option>)}
                        </optgroup>;
                      })}
                    </select>
                  </label>
                  {!aiEnabled && <p role="status" className="text-sm text-muted-foreground">{t('contentLanguage.translationAiOff')}</p>}
                  {aiEnabled && translationProviders.map(provider => {
                    if (choices.some(option => option.selection.provider === provider)) return null;
                    const name = t(`ai.runtimeNames.${provider}`);
                    const entry = models[provider];
                    const enabled = provider === 'codex' || models.agyEnabled;
                    const message = !enabled ? t('contentLanguage.translationAgyOff')
                      : entry.loading ? t('ai.runtimeModelsLoading')
                        : entry.error ? localizeAppError(entry.error) : t('ai.runtimeModelsEmpty');
                    return <div key={provider} data-translation-provider-status={provider} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <p role="status" className="min-w-0 flex-1 text-xs leading-5 text-muted-foreground">
                        <span className="me-2 font-medium text-foreground">{name}</span>{message}
                      </p>
                      {enabled && !entry.loading && <button type="button" onClick={() => models.retry(provider)} disabled={isTranslating}
                        aria-label={t('contentLanguage.retryProviderModels', { name })}
                        className="h-7 rounded-md border border-border px-2.5 text-xs hover:bg-muted disabled:opacity-40">
                        {t('studio.retry')}
                      </button>}
                    </div>;
                  })}
                  {!sourceContent.script.trim() && (
                    <p className="text-sm text-amber-600 dark:text-amber-400">
                      {t('contentLanguage.sourceEmpty')}
                    </p>
                  )}
                  <p className="text-xs leading-5 text-muted-foreground">
                    {t('contentLanguage.translationScope')}
                  </p>
                </section>
              )}

              {(targetIsDuplicate || error) && (
                <p className="text-sm text-red-500">
                  {targetIsDuplicate
                    ? t('contentLanguage.duplicate', { language: normalizedTarget })
                    : error}
                </p>
              )}
            </div>

            <footer className="flex flex-wrap justify-end gap-2 border-t border-border px-5 py-4">
              <button
                type="button"
                onClick={() => dialog.current?.close()}
                disabled={isTranslating}
                className="h-9 rounded-md border border-border px-4 text-sm hover:bg-muted disabled:opacity-40"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                disabled={isTranslating || !normalizedTarget || targetIsDuplicate || (mode === 'translate' && !canTranslate)}
                className="inline-flex h-9 items-center gap-1.5 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {isTranslating && <Loader2 size={14} className="animate-spin" />}
                {isTranslating
                  ? t('contentLanguage.translating')
                  : mode === 'translate'
                    ? t('contentLanguage.translate')
                    : t('contentLanguage.createBlank')}
              </button>
            </footer>
          </form>
        )}
      </section>
    </dialog>
  );
}
