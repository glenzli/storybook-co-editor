import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { StoryPage } from '../../utils/storyPageRenderer';
import { renderStoryPageToCanvas } from '../../utils/storyPageRenderer';

export function VersionPagePreview({ page, label }: { page?: StoryPage; label: string }) {
  const { t } = useTranslation();
  const [result, setResult] = useState<{ page: StoryPage; url?: string }>();
  useEffect(() => {
    if (!page) return;
    const controller = new AbortController();
    const render = async () => {
      await document.fonts?.ready;
      const canvas = await renderStoryPageToCanvas(page, 900, controller.signal);
      if (!controller.signal.aborted) setResult({ page, url: canvas.toDataURL('image/png') });
    };
    void render().catch(() => {
      if (!controller.signal.aborted) setResult({ page });
    });
    return () => controller.abort();
  }, [page]);

  const resultForPage = result?.page === page ? result : undefined;
  return <figure className="flex min-w-0 flex-col gap-2">
    <figcaption className="text-xs font-medium text-muted-foreground">{label}</figcaption>
    <div className="grid min-h-32 flex-1 place-items-center overflow-hidden rounded-md border border-border bg-muted/40">
      {page && resultForPage?.url
        ? <img src={resultForPage.url} alt={label} className="max-h-[46vh] max-w-full object-contain" />
        : <span className="p-3 text-center text-xs text-muted-foreground">
          {t(!page ? 'versions.noPage' : resultForPage ? 'versions.previewFailed' : 'versions.loadingPreview')}
        </span>}
    </div>
  </figure>;
}
