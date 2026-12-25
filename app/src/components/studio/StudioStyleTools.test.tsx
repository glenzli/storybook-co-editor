import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { enUS } from '../../i18n/locales/en-US';
import { zhCN } from '../../i18n/locales/zh-CN';
import { createWorkspaceAssets } from '../../project/instance';
import { StudioStyleFitDetail, StudioStyleFitProgress, StudioStyleFitStart } from './StudioStyleFit';
import { StudioStyleLibrary, StudioStyleProfileContent } from './StudioStyleLibrary';
import { StudioStylePanel } from './StudioPanels';
import { StudioStyleTools } from './StudioStyleTools';
import type { StyleFitJob, StyleFitRound, StyleProfileSummary } from './styleToolsApi';
import type { useStudioMaterials } from './useStudioMaterials';
import type { useStudioModels } from './studioModels';
import type { StudioStyleToolState } from './useStudioStyleTools';

let language: 'zh-CN' | 'en-US' = 'zh-CN';
vi.mock('../../i18n', () => ({ localizeAppError: String }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string, values: Record<string, unknown> = {}) => {
    const parts = key.split('.');
    let record: unknown = language === 'zh-CN' ? zhCN : enUS;
    for (const piece of parts.slice(0, -1)) record = (record as Record<string, unknown> | undefined)?.[piece];
    const property = parts[parts.length - 1];
    const data = record as Record<string, unknown> | undefined;
    const suffix = values.count === 1 && language === 'en-US' ? '_one' : '_other';
    const text = data?.[property] ?? data?.[property + suffix] ?? values.defaultValue ?? key;
    return typeof text === 'string' ? text.replace(/{{\s*(\w+)\s*}}/g, (_, name: string) => String(values[name] ?? '')) : key;
  },
}) }));

const reference = `style-ref-${'a'.repeat(64)}.png`;
const attachment = `style-ref-${'b'.repeat(64)}.png`;
const assets = createWorkspaceAssets('http://127.0.0.1:18648', 'book');
const evaluation = { score: 87.5, contentPass: true, dimensions: { materials: 4, lines: 3, forms: 3, color: 4, composition: 3 },
  observations: 'Paint feels matte', improvements: 'Soften the outlines' };
const initial: StyleFitRound = {
  id: 'initial', index: 1, kind: 'fit', condition: 'references', status: 'completed',
  startedAt: 1, completedAt: 24000, assetId: 'first-image', prompt: 'First prompt', scene: 'First scene',
  evaluation: { ...evaluation, score: 60 },
};
const revised: StyleFitRound = { ...initial, id: 'revision-1', index: 2, assetId: 'best-image', prompt: 'Better prompt', evaluation };
const validation: StyleFitRound = { ...revised, id: 'validation', index: 3, kind: 'validation', condition: 'textOnly', assetId: 'validation-image' };
const job: StyleFitJob = {
  id: 'job-pastel', name: 'Pastel', status: 'completed', phase: 'idle', createdAt: 1, updatedAt: 60000,
  config: { generatorModel: 'model-real', generatorEffort: 'max', criticModel: 'model-real', criticEffort: 'max', maxRounds: 4, validationImages: 2, threshold: 80 },
  references: [{ id: 'ref-one', filename: reference, role: 'generationReference', sha256: 'x' },
    { id: 'ref-heldout', filename: attachment, role: 'heldOutEvaluationReference', sha256: 'y' }],
  rounds: [initial, revised, validation], bestRoundId: revised.id, validationPassed: true,
};
const profile: StyleProfileSummary = {
  id: 'profile-pastel', name: '粉彩', revision: 1, status: 'pilot-passed-with-references',
  previewAvailable: true, promptSha256: 'a', createdAt: '2026-12-24T00:00:00Z', updatedAt: '2026-12-24T00:00:00Z',
};
const experimental = { ...profile, id: 'profile-experimental', name: '粉彩试验', status: 'experimental' };

function fixture(active = false): StudioStyleToolState {
  const latestJob: StyleFitJob = active ? { ...job, phase: 'generating', status: 'running' } : job;
  return {
    profiles: [experimental, profile], currentProfile: profile, profilesLoading: false, profilesError: '',
    refreshProfiles: vi.fn(), loadProfile: vi.fn(), saveCurrent: vi.fn(), apply: vi.fn(), remove: vi.fn(),
    jobs: [latestJob], latestJob, jobsLoading: false, jobsError: '', stoppingJobs: [],
    active, refreshJobs: vi.fn(), start: vi.fn(), cancel: vi.fn(), resume: vi.fn(), saveRound: vi.fn(),
  };
}

const models: ReturnType<typeof useStudioModels> = {
  selection: { provider: 'agy', model: 'agy-current' }, codexSelection: { model: 'model-real', effort: 'max' },
  catalog: [
    { key: 'codex:model-real', provider: 'codex', model: 'model-real', displayName: 'Model Real', description: '', isDefault: true, supportedReasoningEfforts: ['high', 'max'] },
    { key: 'agy:agy-current', provider: 'agy', model: 'agy-current', displayName: 'AGY', description: '', isDefault: false },
  ],
  codex: { rows: [], loading: false, error: null, runtimeRevision: 0 }, agy: { rows: [], loading: false, error: null, runtimeRevision: 0 },
  agyEnabled: true, codexAvailable: true, canUse: () => true, setModel: vi.fn(), setEffort: vi.fn(), retry: vi.fn(),
};

const materials = {
  loading: false, attachments: [attachment], error: '', referenceNames: { [reference]: 'Reference image' },
  chooseReferences: vi.fn(), pasteReference: vi.fn(), removeReference: vi.fn(), chooseFitReferences: vi.fn(),
} as unknown as ReturnType<typeof useStudioMaterials>;

describe('style library and fit right-pane controls', () => {
  it('keeps a compact current-style selector and fit entry beside the existing editable style and reference menu', () => {
    language = 'zh-CN';
    const markup = renderToStaticMarkup(<StudioStylePanel assets={assets} style="Existing direction" references={[reference]} materials={materials}
      ready requestDesign={vi.fn()} candidates={[]} adopt={vi.fn()} discard={vi.fn()} save={vi.fn()}
      tools={<StudioStyleTools tools={fixture()} assets={assets} style="Existing direction" references={[reference]} materials={materials}
        models={models} drawingReady visible hasStyleDraft={() => false} />} />);
    expect(markup).toContain('data-style-current-profile="profile-pastel"');
    expect(markup).toContain('拟合画风');
    expect(markup).toContain('data-studio-style-add-menu');
    expect(markup).toContain('data-studio-style-gallery');
    expect(markup).toContain('Existing direction');
    expect(markup.match(/<textarea\b/g)).toHaveLength(1);
    expect(markup).not.toContain('data-style-library=""');
  });

  it('shows distinguishable imported fit versions, search and portable library actions', () => {
    language = 'zh-CN';
    const markup = renderToStaticMarkup(<StudioStyleLibrary tools={fixture()} canSaveCurrent unsavedStyle={false} close={vi.fn()} />);
    expect(markup).toContain('data-style-profile-search');
    expect(markup).toContain('试验版本');
    expect(markup).toContain('历史初步测试通过（使用参考图）');
    expect(markup).toContain('data-style-profile-item="profile-pastel"');
    expect(markup).toContain('data-style-profile-import');
    expect(markup).toContain('data-style-profile-save-current');
    expect(markup).toContain('data-style-profile-export');
    expect(markup).toContain('采用到绘本');
    expect(markup).toContain('.scstyle');
    expect(markup).toContain('.md');
    expect(markup).not.toContain('张生成参考图');
    const noPrompt = renderToStaticMarkup(<StudioStyleLibrary tools={fixture()} canSaveCurrent={false} unsavedStyle={false} close={vi.fn()} />);
    expect(noPrompt).toMatch(/<button[^>]*disabled=""[^>]*data-style-profile-save-current/);
  });

  it('displays only the generated preview, prompt and safe historical evidence even if a legacy profile includes original assets', () => {
    language = 'en-US';
    const legacy = { ...profile, prompt: 'A reusable dry pastel prompt.', generator: null,
      references: [{ id: 'private-reference', filename: 'original-scan.png', role: 'generation-reference' }],
      validation: { condition: 'references', score: 87.5, holdoutScore: 86, referenceAssisted: 'passed',
        textOnly: 'failed', textOnlyScore: 62.5, referenceRecipe: ['private-reference'], reportData: { asset: 'heldout.jpg' } } };
    const markup = renderToStaticMarkup(<StudioStyleProfileContent detail={legacy} zoom={vi.fn()} />);
    expect(markup.match(/data-style-asset=/g)).toHaveLength(1);
    expect(markup).toContain('data-style-asset="preview"');
    expect(markup).toContain('Generated sample');
    expect(markup).toContain('A reusable dry pastel prompt.');
    expect(markup).toContain('Historical validation');
    expect(markup).toContain('Tests with references');
    expect(markup).toContain('86/100');
    expect(markup).toContain('62.5/100');
    for (const field of ['private-reference', 'original-scan.png', 'heldout.jpg', 'referenceRecipe', 'studio-style-detail-references']) {
      expect(markup).not.toContain(field);
    }
  });

  it('uses selected Codex fallback and actual reference/attachment assets when starting from the AGY composer', () => {
    language = 'en-US';
    const markup = renderToStaticMarkup(<StudioStyleFitStart tools={{ ...fixture(), jobs: [], active: false }} assets={assets} references={[reference]}
      materials={materials} models={models} drawingReady unsavedStyle={false} close={vi.fn()} started={vi.fn()} />);
    expect(markup).toContain('Image model');
    expect(markup).toContain('Evaluation model');
    expect(markup.match(/value="model-real" selected=""/g)).toHaveLength(2);
    expect(markup.match(/value="max" selected=""/g)).toHaveLength(2);
    expect(markup).not.toContain('agy-current');
    expect(markup).toContain(`data-style-fit-reference="${reference}"`);
    expect(markup).toContain(`data-style-fit-reference="${attachment}"`);
    expect(markup).toContain('Up to 6 test images');
    expect(markup).toContain('Start fitting');
  });

  it('renders persisted running progress, a stop control, best score and target in the compact card', () => {
    language = 'en-US';
    const running = fixture(true).latestJob!;
    const markup = renderToStaticMarkup(<StudioStyleFitProgress job={running} workspaceId="book" compare={vi.fn()} stop={vi.fn()} />);
    expect(markup).toContain('Generating sample');
    expect(markup).toContain('Best 87.5/100');
    expect(markup).toContain('Target ≥80');
    expect(markup).toContain('Round 2/4');
    expect(markup).toContain('data-style-fit-stop');
    expect(markup).toContain('data-style-fit-compare');
    expect(renderToStaticMarkup(<StudioStyleFitProgress job={running} workspaceId="book" stopping compare={vi.fn()} stop={vi.fn()} />))
      .toContain('Stopping');
  });

  it('offers all completed iterations, independent validation and separate save and apply commands', () => {
    language = 'en-US';
    const markup = renderToStaticMarkup(<StudioStyleFitDetail tools={fixture()} workspaceId="book" initialJobId={job.id} close={vi.fn()} />);
    expect(markup).toContain('data-style-fit-round-select');
    expect(markup).toContain('value="initial"');
    expect(markup).toContain('value="revision-1" selected=""');
    expect(markup).toContain('value="validation"');
    expect(markup).toContain('data-style-asset="ref-heldout"');
    expect(markup).toContain('data-style-asset="best-image"');
    expect(markup).toContain('data-style-asset="first-image"');
    expect(markup).toContain('data-style-asset="validation-image"');
    expect(markup).toContain('Independent scene validation');
    expect(markup).toContain('data-style-fit-save-profile');
    expect(markup).toContain('Save to library');
    expect(markup).toContain('Save &amp; apply');
    expect(markup).toContain('Pastel · Revision 1');
    expect(markup).toContain('Save the prompt and generated sample to the style library.');
    expect(markup).toContain('data-style-fit-continue');
  });
});
