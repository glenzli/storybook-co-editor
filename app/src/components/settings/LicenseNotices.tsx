import { BookOpen, ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { version } from '../../../package.json';
import {
  APP_LICENSE_NOTICE,
  DEPENDENCY_LICENSE_NOTICES,
  FONT_LICENSE_NOTICES,
  type FontLicenseNotice,
} from '../../utils/licenseNotices';

const NOTICE_TRANSLATION_KEYS: Record<string, string> = {
  lopdf: 'lopdf',
  'lxgw-wenkai': 'lxgwWenkai',
  yozai: 'yozai',
  xiaolai: 'xiaolai',
  'smiley-sans': 'smileySans',
  'zcool-qingke-huangyou': 'zcoolQingKeHuangYou',
  'zcool-xiaowei': 'zcoolXiaoWei',
  'zcool-kuaile': 'zcoolKuaiLe',
  'noto-serif-sc': 'notoSerifSc',
  'noto-sans-sc': 'notoSansSc',
};

function LicenseNoticeCards({ notices }: { notices: FontLicenseNotice[] }) {
  const { t } = useTranslation();

  return (
    <div className="mt-4 flex flex-col gap-3">
      {notices.map((notice) => {
        const localizedLabel = t(`notices.items.${NOTICE_TRANSLATION_KEYS[notice.id]}`, {
          defaultValue: notice.label,
        });
        const bundledFiles = notice.id === 'lopdf'
          ? t('notices.lopdfBundledFiles')
          : notice.bundledFiles;
        const showUpstreamName = !localizedLabel.toLocaleLowerCase().includes(
          notice.name.toLocaleLowerCase(),
        );

        return (
          <article key={notice.id} className="rounded-md border border-border bg-card p-3">
            <div className="flex flex-col gap-1 sm:flex-row sm:items-start sm:justify-between">
              <div>
                <h4 className="text-sm font-medium text-foreground">
                  {localizedLabel}
                  {showUpstreamName && (
                    <span className="ml-2 text-xs text-muted-foreground">{notice.name}</span>
                  )}
                </h4>
                <p className="text-xs text-muted-foreground">{notice.license}</p>
              </div>
              <a
                href={notice.sourceUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
              >
                {t('notices.upstream')}
                <ExternalLink size={12} />
              </a>
            </div>

            <div className="mt-2 grid gap-1 text-xs text-muted-foreground">
              <div>
                {t('notices.assets')} <code className="break-all rounded bg-muted px-1 py-0.5">{bundledFiles}</code>
              </div>
              <div>
                {t('notices.license')} <code className="break-all rounded bg-muted px-1 py-0.5">{notice.licenseFile}</code>
              </div>
            </div>

            <details className="mt-2">
              <summary className="cursor-pointer text-xs font-medium text-foreground hover:text-primary">
                {t('notices.viewLicense')}
              </summary>
              <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-[11px] leading-relaxed text-muted-foreground">
                {notice.licenseText}
              </pre>
            </details>
          </article>
        );
      })}
    </div>
  );
}

export function LicenseNotices() {
  const { t } = useTranslation();
  return <div className="space-y-5">
    <section>
      <div className="flex items-center gap-3 rounded-lg border border-border bg-muted/30 p-4">
        <BookOpen size={23} className="shrink-0 text-primary" aria-hidden="true" />
        <div className="min-w-0">
          <h4 className="text-sm font-semibold">{APP_LICENSE_NOTICE.name}</h4>
          <p className="text-xs text-muted-foreground">v{version}</p>
        </div>
      </div>
      <p className="mt-2 text-xs text-muted-foreground">
        {t('notices.appLicense', { license: APP_LICENSE_NOTICE.license, file: APP_LICENSE_NOTICE.licenseFile })}
      </p>
      <p className="mt-1 text-xs text-muted-foreground">{t('notices.appNote')}</p>
    </section>

    <section className="border-t border-border pt-4">
      <h4 className="text-sm font-medium">{t('notices.dependencies')}</h4>
      <p className="mt-1 text-xs text-muted-foreground">{t('notices.dependenciesDescription')}</p>
      <LicenseNoticeCards notices={DEPENDENCY_LICENSE_NOTICES} />
    </section>

    <section className="border-t border-border pt-4">
      <h4 className="text-sm font-medium">{t('notices.bundledFonts')}</h4>
      <p className="mt-1 text-xs text-muted-foreground">{t('notices.bundledFontsDescription')}</p>
      <LicenseNoticeCards notices={FONT_LICENSE_NOTICES} />
    </section>
  </div>;
}
