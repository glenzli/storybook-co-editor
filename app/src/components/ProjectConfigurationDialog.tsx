import { useId, useLayoutEffect, useRef, useState, type ComponentProps } from 'react';
import { Settings2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ContentLanguageSwitcher } from './ContentLanguageSwitcher';
import { CanvasSettings } from './right-sidebar/CanvasSettings';

interface ProjectConfigurationDialogProps {
  languageSettings: ComponentProps<typeof ContentLanguageSwitcher>;
  canvasSettings: Omit<ComponentProps<typeof CanvasSettings>, 'open' | 'onToggle'>;
  onClose: () => void;
}

export function ProjectConfigurationDialog({ languageSettings, canvasSettings, onClose }: ProjectConfigurationDialogProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const languageTitleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [isCanvasOpen, setIsCanvasOpen] = useState(true);

  useLayoutEffect(() => {
    if (!dialog.current || dialog.current.open) return;
    dialog.current.showModal();
    dialog.current.querySelector<HTMLSelectElement>('select')?.focus();
  }, []);

  return (
    <dialog ref={dialog} data-project-configuration aria-modal="true" aria-labelledby={titleId}
      onClose={event => { if (event.target === event.currentTarget) onClose(); }}
      className="m-auto max-h-[90vh] w-11/12 max-w-lg overflow-y-auto rounded-lg border border-border bg-background p-0 text-foreground shadow-2xl backdrop:bg-black/45">
      <header className="flex items-center justify-between gap-3 border-b border-border px-5 py-4">
        <div className="flex items-center gap-2.5">
          <Settings2 size={17} aria-hidden="true" className="text-muted-foreground" />
          <h2 id={titleId} className="text-base font-semibold">{t('header.projectConfiguration')}</h2>
        </div>
        <button type="button" onClick={() => dialog.current?.close()} aria-label={t('common.close')} title={t('common.close')}
          className="grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      <div className="space-y-5 px-5 py-4">
        <section aria-labelledby={languageTitleId}>
          <h3 id={languageTitleId} className="mb-2 text-sm font-medium">{t('contentLanguage.label')}</h3>
          <ContentLanguageSwitcher {...languageSettings} />
        </section>
        <CanvasSettings {...canvasSettings} open={isCanvasOpen} onToggle={() => setIsCanvasOpen(open => !open)} />
      </div>
      <footer className="flex justify-end border-t border-border px-5 py-3">
        <button type="button" onClick={() => dialog.current?.close()}
          className="inline-flex h-8 min-w-16 items-center justify-center rounded-md border border-transparent bg-primary px-3 text-xs font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background">
          {t('common.close')}
        </button>
      </footer>
    </dialog>
  );
}
