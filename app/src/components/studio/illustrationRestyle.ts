import { invoke } from '@tauri-apps/api/core';
import { isProjectRecord } from '../../project/history';
import { isStudioGeneratedImageFilename, isStudioSceneText, type IllustrationRestyle } from '../../storyboard/contract';
import {
  INVALID_ILLUSTRATION_CHECK_REPLY, readBaselinePassedIds, readIllustrationChecklist, readIllustrationReview, readSupersededIllustrationLocks,
  type IllustrationCheck, type IllustrationVariant, type ReviewRequest,
} from './illustrationRefinement';

export interface IllustrationRestylePlan {
  generationScene: string;
  styleDirection: string;
  assetDigest: string;
}

export type RestyleSceneDraft = { base: string; text: string };

export function retireMatchingIllustrationDraft(current: RestyleSceneDraft | null, captured: RestyleSceneDraft, savedScene?: string) {
  return savedScene !== undefined && current?.base === captured.base && current.text === captured.text ? null : current;
}

type RestyleReviewRequest = Omit<ReviewRequest, 'style' | 'draftImage' | 'originalImage'> & {
  originalImage: string;
  restyle: IllustrationRestyle;
};

type RestyleDrawingRequest = Omit<RestyleReviewRequest, 'scene' | 'instructions' | 'explicitUserInstructions' | 'explicitUserClarification'> & {
  width: number;
  height: number;
  textRegions?: { layer: string; x: number; y: number; width: number; height: number }[];
};

export async function planIllustrationRestyle(request: RestyleReviewRequest) {
  const result = await invoke<unknown>('storyboard_check_illustration', { request: { ...request, mode: 'plan' } });
  const plan = isProjectRecord(result) ? result.restylePlan : undefined;
  if (!isProjectRecord(plan) || !isStudioSceneText(plan.generationScene) || !plan.generationScene.trim()
    || !isStudioSceneText(plan.styleDirection) || !plan.styleDirection.trim()
    || typeof plan.assetDigest !== 'string' || !/^[0-9a-f]{64}$/.test(plan.assetDigest)) throw new Error(INVALID_ILLUSTRATION_CHECK_REPLY);
  const restylePlan: IllustrationRestylePlan = { generationScene: plan.generationScene, styleDirection: plan.styleDirection,
    assetDigest: plan.assetDigest };
  const checklist = readIllustrationChecklist(result, 'restyle');
  const baseline = isProjectRecord(result) ? result.baselinePassedIds : undefined;
  const supersededLocks = readSupersededIllustrationLocks(result, checklist, request);
  return { checklist, restylePlan, ...(baseline != null && { baselinePassedIds: readBaselinePassedIds(baseline, checklist) }),
    ...(supersededLocks.length && { supersededLocks }) };
}

export async function drawIllustrationRestyle(request: RestyleDrawingRequest, restylePlan: IllustrationRestylePlan,
  repairPrompt?: string): Promise<IllustrationVariant> {
  const result = await invoke<{ filename: unknown }>('storyboard_draw_restyle', { request: { ...request, restylePlan,
    ...(repairPrompt && { repairPrompt }),
  } });
  if (!isStudioGeneratedImageFilename(result?.filename) || result.filename === request.originalImage) throw new Error(INVALID_ILLUSTRATION_CHECK_REPLY);
  return { candidate: result.filename };
}

export async function reviewIllustrationRestyle(request: RestyleReviewRequest, checklist: IllustrationCheck[],
  candidateImage: string, restylePlan: IllustrationRestylePlan, comparisonImage?: string) {
  const result = await invoke<unknown>('storyboard_check_illustration', { request: {
    ...request, mode: 'review', checklist, candidateImage, restylePlan, ...(comparisonImage && { comparisonImage }),
  } });
  return readIllustrationReview(result, checklist, 'restyle');
}
