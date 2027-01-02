export type TextReadabilityMode = 'none' | 'outline' | 'halo' | 'wash' | 'panel';
export type TextAlignment = 'left' | 'center' | 'right';
export const PUNCTUATION_SPACING_OPTIONS = ['font', 'apostrophes', 'compact'] as const;
export type PunctuationSpacing = typeof PUNCTUATION_SPACING_OPTIONS[number];

export interface TextEffects {
  outline: number;
  halo: number;
  backdrop: 'none' | 'wash' | 'panel';
  strength: number;
  seed: number;
  roughness: number;
  feather: number;
  color?: string;
  wash_style?: 'soft';
}

export interface TextSettings {
  text_effects?: TextEffects;
  font_size?: number;
  text_color?: string;
  text_align?: TextAlignment;
  font_family?: string;
  font_weight?: number;
  simulate_bold?: boolean;
  line_height?: number;
  compact_apostrophes?: boolean;
  punctuation_spacing?: PunctuationSpacing;
  optical_quote_alignment?: boolean;
  has_shadow?: boolean;
  has_backdrop?: boolean;
  readability_mode?: TextReadabilityMode;
  readability_strength?: number;
  max_width_percent?: number;
  offset_x?: number;
  offset_y?: number;
  paper_alignment?: 'center' | 'left' | 'top-left';
  auto_snap_content?: boolean;
}

export interface PageTextOverride {
  text_effects?: TextEffects;
  offset_x?: number;
  offset_y?: number;
  font_family?: string;
  font_size?: number;
  font_weight?: number;
  simulate_bold?: boolean;
  line_height?: number;
  compact_apostrophes?: boolean;
  punctuation_spacing?: PunctuationSpacing;
  optical_quote_alignment?: boolean;
  text_color?: string;
  text_align?: TextAlignment;
  readability_mode?: TextReadabilityMode;
  readability_strength?: number;
  max_width_percent?: number;
}

export interface SelectiveColor {
  id: string;
  target_hue: number;
  d_hue: number;
  d_sat: number;
  d_lum: number;
  range?: number;
}

export interface ImageAdjustments {
  offset_x?: number;
  offset_y?: number;
  scale?: number;
  bg_color?: string;
  remove_white_bg?: number;
  remove_bg_color?: string;
  brightness?: number;
  exposure?: number;
  highlights?: number;
  shadows?: number;
  contrast?: number;
  saturate?: number;
  temperature?: number;
  tint?: number;
  selective_colors?: SelectiveColor[];
}

/** A rectangle in normalized page coordinates, relative to the entire canvas. */
export interface RegionRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const PAGE_LAYOUT_PRESETS = ['single', 'columns', 'rows', 'grid', 'diagonal-down', 'diagonal-up', 'free'] as const;
export type PageLayoutPreset = typeof PAGE_LAYOUT_PRESETS[number];
export type PageRegionKind = 'image' | 'text';
export type PageImageFit = 'cover' | 'contain';

export interface PageImageRegion {
  id: string;
  name: string;
  rect: RegionRect;
  source?: string;
  scene: string;
  fit: PageImageFit;
  adjustments?: ImageAdjustments;
}

export interface PageTextRegion {
  id: string;
  name: string;
  rect: RegionRect;
  /** Positive script slot; the independent cover byline uses slot zero. */
  slot: number;
  role?: 'author';
  /** Legacy baseline placement is retained until this region's geometry is explicitly edited. */
  legacy_layout?: true;
  /** New explicit regions size to their caption; absent means legacy fixed height. */
  auto_height?: boolean;
  /** Clockwise degrees about the effective frame center, shared by editions. */
  rotation?: number;
}

export type DecorationShape =
  | 'line' | 'motion' | 'rays' | 'sparkle'
  | 'speed_lines' | 'swoosh' | 'vibration' | 'impact' | 'dust'
  | 'sparkle_cluster' | 'heart' | 'surprise' | 'sweat' | 'dizzy' | 'anger'
  | 'breeze' | 'steam' | 'raindrops' | 'ripples' | 'leaves' | 'cloud' | 'snowflake'
  | 'speech_bubble' | 'thought_bubble' | 'shout_bubble' | 'whisper_bubble' | 'music_note';

export interface PageDecoration {
  id: string;
  rect: RegionRect;
  rotation?: number;
  shape?: DecorationShape;
  source?: string;
  original_source?: string;
  color?: string;
  stroke_width?: number;
  stroke_variation?: boolean;
  brush_texture?: boolean;
  opacity?: number;
  hidden?: boolean;
  replaces_page?: boolean;
}

export interface PageComposition {
  image_regions: PageImageRegion[];
  text_regions: PageTextRegion[];
  decorations?: PageDecoration[];
  background_color?: string;
  preset?: PageLayoutPreset;
  /** Prevent a deleted region identity from being reassigned to future artwork. */
  retired_region_ids?: string[];
}

export interface CaptionStyle {
  font_family?: string;
  font_size?: number;
  bold?: boolean;
  text_color?: string;
  /** Positive values raise the baseline, in em of the selected font. */
  baseline_shift?: number;
}

export interface CaptionStyleSpan extends CaptionStyle {
  start: number;
  end: number;
}

export interface CaptionFormatting {
  /** The edition's caption at the time these UTF-16 offsets were assigned. */
  source: string;
  spans: CaptionStyleSpan[];
}

/** Edition-specific typography and optional geometry, keyed by page ID / region ID. */
export interface RegionTextOverride {
  style?: PageTextOverride;
  rect?: RegionRect;
  formatting?: CaptionFormatting;
}

export interface PageRegionEdit {
  id: string;
  kind: PageRegionKind;
  action: 'create' | 'update' | 'remove';
  name?: string;
  rect?: Partial<RegionRect>;
  language_rect?: Partial<RegionRect>;
  clear_language_rect?: boolean;
  auto_height?: boolean;
  rotation?: number;
  scene?: string;
  fit?: PageImageFit;
  /** Clear existing image artwork while retaining the region and its other fields. */
  clear_artwork?: true;
  adjustments?: Partial<ImageAdjustments>;
  text?: string;
  style?: PageTextOverride;
  role?: 'author';
  slot?: number;
}

export interface PrintSettings {
  paper_size: 'A5' | 'A4' | 'A3';
  paper_orientation: 'portrait' | 'landscape';
  book_size: 'A5' | 'A4';
  layout_mode: '1-up' | '2-up';
  binding_method: 'perfect' | 'saddle' | 'butterfly';
  has_back_cover: boolean;
  spine_mm: number;
  binding_margin_mm: number;
  hardware_margin_mm: number;
  crop_marks: boolean;
  side_trim?: 'outer' | 'spine';
  offset_x: number;
  offset_y: number;
  paper_alignment: 'center' | 'left' | 'top-left';
  auto_snap_content: boolean;
  double_sided: boolean;
}

export interface PublicationContributor {
  role: 'author' | 'illustrator' | 'editor' | 'translator' | 'other';
  name: string;
}

export interface PublicationIdentifier {
  scheme: 'ISBN' | 'DOI' | 'URL' | 'CUSTOM';
  value: string;
}

export interface PublicationMetadata {
  version?: number;
  title?: string;
  contributors?: PublicationContributor[];
  language?: string;
  description?: string;
  keywords?: string[];
  publisher?: string;
  publication_date?: string;
  copyright_holder?: string;
  copyright_year?: string;
  copyright_notice?: string;
  license_name?: string;
  license_url?: string;
  identifiers?: PublicationIdentifier[];
  copyright_page_mode?: 'none' | 'electronic' | 'all';
}

export interface ElectronicPdfSettings {
  version?: number;
  preset?: 'screen' | 'personal' | 'open' | 'custom';
  encryption_enabled?: boolean;
  printing?: 'none' | 'low_resolution' | 'high_quality';
  allow_copying?: boolean;
  allow_modification?: boolean;
  allow_annotations?: boolean;
}

export interface PageSettings {
  print_only?: boolean;
  hide_text?: boolean;
}

export interface ProjectLanguage {
  script: string;
  cover_text_settings?: TextSettings;
  title_text_settings?: TextSettings;
  inner_text_settings?: TextSettings;
  author_text_settings?: TextSettings;
  page_text_overrides?: Record<string, PageTextOverride>;
  region_text_overrides?: Record<string, RegionTextOverride>;
  publication_metadata?: PublicationMetadata;
}

export interface StoryCharacter {
  id: string;
  name: string;
  description: string;
  reference?: string;
}

export interface IllustrationContinuity {
  image: string;
  requirements: string[];
  locked_requirements?: string[];
}

export interface IllustrationBaseline {
  reference: string;
  accepted_changes?: string[];
  accepted_restyle?: boolean;
}

export interface Storyboard {
  page_ids: string[];
  scenes: Record<string, string>;
  source: string;
  style: string;
  references: string[];
  characters?: StoryCharacter[];
  preset_style_sample?: string;
  illustration_continuity?: Record<string, Record<string, IllustrationContinuity>>;
  illustration_baselines?: Record<string, Record<string, IllustrationBaseline>>;
}

export interface ProjectState {
  schema_version?: number | string;
  project_name: string;
  last_modified: string;
  visible_images: string[];
  trashed_images: string[];
  storyboard?: Storyboard;
  page_compositions?: Record<string, PageComposition>;
  source_url_map?: Record<string, string>;
  default_language?: string;
  languages?: Record<string, ProjectLanguage>;
  /** v1-v2 project compatibility fields; v3 stores these under languages. */
  global_script?: string;
  cover_text_settings?: TextSettings;
  title_text_settings?: TextSettings;
  inner_text_settings?: TextSettings;
  author_name?: string;
  image_adjustments?: Record<string, ImageAdjustments>;
  print_settings?: PrintSettings;
  canvas_width: number;
  canvas_height: number;
  canvas_size_fixed?: boolean;
  author_text_settings?: TextSettings;
  page_text_overrides?: Record<string, PageTextOverride>;
  region_text_overrides?: Record<string, RegionTextOverride>;
  page_settings?: Record<string, PageSettings>;
  publication_metadata?: PublicationMetadata;
  electronic_pdf_settings?: ElectronicPdfSettings;
}

export interface ProjectInfo {
  workspace_id: string;
  state: ProjectState;
}
