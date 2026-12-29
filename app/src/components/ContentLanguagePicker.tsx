import { Check, ChevronDown, Search } from 'lucide-react';
import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { COMMON_PROJECT_LANGUAGE_TAGS, MAX_PROJECT_LANGUAGE_TAG_LENGTH, normalizeProjectLanguageTag } from '../project/languages';

interface ContentLanguagePickerProps {
  value: string;
  existing: readonly string[];
  disabled?: boolean;
  onChange: (language: string) => void;
}

function searchKey(value: string) {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
}

export function ContentLanguagePicker({ value, existing, disabled, onChange }: ContentLanguagePickerProps) {
  const { t, i18n } = useTranslation();
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const [search, setSearch] = useState('');
  const [highlighted, setHighlighted] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const activeOption = useRef<HTMLLIElement>(null);
  const names = useMemo(() => new Intl.DisplayNames([i18n.resolvedLanguage ?? 'en'], { type: 'language' }), [i18n.resolvedLanguage]);
  const options = useMemo(() => {
    const used = new Set(existing.map(tag => normalizeProjectLanguageTag(tag) ?? tag));
    const english = new Intl.DisplayNames(['en'], { type: 'language' });
    const query = searchKey(search);
    const custom = normalizeProjectLanguageTag(search);
    const matches = COMMON_PROJECT_LANGUAGE_TAGS.filter(tag => !used.has(tag)).map(tag => ({ tag, name: names.of(tag) ?? tag }))
      .filter(({ tag, name }) => tag === custom || [tag, name, english.of(tag) ?? tag].some(text => searchKey(text).includes(query)));
    if (custom && custom.length <= MAX_PROJECT_LANGUAGE_TAG_LENGTH && !used.has(custom) && !COMMON_PROJECT_LANGUAGE_TAGS.includes(custom)) {
      matches.push({ tag: custom, name: t('contentLanguage.useCustomLanguage', { language: custom }) });
    }
    return matches;
  }, [existing, names, search, t]);
  const chosen = Math.min(highlighted, options.length - 1);

  useLayoutEffect(() => { if (expanded) field.current?.focus(); }, [expanded]);
  useLayoutEffect(() => { if (expanded) activeOption.current?.scrollIntoView({ block: 'nearest' }); }, [expanded, chosen]);

  const open = () => {
    setSearch('');
    setHighlighted(0);
    setExpanded(true);
  };
  const close = () => {
    setExpanded(false);
    trigger.current?.focus({ preventScroll: true });
  };
  const select = (tag: string) => {
    onChange(tag);
    close();
  };
  const navigate = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (options[chosen]) select(options[chosen].tag);
    } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && options.length) {
      event.preventDefault();
      setHighlighted((chosen + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length);
    }
  };

  return <div className="grid gap-1.5" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setExpanded(false);
  }}>
    <span id={`${id}-label`} className="text-xs font-medium text-muted-foreground">{t('contentLanguage.targetLanguage')}</span>
    <button type="button" ref={trigger} data-target-language-picker disabled={disabled}
      aria-labelledby={`${id}-label ${id}-value`} aria-expanded={expanded} aria-controls={expanded ? `${id}-options` : undefined}
      className="flex h-9 w-full items-center justify-between gap-2 rounded-md border border-border bg-background px-3 text-start text-sm outline-none hover:bg-muted/40 focus-visible:ring-1 focus-visible:ring-primary disabled:opacity-50"
      onClick={() => { if (expanded) close(); else open(); }}
      onKeyDown={event => { if (event.key === 'ArrowDown' && !expanded) { event.preventDefault(); open(); } }}>
      <span id={`${id}-value`} className="min-w-0 truncate">{value ? names.of(value) : t('contentLanguage.chooseTargetLanguage')}
        {value && <span className="ms-2 font-mono text-xs text-muted-foreground">{value}</span>}
      </span>
      <ChevronDown size={14} aria-hidden="true" className="shrink-0 text-muted-foreground" />
    </button>
    {expanded && <div className="min-w-0 rounded-md border border-border bg-background p-1.5">
      <div className="flex items-center gap-2 border-b border-border px-2 pb-1.5">
        <Search size={14} aria-hidden="true" className="shrink-0 text-muted-foreground" />
        <input ref={field} type="text" name="targetLanguageSearch" role="combobox" aria-expanded="true" aria-controls={`${id}-options`}
          aria-activedescendant={chosen >= 0 ? `${id}-option-${chosen}` : undefined} aria-autocomplete="list"
          aria-label={t('contentLanguage.searchTargetLanguage')} placeholder={t('contentLanguage.searchTargetLanguage')}
          autoComplete="off" spellCheck={false} value={search} onKeyDown={navigate}
          onChange={event => { setSearch(event.target.value); setHighlighted(0); }}
          className="h-7 w-full min-w-0 bg-transparent text-sm outline-none" />
      </div>
      <ul id={`${id}-options`} role="listbox" aria-labelledby={`${id}-label`} className="max-h-40 overflow-y-auto py-1">
        {options.map(({ tag, name }, index) => <li key={tag} id={`${id}-option-${index}`} role="option"
          aria-selected={tag === value} ref={index === chosen ? activeOption : undefined} data-language-tag={tag}
          className={`flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-muted ${index === chosen ? 'bg-muted' : ''}`}
          onMouseDown={event => event.preventDefault()} onClick={() => select(tag)}>
          <span className="min-w-0 flex-1 truncate">{name}</span>
          <span className="shrink-0 font-mono text-xs text-muted-foreground">{tag}</span>
          {tag === value && <Check size={13} aria-hidden="true" className="shrink-0 text-primary" />}
        </li>)}
      </ul>
      {!options.length && <p className="px-2 py-1 text-sm text-muted-foreground" role="status">{t('contentLanguage.noTargetLanguages')}</p>}
    </div>}
  </div>;
}
