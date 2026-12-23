import { FileText, X } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { WorkspaceAssets } from '../../project/instance';
import { StudioImageZoomDialog } from './StudioPanels';
import type { useStudioMaterials } from './useStudioMaterials';

interface StudioComposerMaterialsProps {
  assets: WorkspaceAssets;
  source?: { filename?: string; length: number };
  attachments: string[];
  materials: Pick<ReturnType<typeof useStudioMaterials>, 'referenceNames' | 'removeAttachment'>;
  viewManuscript: () => void;
  detachManuscript: () => void;
}

export function StudioComposerMaterials({ assets, source, attachments, materials, viewManuscript, detachManuscript }: StudioComposerMaterialsProps) {
  const { t } = useTranslation();
  const [preview, setPreview] = useState<{ filename: string; label: string } | null>(null);
  if (!source && !attachments.length) return null;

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
      {attachments.length > 0 && <div className="studio-composer-references" role="group" aria-label={t('studio.draftAttachments')}>
        <span>{t('studio.draftAttachments')}</span>
        <ul className="studio-composer-reference-list">
          {attachments.map((filename, index) => {
            const name = materials.referenceNames[filename] || t('studio.attachment', { number: index + 1 });
            const remove = t('studio.detachAttachment', { name });
            return (
              <li key={filename} data-studio-draft-attachment={filename}>
                <button type="button" className="studio-composer-reference" aria-label={t('studio.enlargeImage', { image: name })}
                  title={name} onClick={() => setPreview({ filename, label: name })}><img src={assets.image(filename)} alt="" /></button>
                <button type="button" className="studio-icon-button studio-composer-reference-remove" data-studio-detach-attachment
                  aria-label={remove} title={remove} onClick={() => materials.removeAttachment(filename)}><X size={12} /></button>
              </li>
            );
          })}
        </ul>
        {preview && <StudioImageZoomDialog src={assets.image(preview.filename)} label={preview.label} onClose={() => setPreview(null)} />}
      </div>}
    </div>
  );
}
