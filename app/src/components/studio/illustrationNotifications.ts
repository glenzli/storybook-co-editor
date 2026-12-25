import { invoke } from '@tauri-apps/api/core';
import type { TFunction } from 'i18next';
import type { StudioImageRegionContext, StudioPageContext } from '../../storyboard/contract';
import { regionLabel } from '../canvas-tools/compositionGeometry';
import { describeStudioPage } from './studioRequests';

export const ILLUSTRATION_NOTIFICATION_OPEN = 'storybook-illustration-notification-open';

export interface IllustrationNotificationTarget {
  workspaceId: string;
  jobId: string;
  pageId: string;
  regionId?: string;
  language: string;
}

export type IllustrationNotificationOpen = IllustrationNotificationTarget & { request: number };

export type NotifiedIllustrationView = { kind: 'candidate' | 'artwork'; image: string };

export type IllustrationNotificationPreview = IllustrationNotificationOpen & NotifiedIllustrationView;

export function isIllustrationNotificationTarget(value: unknown): value is IllustrationNotificationTarget {
  if (!value || typeof value !== 'object') return false;
  const target = value as Partial<Record<keyof IllustrationNotificationTarget, unknown>>;
  const isId = (id: unknown) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);
  return isId(target.workspaceId) && isId(target.jobId) && isId(target.pageId) && isId(target.language)
    && (target.regionId === undefined || isId(target.regionId));
}

function notificationLabel(value: string, limit: number) {
  const characters = Array.from(value.replace(/[\s\p{Cc}]+/gu, ' ').trim());
  return characters.length > limit ? `${characters.slice(0, limit - 1).join('')}…` : characters.join('');
}

export async function notifyIllustrationReady(t: TFunction, result: {
  workspaceId: string;
  jobId: string;
  language: string;
  bookName: string;
  page: StudioPageContext;
  region?: StudioImageRegionContext;
  status: 'review' | 'applied';
}): Promise<boolean> {
  const page = describeStudioPage(t, result.page);
  const frame = result.region ? notificationLabel(regionLabel(result.region, t), 44) : '';
  const target = frame ? `${page} · ${frame}` : page;
  const book = notificationLabel(result.bookName, 60) || t('studio.book');
  try {
    return await invoke<boolean>('notify_illustration_ready', { notification: {
      workspaceId: result.workspaceId, jobId: result.jobId, pageId: result.page.id, language: result.language,
      ...(result.region && { regionId: result.region.id }),
      title: t(result.status === 'applied' ? 'studio.illustrationNotifications.applied' : 'studio.illustrationNotifications.candidate'),
      body: t('studio.illustrationNotifications.body', { book, target }),
    } });
  } catch {
    // Optional system notification failure cannot change the completed queue outcome.
    return false;
  }
}
