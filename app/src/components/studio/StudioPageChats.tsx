import { memo, useLayoutEffect, useMemo } from 'react';
import type { StudioModelSelection } from './studioModels';
import { useStudioChat } from './useStudioChat';

type ChatArguments = Parameters<typeof useStudioChat>;
export type StudioChatSession = ReturnType<typeof useStudioChat>;

interface PageChatProps {
  pageId: string;
  workspaceId: string;
  illustrationRevision: string;
  getProps: ChatArguments[0];
  model: string;
  provider: StudioModelSelection['provider'];
  effort: string | undefined;
  enabled: boolean;
  enqueue: ChatArguments[3];
  queueTools: ChatArguments[4];
  onSession: (pageId: string, session: StudioChatSession) => void;
}

/** An independent page keeps processing and saving even while another page is visible. */
export const StudioPageChat = memo(function StudioPageChat({ pageId, workspaceId, illustrationRevision, getProps,
  model, provider, effort, enabled, enqueue, queueTools, onSession }: PageChatProps) {
  const selection = useMemo(() => ({ model, provider, effort }), [model, provider, effort]);
  const session = useStudioChat(getProps, selection, enabled, enqueue, queueTools, { workspaceId, illustrationRevision, pageId });
  useLayoutEffect(() => { onSession(pageId, session); }, [onSession, pageId, session]);
  return null;
});
