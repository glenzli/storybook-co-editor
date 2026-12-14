import { ImageIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import './studio.css';

export interface StudioBlankPageProps {
  text: string;
  scene: string;
  label: string;
}

export function StudioBlankPage({ text, scene, label }: StudioBlankPageProps) {
  const { t } = useTranslation();

  return (
    <article className="studio-paper" aria-label={`${label} · ${t('studio.pending')}`}>
      <div className="studio-paper-inner">
        <div className="studio-paper-scene">
          <ImageIcon aria-hidden="true" strokeWidth={1.2} />
          <p className="studio-paper-status">{t('studio.pending')}</p>
          {scene && <p className="studio-paper-scene-copy">{scene}</p>}
        </div>
        <div className="studio-paper-caption">
          {text && <p>{text}</p>}
          <small>{label}</small>
        </div>
      </div>
    </article>
  );
}
