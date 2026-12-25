import { ImageIcon } from 'lucide-react';
import type { KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import './studio.css';

export interface StudioBlankPageProps {
  text: string;
  scene: string;
  label: string;
}

export function StudioBlankPage({ text, scene, label, onEditImage, onEditText }: StudioBlankPageProps & {
  onEditImage?: () => void;
  onEditText?: () => void;
}) {
  const { t } = useTranslation();
  const editTarget = (action: (() => void) | undefined, name: string) => action && ({
    role: 'button', tabIndex: 0,
    title: t('layout.doubleClickToEdit', { name }), 'aria-label': t('layout.openRegionInspector', { name }),
    onDoubleClick: action,
    onKeyDown: (event: KeyboardEvent) => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); action(); }
    },
  });

  return (
    <article className="studio-paper" aria-label={`${label} · ${t('studio.pending')}`}>
      <div className="studio-paper-inner">
        <div className="studio-paper-scene canvas-pending-target" {...editTarget(onEditImage, t('rightSidebar.canvasImageTool'))}>
          <ImageIcon aria-hidden="true" strokeWidth={1.2} />
          <p className="studio-paper-status">{t('studio.pending')}</p>
          {scene && <p className="studio-paper-scene-copy">{scene}</p>}
        </div>
        <div className="studio-paper-caption">
          {text && <p className="canvas-pending-target" {...editTarget(onEditText, t('layout.caption'))}>{text}</p>}
          <small>{label}</small>
        </div>
      </div>
    </article>
  );
}
