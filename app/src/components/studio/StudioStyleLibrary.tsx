import { Check, Download, FilePlus, Import, Search, Trash2 } from 'lucide-react';
import { open, save } from '@tauri-apps/plugin-dialog';
import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { localizeAppError } from '../../i18n';
import { StudioImageZoomDialog } from './StudioPanels';
import { StyleToolDialog, StyleToolImage, type StyleToolZoom } from './StudioStyleToolPrimitives';
import {
  exportStyleProfile, getStyleProfile, searchStyleProfiles, STYLE_PROFILE_NAME_LIMIT,
  type StyleProfileDetail, type StyleProfileSummary,
} from './styleToolsApi';
import { useStyleToolOperation, type StudioStyleToolState } from './useStudioStyleTools';

const PROFILE_STATUSES = new Set([
  'experimental', 'draft', 'unvalidated', 'text-only', 'pilot-passed-with-references',
  'validated-with-references', 'validated-text-only', 'validated',
]);

function ProfileStatus({ status }: { status: string }) {
  const { t } = useTranslation();
  const shown = PROFILE_STATUSES.has(status) ? status : 'unvalidated';
  return <span className="studio-style-profile-status" data-style-profile-status={shown}>
    {t(`studio.styleTools.profileStatuses.${shown}`)}
  </span>;
}

function scoreText(value: unknown) {
  const score = typeof value === 'number' ? value
    : typeof value === 'string' && /^\d+(?:\.\d+)?(?:\/100)?$/.test(value) ? Number(value.split('/')[0]) : Number.NaN;
  return score >= 0 && score <= 100 ? `${score}/100` : undefined;
}

function ProfileValidation({ validation }: { validation: Record<string, unknown> }) {
  const { t } = useTranslation();
  const statusText = (status: unknown) => {
    if (status === 'passed' || status === 'failed' || status === 'untested') return t(`studio.styleTools.validationStates.${status}`);
    if (status === 'pilot-passed') return t('studio.styleTools.pilotPassed');
    if (status === 'single-scene exploratory') return t('studio.styleTools.exploratory');
    if (status === 'experimental') return t('studio.styleTools.profileStatuses.experimental');
  };
  const condition = validation.condition === 'references' ? t('studio.styleTools.referenceAssisted')
    : validation.condition === 'textOnly' ? t('studio.styleTools.textOnly') : undefined;
  const selectedScore = scoreText(validation.visualScore ?? validation.score);
  const contentFailure = (passed: unknown) => passed === false ? t('studio.styleTools.contentFail') : undefined;
  const testResult = (status: unknown, score: unknown, contentPass: unknown) =>
    [statusText(status), scoreText(score), contentFailure(contentPass)].filter(Boolean).join(' · ');
  const rows = [
    { label: t('studio.styleTools.visualScore'), value: selectedScore
      && [selectedScore, condition, contentFailure(validation.contentPass)].filter(Boolean).join(' · ') },
    { label: t('studio.styleTools.referenceAssisted'),
      value: testResult(validation.referenceAssisted, validation.referenceAssistedScore, validation.referenceAssistedContentPass) },
    { label: t('studio.styleTools.textOnly'), value: testResult(validation.textOnly, validation.textOnlyScore, validation.textOnlyContentPass) },
    { label: t('studio.styleTools.holdoutScore'), value: scoreText(validation.holdoutScore) },
    { label: t('studio.styleTools.threshold'), value: selectedScore ? scoreText(validation.threshold) : undefined },
  ].filter(row => row.value);
  if (!rows.length) return null;
  return <section className="studio-style-tool-section">
    <h3>{t('studio.styleTools.validationRecord')}</h3>
    <dl className="studio-style-profile-evidence">
      {rows.map(row => <div key={row.label}><dt>{row.label}</dt><dd>{row.value}</dd></div>)}
    </dl>
  </section>;
}

function ProfileDetails({ profile, zoom }: {
  profile: StyleProfileSummary;
  zoom: (image: StyleToolZoom) => void;
}) {
  const { t } = useTranslation();
  const [detail, setDetail] = useState<StyleProfileDetail>();
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  const { id, updatedAt } = profile;
  useEffect(() => {
    let disposed = false;
    setError('');
    setDetail(undefined);
    void getStyleProfile(id).then(value => {
      if (!disposed) setDetail(value);
    }).catch(failure => {
      if (!disposed) setError(localizeAppError(failure));
    });
    return () => { disposed = true; };
  }, [attempt, id, updatedAt]);

  if (error) return <div className="studio-style-tool-error" role="alert">
    <span>{error}</span><button type="button" className="studio-button" onClick={() => retry(value => value + 1)}>{t('studio.retry')}</button>
  </div>;
  if (!detail) return <p role="status" className="studio-help">{t('studio.styleTools.loading')}</p>;
  return <StudioStyleProfileContent detail={detail} zoom={zoom} />;
}

export function StudioStyleProfileContent({ detail, zoom }: {
  detail: StyleProfileDetail;
  zoom: (image: StyleToolZoom) => void;
}) {
  const { t } = useTranslation();
  const model = detail.generator?.model;
  const effort = detail.generator?.effort;
  return <div className="studio-style-profile-content">
    {detail.previewAvailable && <figure className="studio-style-profile-preview">
      <StyleToolImage asset={{ kind: 'profile', profileId: detail.id }}
        label={t('studio.styleTools.preview')} zoom={zoom} />
      <figcaption>{t('studio.styleTools.preview')}</figcaption>
    </figure>}
    <section className="studio-style-tool-section">
      <h3>{t('studio.styleTools.prompt')}</h3>
      {detail.prompt ? <p className="studio-style-prompt-preview">{detail.prompt}</p>
        : <p className="studio-help">{t('studio.styleTools.noPrompt')}</p>}
    </section>
    {typeof model === 'string' && <p className="studio-style-profile-model">
      {t('studio.styleTools.generator')}: {model}{typeof effort === 'string' && effort ? ` · ${effort}` : ''}
    </p>}
    {detail.validation && <ProfileValidation validation={detail.validation} />}
  </div>;
}

function safeProfileFilename(name: string, extension: 'scstyle' | 'md') {
  const basename = name.replace(/[\\/:*?"<>|]/g, '-').trim().slice(0, 100).replace(/\.+$/, '');
  return `${basename || 'style'}.${extension}`;
}

export function StudioStyleLibrary({ tools, canSaveCurrent, unsavedStyle, close }: {
  tools: StudioStyleToolState;
  canSaveCurrent: boolean;
  unsavedStyle: boolean;
  close: () => void;
}) {
  const { t } = useTranslation();
  const searchId = useId();
  const nameId = useId();
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState(tools.currentProfile?.id ?? null);
  const [savingCurrent, setSavingCurrent] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [image, setImage] = useState<StyleToolZoom | null>(null);
  const op = useStyleToolOperation();
  const profiles = searchStyleProfiles(tools.profiles, query);
  const selected = profiles.find(profile => profile.id === selectedId)
    ?? (!selectedId && !query.trim() ? profiles.find(profile => profile.id === tools.currentProfile?.id) : undefined) ?? profiles[0];
  const busy = Boolean(op.pending);
  const select = (id: string) => {
    setSelectedId(id);
    setDeletingId(null);
    op.clear();
  };
  const selectNew = (profile: StyleProfileSummary) => {
    setQuery('');
    select(profile.id);
  };

  const importProfile = () => op.run('import', async () => {
    const path = await open({ title: t('studio.styleTools.import'), multiple: false, filters: [
      { name: t('studio.styleTools.profileFiles'), extensions: ['scstyle', 'md'] },
    ] });
    if (typeof path === 'string') selectNew(await tools.loadProfile(path));
  });

  const exportProfile = (profile: StyleProfileSummary, format: 'scstyle' | 'md') => op.run('export', async () => {
    const path = await save({ title: t('studio.styleTools.export'), defaultPath: safeProfileFilename(profile.name, format),
      filters: [{ name: t(format === 'scstyle' ? 'studio.styleTools.packageFile' : 'studio.styleTools.markdownFile'), extensions: [format] }] });
    if (typeof path === 'string') await exportStyleProfile(profile.id, path);
  });

  const saveCurrent = () => op.run('save', async () => {
    if (!name.trim() || !canSaveCurrent || unsavedStyle) return;
    selectNew(await tools.saveCurrent(name.trim()));
    setSavingCurrent(false);
    setName('');
  });

  return <StyleToolDialog title={t('studio.styleTools.library')} className="studio-style-library-dialog" busy={busy} close={close}>
    <div className="studio-style-library-content" data-style-library>
      <aside className="studio-style-library-sidebar">
        <label htmlFor={searchId} className="sr-only">{t('studio.styleTools.search')}</label>
        <div className="studio-style-search">
          <Search size={15} aria-hidden="true" />
          <input id={searchId} type="search" autoFocus placeholder={t('studio.styleTools.search')} value={query}
            data-style-profile-search onChange={event => { setQuery(event.currentTarget.value); setDeletingId(null); }} />
        </div>
        <div className="studio-style-library-toolbar">
          <button type="button" className="studio-button" disabled={busy} data-style-profile-import onClick={() => void importProfile()}>
            <Import size={14} aria-hidden="true" />{t('studio.styleTools.import')}
          </button>
          <button type="button" className="studio-button" disabled={busy || !canSaveCurrent || unsavedStyle}
            title={unsavedStyle ? t('studio.styleTools.unsavedStyle') : undefined} data-style-profile-save-current
            onClick={() => { setSavingCurrent(value => !value); setName(''); op.clear(); }}>
            <FilePlus size={14} aria-hidden="true" />{t('studio.styleTools.saveCurrent')}
          </button>
        </div>
        {unsavedStyle && <p className="studio-help">{t('studio.styleTools.unsavedStyle')}</p>}
        {savingCurrent && <form className="studio-style-name-form" onSubmit={event => { event.preventDefault(); void saveCurrent(); }}>
          <label htmlFor={nameId}>{t('studio.styleTools.name')}</label>
          <input id={nameId} type="text" autoFocus maxLength={STYLE_PROFILE_NAME_LIMIT} value={name} data-style-profile-name
            onChange={event => setName(event.currentTarget.value)} placeholder={t('studio.styleTools.nameHint')} />
          <div className="studio-actions">
            <button type="button" className="studio-button" disabled={busy} onClick={() => setSavingCurrent(false)}>{t('common.cancel')}</button>
            <button type="submit" className="studio-button studio-button--primary" disabled={busy || !name.trim()}>{t('studio.saveStyle')}</button>
          </div>
        </form>}
        {tools.profilesError && <div role="alert" className="studio-style-tool-error">
          <span>{tools.profilesError}</span>
          <button type="button" className="studio-button" onClick={() => void tools.refreshProfiles()} disabled={tools.profilesLoading}>{t('studio.retry')}</button>
        </div>}
        {profiles.length ? <ul className="studio-style-profile-list">
          {profiles.map(profile => <li key={profile.id}>
            <button type="button" data-style-profile-item={profile.id} className="studio-style-profile-list-item"
              aria-pressed={selected?.id === profile.id} disabled={busy} onClick={() => select(profile.id)} title={profile.name}>
              <StyleToolImage asset={profile.previewAvailable ? { kind: 'profile', profileId: profile.id } : undefined}
                label={profile.name} lazy />
              <span className="studio-style-profile-list-content">
                <strong>{profile.name}</strong>
                <ProfileStatus status={profile.status} />
              </span>
              {tools.currentProfile?.id === profile.id && <Check size={15} className="studio-style-profile-current"
                aria-label={t('studio.styleTools.current')} />}
            </button>
          </li>)}
        </ul> : <p className="studio-style-empty" role="status">{tools.profilesLoading ? t('studio.styleTools.loading')
          : query.trim() ? t('studio.styleTools.noMatches') : t('studio.styleTools.emptyLibrary')}</p>}
      </aside>
      <section className="studio-style-library-detail">
        {selected ? <>
          <div className="studio-style-profile-heading">
            <div><h3>{selected.name}</h3><ProfileStatus status={selected.status} /></div>
            <span className="studio-help">{t('studio.styleTools.revision', { revision: selected.revision })}</span>
          </div>
          <div className="studio-style-library-detail-scroll" key={selected.id}>
            <ProfileDetails profile={selected} zoom={setImage} />
          </div>
          {op.error && <p className="studio-error-text" role="alert">{op.error}</p>}
          {deletingId === selected.id ? <div className="studio-style-delete-confirm" role="group" aria-label={t('common.delete')}>
            <p>{t('studio.styleTools.confirmDelete', { name: selected.name })}</p>
            <div className="studio-actions">
              <button type="button" className="studio-button" disabled={busy} onClick={() => setDeletingId(null)}>{t('common.cancel')}</button>
              <button type="button" className="studio-button studio-style-destructive" data-style-profile-delete-confirm
                disabled={busy} onClick={() => void op.run('delete', async () => {
                  await tools.remove(selected.id);
                  setSelectedId(null);
                  setDeletingId(null);
                })}>{t('common.delete')}</button>
            </div>
          </div> : <div className="studio-style-library-actions">
            <button type="button" className="studio-icon-button studio-style-delete-button" aria-label={t('common.delete')}
              title={t('common.delete')} data-style-profile-delete disabled={busy} onClick={() => { setDeletingId(selected.id); op.clear(); }}>
              <Trash2 size={16} aria-hidden="true" />
            </button>
            <label className="studio-style-export">
              <Download size={15} aria-hidden="true" />
              <select value="" aria-label={t('studio.styleTools.export')} data-style-profile-export disabled={busy} onChange={event => {
                const format = event.currentTarget.value;
                if (format === 'scstyle' || format === 'md') void exportProfile(selected, format);
              }}>
                <option value="" disabled>{t('studio.styleTools.export')}</option>
                <option value="scstyle">{t('studio.styleTools.packageFile')}</option>
                <option value="md">{t('studio.styleTools.markdownFile')}</option>
              </select>
            </label>
            <button type="button" className="studio-button studio-button--primary" data-style-profile-apply disabled={busy}
              onClick={() => void op.run('apply', async () => { if (await tools.apply(selected.id)) close(); })}>
              {op.pending === 'apply' ? t('studio.applying') : t('studio.styleTools.apply')}
            </button>
          </div>}
        </> : op.error ? <p className="studio-error-text" role="alert">{op.error}</p> : null}
      </section>
    </div>
    {image && <StudioImageZoomDialog src={image.src} label={image.label} onClose={() => setImage(null)} />}
  </StyleToolDialog>;
}
