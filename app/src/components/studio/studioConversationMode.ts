import type { StudioPageContext } from '../../storyboard/contract';
import type { StudioChatSession } from './StudioPageChats';
import type { IllustrationJob } from './useIllustrationQueue';

export type StudioConversationMode = 'book' | 'page';
type PageLabel = Pick<StudioPageContext, 'id' | 'role' | 'number' | 'isBackCover'>;

export interface BusyStudioPage {
  page: PageLabel;
  status: 'queued' | 'working' | 'clarification';
  drawer: 'story' | 'history';
  language?: string;
  clarificationId?: string;
}

export function busyStudioPages(
  pages: readonly PageLabel[],
  chats: ReadonlyMap<string, Pick<StudioChatSession, 'phase' | 'latestClarificationId' | 'turns'>>,
  jobs: readonly (Pick<IllustrationJob, 'status' | 'language'> & { page: Pick<StudioPageContext, 'id'> })[],
): BusyStudioPage[] {
  const artwork = new Map<string, Omit<BusyStudioPage, 'page'>>();
  for (const job of jobs) {
    if (job.status !== 'queued' && job.status !== 'drawing' && job.status !== 'applying') continue;
    if (artwork.get(job.page.id)?.status === 'working') continue;
    artwork.set(job.page.id, { status: job.status === 'queued' ? 'queued' : 'working', drawer: 'story', language: job.language });
  }
  return pages.flatMap<BusyStudioPage>(page => {
    const chat = chats.get(page.id);
    if (chat?.phase) return [{ page, status: 'working', drawer: 'history' }];
    if (chat?.latestClarificationId) return [{ page, status: 'clarification', drawer: 'history',
      clarificationId: chat.latestClarificationId, language: chat.turns[chat.turns.length - 1]?.language }];
    const job = artwork.get(page.id);
    return job ? [{ page, ...job }] : [];
  });
}
