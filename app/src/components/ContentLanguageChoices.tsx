import { useTranslation } from 'react-i18next';
import { DEFAULT_PROJECT_LANGUAGE } from '../project/languages';

const languageOptions = [
  { value: DEFAULT_PROJECT_LANGUAGE, label: 'common.chinese' },
  { value: 'en-US', label: 'common.english' },
  { value: 'custom', label: 'contentLanguage.otherLanguage' },
] as const;

export type ContentLanguageChoice = (typeof languageOptions)[number]['value'];

interface ContentLanguageChoicesProps {
  name: string;
  choice: ContentLanguageChoice;
  tag: string;
  onChoice: (choice: ContentLanguageChoice) => void;
  onTag: (tag: string) => void;
  errorId?: string;
  disabled?: boolean;
}

export function ContentLanguageChoices({ name, choice, tag, onChoice, onTag, errorId, disabled }: ContentLanguageChoicesProps) {
  const { t } = useTranslation();
  return (
    <fieldset className="min-w-0" disabled={disabled}>
      <legend className="mb-2 text-sm font-semibold">{t('contentLanguage.label')}</legend>
      <div className="grid grid-cols-3 gap-2">
        {languageOptions.map(option => (
          <label key={option.value} className="relative cursor-pointer">
            <input type="radio" name={name} value={option.value} checked={choice === option.value}
              onChange={() => onChoice(option.value)} className="peer sr-only" />
            <span className="block rounded-md border border-border bg-background px-2 py-2 text-center text-sm font-medium transition-colors hover:bg-muted peer-checked:border-primary peer-checked:bg-primary/5 peer-focus-visible:ring-2 peer-focus-visible:ring-primary peer-disabled:opacity-50">
              {t(option.label)}
            </span>
          </label>
        ))}
      </div>
      {choice === 'custom' && (
        <label className="mt-3 grid gap-1.5">
          <span className="text-xs font-medium text-muted-foreground">{t('contentLanguage.languageTag')}</span>
          <input name="languageTag" type="text" placeholder="fr-FR" value={tag} onChange={event => onTag(event.target.value)}
            autoCapitalize="none" autoComplete="off" spellCheck={false}
            aria-invalid={Boolean(errorId)} aria-describedby={errorId}
            className="h-9 w-full min-w-0 rounded-md border border-border bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-primary aria-[invalid=true]:border-destructive" />
        </label>
      )}
    </fieldset>
  );
}
