import { FileText, Trash2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { studioImageUrl } from './studioRequests';
import type { useStudioMaterials } from './useStudioMaterials';

interface StudioComposerMaterialsProps {
  source?: { filename?: string; length: number };
  references: string[];
  materials: Pick<ReturnType<typeof useStudioMaterials>, 'referenceNames' | 'loading' | 'removeReference'>;
  viewManuscript: () => void;
  detachManuscript: () => void;
  viewReference: (filename: string) => void;
}

export function StudioComposerMaterials({ source, references, materials, viewManuscript, detachManuscript, viewReference }: StudioComposerMaterialsProps) {
  const { t } = useTranslation();
  if (!source && !references.length) return null;

  return (
    <div className="studio-composer-materials">
      {source && <div className="studio-source-chip">
        <button type="button" className="studio-manuscript-card" onClick={viewManuscript} title={source.filename || t('studio.manuscript')}>
          <span className="studio-manuscript-icon"><FileText size={18} aria-hidden="true" /></span>
          <span className="studio-manuscript-caption">
            <strong>{source.filename || t('studio.manuscript')}</strong>
            <small>{source.filename ? `${t('studio.manuscriptShort')} · ` : ''}{t('studio.sourceLength', { count: source.length })}</small>
          </span>
        </button>
        <button type="button" className="studio-icon-button studio-source-detach" title={t('studio.detachManuscript')}
          aria-label={t('studio.detachManuscript')} onClick={detachManuscript}><X size={13} /></button>
      </div>}
      {references.length > 0 && <div className="studio-composer-references" role="group" aria-label={t('studio.referenceRole')}>
        <span>{t('studio.referenceRole')}</span>
        <ul className="studio-composer-reference-list">
          {references.map((filename, index) => {
            const name = materials.referenceNames[filename] || t('studio.reference', { number: index + 1 });
            const remove = t('studio.removeReference', { name });
            return (
              <li key={filename}>
                <button type="button" className="studio-composer-reference" aria-label={t('studio.viewReference', { name })}
                  title={name} onClick={() => viewReference(filename)}><img src={studioImageUrl(filename)} alt="" /></button>
                <button type="button" className="studio-icon-button studio-composer-reference-remove" disabled={materials.loading}
                  aria-label={remove} title={remove} onClick={() => materials.removeReference(filename)}><Trash2 size={11} /></button>
              </li>
            );
          })}
        </ul>
      </div>}
    </div>
  );
}
