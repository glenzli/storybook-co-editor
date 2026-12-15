import { useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Pencil, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { localizeAppError } from '../i18n';
import { DEFAULT_PROJECT_LANGUAGE, isProjectLanguageTagTaken, MAX_PROJECT_LANGUAGE_TAG_LENGTH, normalizeProjectLanguageTag } from '../project/languages';
import { ContentLanguageChoices, type ContentLanguageChoice } from './ContentLanguageChoices';

interface ChangeContentLanguageDialogProps {
  language: string;
  languages: string[];
  onSave: (language: string) => void;
  onClose: () => void;
}

export function ChangeContentLanguageDialog({ language, languages, onSave, onClose }: ChangeContentLanguageDialogProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const errorId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [choice, setChoice] = useState<ContentLanguageChoice>(
    language === DEFAULT_PROJECT_LANGUAGE || language === 'en-US' ? language : 'custom',
  );
  const [tag, setTag] = useState(choice === 'custom' ? language : '');
  const [error, setError] = useState('');
  const [tagInvalid, setTagInvalid] = useState(false);

  useLayoutEffect(() => {
    if (dialog.current && !dialog.current.open) {
      dialog.current.showModal();
      const field = dialog.current.querySelector<HTMLInputElement>('input[name="languageTag"]')
        ?? dialog.current.querySelector<HTMLInputElement>('input[name="edition-language"]:checked');
      field?.focus();
    }
  }, []);

  const target = choice === 'custom' ? normalizeProjectLanguageTag(tag) : choice;
  const targetIsDuplicate = target && isProjectLanguageTagTaken(languages, target, language);
  const targetIsTooLong = target && target !== language && target.length > MAX_PROJECT_LANGUAGE_TAG_LENGTH;
  const validationError = targetIsDuplicate ? t('contentLanguage.duplicate', { language: target })
    : targetIsTooLong ? t('contentLanguage.tagTooLong', { max: MAX_PROJECT_LANGUAGE_TAG_LENGTH }) : '';
  const message = validationError || error;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (target === language || validationError) return;
    if (!target) {
      setError(t('contentLanguage.invalid'));
      setTagInvalid(true);
      event.currentTarget.querySelector<HTMLInputElement>('input[name="languageTag"]')?.focus();
      return;
    }
    try {
      onSave(target);
      dialog.current?.close();
    } catch (reason) {
      setError(localizeAppError(reason));
      setTagInvalid(false);
    }
  };

  return (
    <dialog ref={dialog} aria-modal="true" aria-labelledby={titleId} onClose={onClose}
      className="m-auto max-h-[90vh] w-11/12 max-w-sm overflow-y-auto rounded-lg border border-border bg-background p-0 text-foreground shadow-2xl backdrop:bg-black/45">
      <header className="flex items-center justify-between gap-3 border-b border-border px-5 py-4">
        <div className="flex items-center gap-2.5">
          <Pencil size={16} aria-hidden="true" />
          <h2 id={titleId} className="text-base font-semibold">{t('contentLanguage.change')}</h2>
        </div>
        <button type="button" onClick={() => dialog.current?.close()} aria-label={t('common.close')} title={t('common.close')}
          className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      <form noValidate onSubmit={submit} onChange={() => { setError(''); setTagInvalid(false); }}>
        <div className="space-y-3 px-5 py-4">
          <p className="text-sm text-muted-foreground">{t('contentLanguage.changeHint')}</p>
          <ContentLanguageChoices name="edition-language" choice={choice} tag={tag} onChoice={setChoice} onTag={setTag}
            errorId={tagInvalid || validationError ? errorId : undefined} />
          {message && <p id={errorId} role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">{message}</p>}
        </div>
        <footer className="flex flex-wrap justify-end gap-2 border-t border-border px-5 py-3">
          <button type="button" onClick={() => dialog.current?.close()}
            className="h-9 rounded-md border border-border px-4 text-sm font-medium hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
            {t('common.cancel')}
          </button>
          <button type="submit" disabled={target === language || Boolean(validationError)}
            className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:opacity-50">
            {t('contentLanguage.saveChange')}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
