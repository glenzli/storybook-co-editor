import { useTranslation } from 'react-i18next';
import { STUDIO_USAGE_FIELDS, type StudioTokenUsage } from './studioUsage';

export function StudioTurnUsage({ usage }: { usage?: StudioTokenUsage }) {
  const { t, i18n } = useTranslation();
  if (!usage) return null;
  const format = new Intl.NumberFormat(i18n.resolvedLanguage || i18n.language);
  const fields = STUDIO_USAGE_FIELDS.flatMap(field => usage[field] === undefined ? [] : [{
    field, label: t(`studio.tokenUsage.${field}`), count: format.format(usage[field]),
  }]);
  if (!fields.length) return null;
  const primary = fields.filter(field => field.field === 'inputTokens' || field.field === 'outputTokens');
  const overview = usage.totalTokens !== undefined ? format.format(usage.totalTokens)
    : (primary.length ? primary : fields).map(field => `${field.label} ${field.count}`).join(' · ');
  const tooltip = fields.map(field => `${field.label} ${field.count}`).join(' · ');
  return <details className="studio-token-usage" data-studio-token-usage>
    <summary title={tooltip}><span>{t('studio.tokenUsage.title')} · {overview}</span></summary>
    <dl className="studio-token-breakdown">
      {fields.map(field => <div key={field.field} data-studio-token-field={field.field}>
        <dt>{field.label}</dt><dd>{field.count}</dd>
      </div>)}
    </dl>
  </details>;
}
