use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

#[path = "project_composition.rs"]
mod composition;
pub use composition::*;

pub const PROJECT_SCHEMA_VERSION: &str = "20261215.01";

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
#[serde(untagged)]
pub enum ProjectSchemaVersion {
    Legacy(u32),
    Dated(String),
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct TextEffects {
    pub outline: f64,
    pub halo: f64,
    pub backdrop: String,
    pub strength: f64,
    pub seed: u32,
    pub roughness: f64,
    pub feather: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wash_style: Option<WashStyle>,
}

#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum WashStyle {
    Soft,
}

#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TextAlignment {
    Left,
    Center,
    Right,
}

#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PunctuationSpacing {
    Font,
    Apostrophes,
    Compact,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(default)]
pub struct TextSettings {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_effects: Option<TextEffects>,
    pub font_family: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_weight: Option<u16>,
    pub font_size: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub simulate_bold: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line_height: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compact_apostrophes: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub punctuation_spacing: Option<PunctuationSpacing>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub optical_quote_alignment: Option<bool>,
    pub text_color: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_align: Option<TextAlignment>,
    pub has_shadow: bool,
    pub has_backdrop: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub readability_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub readability_strength: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_width_percent: Option<f64>,
    pub offset_x: f64,
    pub offset_y: f64,
    pub paper_alignment: String,
    pub auto_snap_content: bool,
}

impl Default for TextSettings {
    fn default() -> Self {
        Self {
            text_effects: None,
            font_family: "serif".to_string(),
            font_weight: None,
            font_size: 20.0,
            simulate_bold: None,
            line_height: None,
            compact_apostrophes: None,
            punctuation_spacing: None,
            optical_quote_alignment: None,
            text_color: "#ffffff".to_string(),
            text_align: None,
            has_shadow: true,
            has_backdrop: false,
            readability_mode: None,
            readability_strength: None,
            max_width_percent: None,
            offset_x: 0.0,
            offset_y: 0.0,
            paper_alignment: "left".to_string(),
            auto_snap_content: true,
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct PageTextOverride {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_effects: Option<TextEffects>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offset_x: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offset_y: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_family: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_size: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_weight: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub simulate_bold: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line_height: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compact_apostrophes: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub punctuation_spacing: Option<PunctuationSpacing>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub optical_quote_alignment: Option<bool>,
    #[serde(default)]
    pub text_color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_align: Option<TextAlignment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub readability_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub readability_strength: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_width_percent: Option<f64>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default)]
pub struct PageSettings {
    #[serde(default, skip_serializing_if = "is_false")]
    pub print_only: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub hide_text: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone, Copy, Default, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SideTrim {
    #[default]
    Outer,
    Spine,
}

impl SideTrim {
    fn is_outer(&self) -> bool {
        *self == Self::Outer
    }
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(default)]
pub struct PrintSettings {
    pub paper_size: String,
    pub paper_orientation: String,
    pub book_size: String,
    pub layout_mode: String,
    pub binding_method: String,
    pub has_back_cover: bool,
    pub spine_mm: f64,
    pub binding_margin_mm: f64,
    pub hardware_margin_mm: f64,
    pub crop_marks: bool,
    #[serde(skip_serializing_if = "SideTrim::is_outer")]
    pub side_trim: SideTrim,
    pub double_sided: bool,
    pub offset_x: f64,
    pub offset_y: f64,
    pub paper_alignment: String,
    pub auto_snap_content: bool,
}

impl Default for PrintSettings {
    fn default() -> Self {
        Self {
            paper_size: "A4".to_string(),
            paper_orientation: "portrait".to_string(),
            book_size: "A5".to_string(),
            layout_mode: "2-up".to_string(),
            binding_method: "perfect".to_string(),
            has_back_cover: false,
            spine_mm: 5.0,
            binding_margin_mm: 10.0,
            hardware_margin_mm: 0.0,
            crop_marks: true,
            side_trim: SideTrim::default(),
            double_sided: true,
            offset_x: 0.0,
            offset_y: 0.0,
            paper_alignment: "left".to_string(),
            auto_snap_content: true,
        }
    }
}

fn default_canvas_size() -> u32 {
    1024
}

fn default_scale() -> f64 {
    1.0
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SelectiveColor {
    pub id: String,
    pub target_hue: f64,
    pub d_hue: f64,
    pub d_sat: f64,
    pub d_lum: f64,
    #[serde(default)]
    pub range: Option<f64>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ImageAdjustments {
    #[serde(default)]
    pub offset_x: f64,
    #[serde(default)]
    pub offset_y: f64,
    #[serde(default = "default_scale")]
    pub scale: f64,
    #[serde(default)]
    pub bg_color: Option<String>,
    #[serde(default)]
    pub brightness: f64,
    #[serde(default)]
    pub exposure: f64,
    #[serde(default)]
    pub highlights: f64,
    #[serde(default)]
    pub shadows: f64,
    #[serde(default)]
    pub contrast: f64,
    #[serde(default)]
    pub saturate: f64,
    #[serde(default)]
    pub temperature: f64,
    #[serde(default)]
    pub tint: f64,
    #[serde(default)]
    pub selective_colors: Option<Vec<SelectiveColor>>,
    #[serde(default)]
    pub remove_white_bg: f64,
    #[serde(default)]
    pub remove_bg_color: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct PublicationContributor {
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub name: String,
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct PublicationIdentifier {
    #[serde(default)]
    pub scheme: String,
    #[serde(default)]
    pub value: String,
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct PublicationMetadata {
    #[serde(default)]
    pub version: Option<u32>,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub contributors: Vec<PublicationContributor>,
    #[serde(default)]
    pub language: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub keywords: Vec<String>,
    #[serde(default)]
    pub publisher: String,
    #[serde(default)]
    pub publication_date: String,
    #[serde(default)]
    pub copyright_holder: String,
    #[serde(default)]
    pub copyright_year: String,
    #[serde(default)]
    pub copyright_notice: String,
    #[serde(default)]
    pub license_name: String,
    #[serde(default)]
    pub license_url: String,
    #[serde(default)]
    pub identifiers: Vec<PublicationIdentifier>,
    #[serde(default)]
    pub copyright_page_mode: String,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default)]
pub struct ProjectLanguage {
    pub script: String,
    pub cover_text_settings: TextSettings,
    pub title_text_settings: TextSettings,
    pub inner_text_settings: TextSettings,
    pub author_text_settings: TextSettings,
    pub page_text_overrides: HashMap<String, PageTextOverride>,
    #[serde(skip_serializing_if = "HashMap::is_empty")]
    pub region_text_overrides: HashMap<String, RegionTextOverride>,
    pub publication_metadata: Option<PublicationMetadata>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(default)]
pub struct ElectronicPdfSettings {
    pub version: Option<u32>,
    pub preset: String,
    pub encryption_enabled: bool,
    pub printing: String,
    pub allow_copying: bool,
    pub allow_modification: bool,
    pub allow_annotations: bool,
}

impl Default for ElectronicPdfSettings {
    fn default() -> Self {
        Self {
            version: Some(1),
            preset: "screen".to_string(),
            encryption_enabled: true,
            printing: "none".to_string(),
            allow_copying: false,
            allow_modification: false,
            allow_annotations: true,
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct StoryboardCharacter {
    pub id: String,
    pub name: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reference: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone, Default, PartialEq, Eq)]
#[serde(default)]
pub struct Storyboard {
    pub page_ids: Vec<String>,
    pub scenes: HashMap<String, String>,
    pub source: String,
    pub style: String,
    pub references: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset_style_sample: Option<String>,
    #[serde(skip_serializing_if = "HashMap::is_empty")]
    pub illustration_continuity: HashMap<String, HashMap<String, IllustrationContinuity>>,
    #[serde(
        deserialize_with = "deserialize_illustration_baselines",
        skip_serializing_if = "HashMap::is_empty"
    )]
    pub illustration_baselines: HashMap<String, HashMap<String, IllustrationBaseline>>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub characters: Vec<StoryboardCharacter>,
}

pub(crate) const LEGACY_ILLUSTRATION_SLOT: &str = "@page";
pub(crate) const IMPLICIT_IMAGE_REGION_ID: &str = "image-1";
pub(crate) const MAX_ILLUSTRATION_CONTINUITY_REQUIREMENTS: usize = 12;
pub(crate) const MAX_ILLUSTRATION_BASELINE_CHANGES: usize = 12;
const MAX_ILLUSTRATION_CLAUSE_UNITS: usize = 500;

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct IllustrationContinuity {
    pub image: String,
    #[serde(default)]
    pub requirements: Vec<String>,
    #[serde(
        default,
        deserialize_with = "deserialize_illustration_locks",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub locked_requirements: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone, Default, PartialEq, Eq)]
pub struct IllustrationBaseline {
    pub reference: String,
    #[serde(
        default,
        deserialize_with = "deserialize_accepted_changes",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub accepted_changes: Vec<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub accepted_restyle: bool,
}

fn deserialize_illustration_baselines<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<HashMap<String, HashMap<String, IllustrationBaseline>>, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(value
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(id, page)| {
            let targets = page.as_object()?;
            let entries: HashMap<_, _> = targets
                .iter()
                .filter_map(|(target, entry)| {
                    let baseline = IllustrationBaseline::deserialize(entry).ok()?;
                    Some((target.clone(), baseline))
                })
                .collect();
            (!entries.is_empty()).then(|| (id.clone(), entries))
        })
        .collect())
}

fn deserialize_accepted_changes<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<String>, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(serde_json::Value::as_str)
        .map(str::to_owned)
        .collect())
}

fn deserialize_illustration_locks<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<String>, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    let mut seen = HashSet::new();
    Ok(value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|text| {
            !text.is_empty()
                && !text.contains('\0')
                && text.encode_utf16().count() <= MAX_ILLUSTRATION_CLAUSE_UNITS
                && seen.insert(*text)
        })
        .take(MAX_ILLUSTRATION_CONTINUITY_REQUIREMENTS)
        .map(str::to_owned)
        .collect())
}

impl Storyboard {
    pub(crate) fn effective_style_references(&self) -> Vec<String> {
        let mut seen = HashSet::new();
        self.preset_style_sample
            .iter()
            .chain(&self.references)
            .filter(|&filename| seen.insert(filename.as_str()))
            .take(6)
            .cloned()
            .collect()
    }

    pub(crate) fn illustration_continuity_for_image(
        &self,
        page_id: &str,
        region_id: Option<&str>,
        active_image: &str,
    ) -> Option<&IllustrationContinuity> {
        self.illustration_continuity
            .get(page_id)
            .and_then(|page| page.get(region_id.unwrap_or(LEGACY_ILLUSTRATION_SLOT)))
            .filter(|entry| entry.image == active_image)
    }

    pub(crate) fn illustration_baseline(
        &self,
        page_id: &str,
        region_id: Option<&str>,
    ) -> Option<&IllustrationBaseline> {
        let page = self.illustration_baselines.get(page_id)?;
        page.get(region_id.unwrap_or(LEGACY_ILLUSTRATION_SLOT))
            .or_else(|| {
                if region_id == Some(IMPLICIT_IMAGE_REGION_ID) {
                    page.get(LEGACY_ILLUSTRATION_SLOT)
                } else {
                    None
                }
            })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewStorybookOptions {
    pub language: String,
    pub canvas_width: u32,
    pub canvas_height: u32,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct ProjectState {
    #[serde(default)]
    pub schema_version: Option<ProjectSchemaVersion>,
    pub project_name: String,
    pub last_modified: String,
    pub visible_images: Vec<String>,
    pub trashed_images: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storyboard: Option<Storyboard>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub page_compositions: HashMap<String, PageComposition>,
    #[serde(default)]
    pub source_url_map: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_language: Option<String>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub languages: HashMap<String, ProjectLanguage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub global_script: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover_text_settings: Option<TextSettings>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title_text_settings: Option<TextSettings>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inner_text_settings: Option<TextSettings>,
    #[serde(default)]
    pub image_adjustments: HashMap<String, ImageAdjustments>,
    #[serde(default)]
    pub print_settings: PrintSettings,
    #[serde(default = "default_canvas_size")]
    pub canvas_width: u32,
    #[serde(default = "default_canvas_size")]
    pub canvas_height: u32,
    #[serde(default, skip_serializing_if = "is_false")]
    pub canvas_size_fixed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_text_settings: Option<TextSettings>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_text_overrides: Option<HashMap<String, PageTextOverride>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region_text_overrides: Option<HashMap<String, RegionTextOverride>>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub page_settings: HashMap<String, PageSettings>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub publication_metadata: Option<PublicationMetadata>,
    #[serde(default)]
    pub electronic_pdf_settings: Option<ElectronicPdfSettings>,
}

impl Default for ProjectState {
    fn default() -> Self {
        Self::new_with_language("zh-CN".to_string())
    }
}

impl ProjectState {
    pub(crate) fn normalize_illustration_baselines(&mut self) {
        if self
            .storyboard
            .as_ref()
            .is_none_or(|board| board.illustration_baselines.is_empty())
        {
            return;
        }
        let page_ids: HashSet<_> = crate::storyboard_assets::project_page_ids(self)
            .into_iter()
            .collect();
        let compositions = &self.page_compositions;
        let Some(board) = &mut self.storyboard else {
            return;
        };
        board.illustration_baselines.retain(|page_id, targets| {
            if !page_ids.contains(page_id) {
                return false;
            }
            let composition = compositions.get(page_id);
            if composition.is_none() {
                if let Some(baseline) = targets.remove(IMPLICIT_IMAGE_REGION_ID) {
                    targets
                        .entry(LEGACY_ILLUSTRATION_SLOT.into())
                        .or_insert(baseline);
                }
            }
            targets.retain(|id, baseline| {
                let has_owner = match composition {
                    Some(page) => page.image_regions.iter().any(|region| &region.id == id),
                    None => id == LEGACY_ILLUSTRATION_SLOT,
                };
                if !has_owner
                    || !crate::storyboard_assets::is_reference_filename(&baseline.reference)
                {
                    return false;
                }
                let mut seen = HashSet::new();
                baseline.accepted_changes.retain_mut(|clause| {
                    let text = clause.trim_matches(|ch: char| {
                        (ch.is_whitespace() && ch != '\u{0085}') || ch == '\u{feff}'
                    });
                    if text.is_empty()
                        || text.contains('\0')
                        || text.encode_utf16().count() > MAX_ILLUSTRATION_CLAUSE_UNITS
                        || !seen.insert(text.to_owned())
                    {
                        return false;
                    }
                    if text.len() != clause.len() {
                        *clause = text.to_owned();
                    }
                    true
                });
                let excess = baseline
                    .accepted_changes
                    .len()
                    .saturating_sub(MAX_ILLUSTRATION_BASELINE_CHANGES);
                baseline.accepted_changes.drain(..excess);
                true
            });
            !targets.is_empty()
        });
    }

    /// The print layout identifies the last actual visible page as a back
    /// cover when enabled and there is a separate page after the front cover.
    pub(crate) fn is_back_cover(&self, page_index: usize) -> bool {
        self.print_settings.has_back_cover
            && page_index > 0
            && self.visible_images.len().checked_sub(1) == Some(page_index)
    }

    pub(crate) fn is_page_text_hidden(&self, page_index: usize) -> bool {
        self.page_settings
            .get(&page_index.to_string())
            .is_some_and(|settings| settings.hide_text)
    }

    pub(crate) fn set_page_text_hidden(&mut self, page_index: usize, hidden: bool) {
        let key = page_index.to_string();
        if hidden {
            self.page_settings.entry(key).or_default().hide_text = true;
        } else if let Some(settings) = self.page_settings.get_mut(&key) {
            settings.hide_text = false;
            if !settings.print_only {
                self.page_settings.remove(&key);
            }
        }
    }

    pub(crate) fn new_storybook(options: Option<NewStorybookOptions>) -> Result<Self, String> {
        let mut state = if let Some(options) = options {
            if !valid_creation_language(&options.language)
                || !(1..=16_384).contains(&options.canvas_width)
                || !(1..=16_384).contains(&options.canvas_height)
            {
                return Err("PROJECT_CREATION_OPTIONS_INVALID".to_string());
            }
            Self {
                canvas_width: options.canvas_width,
                canvas_height: options.canvas_height,
                canvas_size_fixed: true,
                ..Self::new_with_language(options.language)
            }
        } else {
            Self::default()
        };
        let page_ids: Vec<_> = (0..2)
            .map(|_| format!("draft-{}", Uuid::new_v4()))
            .collect();
        state.visible_images = page_ids
            .iter()
            .map(|id| format!("blank://story-{id}"))
            .collect();
        state.storyboard = Some(Storyboard {
            page_ids,
            ..Default::default()
        });
        state.language_mut(None)?.script = "[Cover]\n\n[Title]\n".to_string();
        Ok(state)
    }

    fn new_with_language(default_language: String) -> Self {
        let mut languages = HashMap::new();
        languages.insert(
            default_language.clone(),
            ProjectLanguage {
                script: String::new(),
                cover_text_settings: TextSettings {
                    font_size: 40.0,
                    ..TextSettings::default()
                },
                title_text_settings: TextSettings {
                    font_size: 32.0,
                    ..TextSettings::default()
                },
                inner_text_settings: TextSettings::default(),
                author_text_settings: TextSettings {
                    font_size: 16.0,
                    ..TextSettings::default()
                },
                page_text_overrides: HashMap::new(),
                region_text_overrides: HashMap::new(),
                publication_metadata: Some(PublicationMetadata {
                    version: Some(1),
                    language: default_language.clone(),
                    ..PublicationMetadata::default()
                }),
            },
        );
        Self {
            schema_version: Some(ProjectSchemaVersion::Dated(
                PROJECT_SCHEMA_VERSION.to_string(),
            )),
            project_name: "Untitled".to_string(),
            last_modified: chrono::Utc::now().to_rfc3339(),
            visible_images: vec![],
            trashed_images: vec![],
            storyboard: None,
            page_compositions: HashMap::new(),
            source_url_map: HashMap::new(),
            default_language: Some(default_language),
            languages,
            global_script: None,
            cover_text_settings: None,
            title_text_settings: None,
            inner_text_settings: None,
            image_adjustments: HashMap::new(),
            print_settings: PrintSettings::default(),
            canvas_width: default_canvas_size(),
            canvas_height: default_canvas_size(),
            canvas_size_fixed: false,
            author_text_settings: None,
            page_text_overrides: None,
            region_text_overrides: None,
            page_settings: HashMap::new(),
            publication_metadata: None,
            electronic_pdf_settings: None,
        }
    }

    pub fn default_language_tag(&self) -> String {
        if let Some(language) = self
            .default_language
            .as_ref()
            .filter(|language| self.languages.contains_key(*language))
        {
            return language.clone();
        }
        let mut languages: Vec<_> = self.languages.keys().cloned().collect();
        languages.sort();
        languages
            .into_iter()
            .next()
            .or_else(|| {
                self.publication_metadata
                    .as_ref()
                    .map(|metadata| metadata.language.clone())
                    .filter(|language| !language.is_empty())
            })
            .unwrap_or_else(|| "zh-CN".to_string())
    }

    pub fn language(&self, requested: Option<&str>) -> Option<&ProjectLanguage> {
        let language = requested
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| self.default_language_tag());
        self.languages.get(&language)
    }

    pub fn language_mut(
        &mut self,
        requested: Option<&str>,
    ) -> Result<&mut ProjectLanguage, String> {
        let language = requested
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| self.default_language_tag());
        self.languages
            .get_mut(&language)
            .ok_or_else(|| format!("LANGUAGE_NOT_FOUND: {language}"))
    }

    pub fn story_script(&self, requested: Option<&str>) -> Result<&str, String> {
        if let Some(language) = self.language(requested) {
            return Ok(&language.script);
        }
        if self.languages.is_empty()
            && requested
                .map(|language| language == self.default_language_tag())
                .unwrap_or(true)
        {
            return Ok(self.global_script.as_deref().unwrap_or(""));
        }
        Err(format!(
            "LANGUAGE_NOT_FOUND: {}",
            requested.unwrap_or_default()
        ))
    }

    pub fn page_text_override(
        &self,
        requested: Option<&str>,
        page_index: usize,
    ) -> Result<PageTextOverride, String> {
        if let Some(language) = self.language(requested) {
            return Ok(language
                .page_text_overrides
                .get(&page_index.to_string())
                .cloned()
                .unwrap_or_default());
        }
        if self.languages.is_empty()
            && requested
                .map(|language| language == self.default_language_tag())
                .unwrap_or(true)
        {
            return Ok(self
                .page_text_overrides
                .as_ref()
                .and_then(|overrides| overrides.get(&page_index.to_string()))
                .cloned()
                .unwrap_or_default());
        }
        Err(format!(
            "LANGUAGE_NOT_FOUND: {}",
            requested.unwrap_or_default()
        ))
    }
}

/// Match the editor's supported title-page tags in the active story script.
pub(crate) fn has_story_title(script: &str) -> bool {
    composition::story_has_title(script)
}

fn valid_creation_language(tag: &str) -> bool {
    // The editor supplies an Intl-canonical tag. Bound and check its subtag shape at IPC.
    let mut subtags = tag.split('-').peekable();
    let primary = subtags.next().unwrap_or_default();
    if tag.len() > 80
        || !matches!(primary.len(), 2 | 3 | 5..=8)
        || !primary.bytes().all(|byte| byte.is_ascii_lowercase())
    {
        return false;
    }

    subtags.next_if(|part| {
        matches!(
            part.as_bytes(),
            [b'A'..=b'Z', b'a'..=b'z', b'a'..=b'z', b'a'..=b'z']
        )
    });
    subtags.next_if(|part| {
        matches!(
            part.as_bytes(),
            [b'A'..=b'Z', b'A'..=b'Z'] | [b'0'..=b'9', b'0'..=b'9', b'0'..=b'9']
        )
    });
    let is_lower_alphanumeric = |part: &str| {
        part.bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
    };
    while subtags
        .next_if(|part| {
            ((5..=8).contains(&part.len())
                || (part.len() == 4 && part.as_bytes()[0].is_ascii_digit()))
                && is_lower_alphanumeric(part)
        })
        .is_some()
    {}
    while let Some(key) = subtags.next() {
        if key.len() != 1 || !is_lower_alphanumeric(key) {
            return false;
        }
        let min_size = if key == "x" { 1 } else { 2 };
        let is_extension_subtag =
            |part: &&str| (min_size..=8).contains(&part.len()) && is_lower_alphanumeric(part);
        if subtags.next_if(is_extension_subtag).is_none() {
            return false;
        }
        while subtags.next_if(is_extension_subtag).is_some() {}
        if key == "x" {
            return subtags.peek().is_none();
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::{
        NewStorybookOptions, ProjectSchemaVersion, ProjectState, SideTrim, PROJECT_SCHEMA_VERSION,
    };
    use serde_json::json;

    fn assert_json_equivalent(actual: &serde_json::Value, expected: &serde_json::Value) {
        match (actual, expected) {
            (serde_json::Value::Number(actual), serde_json::Value::Number(expected)) => {
                assert_eq!(actual.as_f64(), expected.as_f64());
            }
            (serde_json::Value::Array(actual), serde_json::Value::Array(expected)) => {
                assert_eq!(actual.len(), expected.len());
                for (actual, expected) in actual.iter().zip(expected) {
                    assert_json_equivalent(actual, expected);
                }
            }
            (serde_json::Value::Object(actual), serde_json::Value::Object(expected)) => {
                assert_eq!(
                    actual.keys().collect::<Vec<_>>(),
                    expected.keys().collect::<Vec<_>>()
                );
                for (key, expected) in expected {
                    assert_json_equivalent(&actual[key], expected);
                }
            }
            _ => assert_eq!(actual, expected),
        }
    }

    #[test]
    fn project_v2_fixture_round_trips_without_format_drift() {
        let source: serde_json::Value =
            serde_json::from_str(include_str!("../../../fixtures/project-v2.json")).unwrap();
        let state: ProjectState = serde_json::from_value(source.clone()).unwrap();
        assert_eq!(state.print_settings.side_trim, SideTrim::Outer);
        let serialized = serde_json::to_value(state).unwrap();
        assert_json_equivalent(&serialized, &source);
    }

    #[test]
    fn spine_side_trim_round_trips_with_marks_off_and_another_binding() {
        use crate::project_storage::{load_state, save_state};
        use crate::storyboard_jobs::TaskDirectory;
        let mut state = ProjectState::default();
        state.print_settings.binding_method = "saddle".to_owned();
        state.print_settings.crop_marks = false;
        state.print_settings.side_trim = SideTrim::Spine;
        let directory = TaskDirectory::create().unwrap();

        save_state(directory.path(), &state).unwrap();
        let reloaded = load_state(directory.path()).unwrap();

        assert_eq!(reloaded.print_settings.side_trim, SideTrim::Spine);
        assert_eq!(reloaded.print_settings.binding_method, "saddle");
        assert!(!reloaded.print_settings.crop_marks);
        let serialized = serde_json::to_value(reloaded).unwrap();
        assert_eq!(serialized["print_settings"]["side_trim"], "spine");
    }

    #[test]
    fn project_v2_accepts_optional_print_only_page_settings() {
        let mut source: serde_json::Value =
            serde_json::from_str(include_str!("../../../fixtures/project-v2.json")).unwrap();
        source["page_settings"] = serde_json::json!({ "1": { "print_only": true } });

        let state: ProjectState = serde_json::from_value(source).unwrap();

        assert!(state.page_settings["1"].print_only);
        assert_eq!(state.schema_version, Some(ProjectSchemaVersion::Legacy(2)));
        let serialized = serde_json::to_value(state).unwrap();
        assert_eq!(serialized["page_settings"]["1"]["print_only"], true);
    }

    #[test]
    fn page_text_visibility_round_trips_legacy_project_storage_independent_of_print_only() {
        use crate::project_storage::{load_state, save_state};
        use crate::storyboard_jobs::TaskDirectory;
        let mut source: serde_json::Value =
            serde_json::from_str(include_str!("../../../fixtures/project-v2.json")).unwrap();
        source["page_settings"] =
            json!({"0":{"print_only":true,"hide_text":true},"1":{"hide_text":true}});
        let state: ProjectState = serde_json::from_value(source).unwrap();
        assert_eq!(state.schema_version, Some(ProjectSchemaVersion::Legacy(2)));
        assert!(state.is_page_text_hidden(0) && state.is_page_text_hidden(1));
        assert!(!state.is_page_text_hidden(2));
        let directory = TaskDirectory::create().unwrap();
        save_state(directory.path(), &state).unwrap();
        let mut reloaded = load_state(directory.path()).unwrap();
        assert!(reloaded.page_settings["0"].print_only && reloaded.is_page_text_hidden(0));
        assert_eq!(reloaded.global_script, state.global_script);
        reloaded.set_page_text_hidden(0, false);
        reloaded.set_page_text_hidden(1, false);
        assert!(reloaded.page_settings["0"].print_only);
        assert!(!reloaded.page_settings.contains_key("1"));
        let serialized = serde_json::to_value(reloaded).unwrap();
        assert_eq!(
            serialized["page_settings"],
            json!({"0":{"print_only":true}})
        );
    }

    #[test]
    fn back_cover_is_derived_only_from_the_print_setting_and_last_visible_page() {
        let mut state = ProjectState::default();
        state.print_settings.has_back_cover = true;
        assert!(!state.is_back_cover(0));
        state.visible_images.push("cover.png".to_owned());
        assert!(!state.is_back_cover(0));
        state.visible_images.extend([
            "body.png".to_owned(),
            "blank://generated-pagination-last".to_owned(),
        ]);
        state.page_settings.insert(
            "2".to_owned(),
            super::PageSettings {
                print_only: true,
                ..Default::default()
            },
        );
        assert!(!state.is_back_cover(0));
        assert!(!state.is_back_cover(1));
        assert!(state.is_back_cover(2));
        assert!(!state.is_back_cover(3));
        assert!(!state.is_back_cover(usize::MAX));
        let serialized = serde_json::to_value(&state).unwrap();
        assert!(serialized.get("isBackCover").is_none());
        assert!(serialized.get("is_back_cover").is_none());
        assert_eq!(serialized["page_settings"]["2"]["print_only"], true);
        let mut restored: ProjectState = serde_json::from_value(serialized).unwrap();
        assert!(restored.is_back_cover(2));
        restored.visible_images.push("later.png".to_owned());
        assert!(!restored.is_back_cover(2));
        assert!(restored.is_back_cover(3));
        restored.print_settings.has_back_cover = false;
        assert!(!restored.is_back_cover(3));
    }

    #[test]
    fn project_v2_exposes_its_legacy_default_language() {
        let source: serde_json::Value =
            serde_json::from_str(include_str!("../../../fixtures/project-v2.json")).unwrap();
        let state: ProjectState = serde_json::from_value(source).unwrap();

        assert_eq!(state.default_language_tag(), "en");
        assert_eq!(
            state.story_script(Some("en")).unwrap(),
            "[Cover]\nContract Fixture\n\n[Author]\nExample Author\n\n[1]\nFirst page"
        );
    }

    #[test]
    fn new_project_uses_the_current_multilingual_contract() {
        let state = ProjectState::default();

        assert_eq!(
            state.schema_version,
            Some(ProjectSchemaVersion::Dated(
                PROJECT_SCHEMA_VERSION.to_string()
            ))
        );
        assert_eq!(state.default_language.as_deref(), Some("zh-CN"));
        assert_eq!(state.languages.len(), 1);
        assert!(!state.canvas_size_fixed);
        assert!(serde_json::to_value(&state)
            .unwrap()
            .get("canvas_size_fixed")
            .is_none());
        assert_eq!(state.languages["zh-CN"].script, "");
        assert!(state.visible_images.is_empty());
        assert!(state.storyboard.is_none());
        assert_eq!(
            state.languages["zh-CN"]
                .publication_metadata
                .as_ref()
                .map(|metadata| metadata.language.as_str()),
            Some("zh-CN")
        );
    }

    fn assert_initial_front_matter(state: &ProjectState, language: &str) {
        let board = state.storyboard.as_ref().unwrap();
        assert_eq!(board.page_ids.len(), 2);
        assert_ne!(board.page_ids[0], board.page_ids[1]);
        for (id, image) in board.page_ids.iter().zip(&state.visible_images) {
            assert!(crate::storyboard_jobs::valid_id(id, 96));
            assert_eq!(image, &format!("blank://story-{id}"));
        }
        assert_eq!(state.visible_images.len(), 2);
        assert!(board.scenes.is_empty());
        assert_eq!(
            state.story_script(Some(language)).unwrap(),
            "[Cover]\n\n[Title]\n"
        );
        assert!(super::has_story_title(
            state.story_script(Some(language)).unwrap()
        ));
        assert!(state.page_settings.is_empty());
    }

    #[test]
    fn project_creation_options_select_the_only_edition_and_fix_the_canvas_size() {
        let options = serde_json::from_value(json!({
            "language": "sr-Latn-RS", "canvasWidth": 1440, "canvasHeight": 1080
        }))
        .unwrap();
        let state = ProjectState::new_storybook(Some(options)).unwrap();
        assert_eq!(state.default_language_tag(), "sr-Latn-RS");
        assert_eq!(state.languages.len(), 1);
        let language = &state.languages["sr-Latn-RS"];
        assert_eq!(language.cover_text_settings.font_size, 40.0);
        assert_eq!(
            language.publication_metadata.as_ref().unwrap().language,
            "sr-Latn-RS"
        );
        assert_eq!((state.canvas_width, state.canvas_height), (1440, 1080));
        assert!(state.canvas_size_fixed);
        assert_initial_front_matter(&state, "sr-Latn-RS");
        let page_ids = state.storyboard.as_ref().unwrap().page_ids.clone();
        let serialized = serde_json::to_value(state).unwrap();
        assert_eq!(serialized["canvas_size_fixed"], true);
        let restored: ProjectState = serde_json::from_value(serialized).unwrap();
        assert!(restored.canvas_size_fixed);
        assert_initial_front_matter(&restored, "sr-Latn-RS");
        assert_eq!(restored.storyboard.unwrap().page_ids, page_ids);
    }

    #[test]
    fn legacy_creation_without_options_saves_cover_and_title_with_stable_ids() {
        let state = ProjectState::new_storybook(None).unwrap();
        assert_eq!(state.default_language_tag(), "zh-CN");
        assert_eq!((state.canvas_width, state.canvas_height), (1024, 1024));
        assert!(!state.canvas_size_fixed);
        assert_initial_front_matter(&state, "zh-CN");
        let workspace = crate::storyboard_jobs::TaskDirectory::create().unwrap();
        crate::project_storage::save_state(workspace.path(), &state).unwrap();
        let restored = crate::project_storage::load_state(workspace.path()).unwrap();
        assert_initial_front_matter(&restored, "zh-CN");
        assert_eq!(
            crate::storyboard_assets::project_page_ids(&restored),
            state.storyboard.unwrap().page_ids
        );
    }

    #[test]
    fn project_creation_options_reject_malformed_tags_and_out_of_range_sizes() {
        for (language, canvas_width, canvas_height) in [
            ("", 1024, 1024),
            ("en_US", 1024, 1024),
            ("en--US", 1024, 1024),
            ("en-us", 1024, 1024),
            ("en-u", 1024, 1024),
            ("en-US", 0, 1024),
            ("en-US", 1024, 16_385),
        ] {
            let result = ProjectState::new_storybook(Some(NewStorybookOptions {
                language: language.to_string(),
                canvas_width,
                canvas_height,
            }));
            assert!(matches!(result, Err(error) if error == "PROJECT_CREATION_OPTIONS_INVALID"));
        }
    }

    #[test]
    fn storyboard_round_trips_stable_ids_and_reference_names() {
        let mut value = serde_json::to_value(ProjectState::default()).unwrap();
        let storyboard = serde_json::json!({
            "page_ids": ["cover", "first-page"],
            "scenes": {"first-page": "The fox arrives at the river."},
            "source": "A story about a fox",
            "style": "Watercolor",
            "references": [format!("style-ref-{}.png", "1".repeat(64))]
        });
        value["storyboard"] = storyboard.clone();
        value["visible_images"] = serde_json::json!(["cover.png", "blank://story-first-page"]);

        let state: ProjectState = serde_json::from_value(value).unwrap();
        assert!(state.storyboard.as_ref().unwrap().characters.is_empty());
        let serialized = serde_json::to_value(state).unwrap();
        assert_eq!(serialized["schema_version"], "20261215.01");
        assert_eq!(serialized["storyboard"], storyboard);
        assert_eq!(
            serialized["visible_images"],
            serde_json::json!(["cover.png", "blank://story-first-page"])
        );
    }

    #[test]
    fn storyboard_serializes_character_cards_without_an_empty_image_field() {
        let mut value = serde_json::to_value(ProjectState::default()).unwrap();
        let characters = json!([
            { "id": "character-fox", "name": "Fox", "description": "Russet fur" },
            { "id": "character-bird", "name": "Bird", "description": "",
              "reference": format!("style-ref-{}.png", "1".repeat(64)) }
        ]);
        value["storyboard"] = json!({ "characters": characters });
        let state: ProjectState = serde_json::from_value(value).unwrap();
        let serialized = serde_json::to_value(state).unwrap();
        assert_eq!(serialized["schema_version"], PROJECT_SCHEMA_VERSION);
        assert_eq!(serialized["storyboard"]["characters"], characters);
    }

    #[test]
    fn current_project_round_trips_text_readability_and_width() {
        let mut state = ProjectState::default();
        let language = state.languages.get_mut("zh-CN").unwrap();
        language.inner_text_settings.readability_mode = Some("halo".to_string());
        language.inner_text_settings.readability_strength = Some(65.0);
        language.inner_text_settings.max_width_percent = Some(72.0);
        language.inner_text_settings.text_align = Some(super::TextAlignment::Left);
        language.cover_text_settings.text_align = Some(super::TextAlignment::Center);
        language.author_text_settings.text_align = Some(super::TextAlignment::Right);
        language.page_text_overrides.insert(
            "1".to_string(),
            super::PageTextOverride {
                text_effects: None,
                offset_x: Some(24.0),
                offset_y: Some(-18.0),
                text_color: Some("#13283a".to_string()),
                text_align: Some(super::TextAlignment::Right),
                readability_mode: Some("wash".to_string()),
                readability_strength: Some(80.0),
                max_width_percent: Some(48.0),
                ..Default::default()
            },
        );

        let serialized = serde_json::to_value(&state).unwrap();
        let decoded: ProjectState = serde_json::from_value(serialized.clone()).unwrap();

        assert_eq!(
            serialized["languages"]["zh-CN"]["inner_text_settings"]["readability_mode"],
            "halo"
        );
        assert_eq!(
            serialized["languages"]["zh-CN"]["page_text_overrides"]["1"]["max_width_percent"],
            48.0
        );
        let page_override = decoded.page_text_override(Some("zh-CN"), 1).unwrap();
        assert_eq!(page_override.offset_x, Some(24.0));
        assert_eq!(page_override.offset_y, Some(-18.0));
        assert_eq!(page_override.readability_mode.as_deref(), Some("wash"));
        assert_eq!(page_override.readability_strength, Some(80.0));
        assert_eq!(page_override.max_width_percent, Some(48.0));
        assert_eq!(page_override.text_align, Some(super::TextAlignment::Right));
        assert_eq!(
            serialized["languages"]["zh-CN"]["inner_text_settings"]["text_align"],
            "left"
        );
        assert_eq!(
            decoded.languages["zh-CN"].cover_text_settings.text_align,
            Some(super::TextAlignment::Center)
        );
        assert_eq!(
            decoded.languages["zh-CN"].author_text_settings.text_align,
            Some(super::TextAlignment::Right)
        );
        assert!(serialized["languages"]["zh-CN"]["title_text_settings"]
            .get("text_align")
            .is_none());
        assert_eq!(
            decoded.languages["zh-CN"].title_text_settings.text_align,
            None
        );
    }

    #[test]
    fn language_and_page_typography_round_trip_without_materializing_inherited_offsets() {
        let mut state = ProjectState::default();
        let language = state.languages.get_mut("zh-CN").unwrap();
        language.inner_text_settings.line_height = Some(1.8);
        language.inner_text_settings.simulate_bold = Some(true);
        language.inner_text_settings.compact_apostrophes = Some(false);
        language.inner_text_settings.punctuation_spacing = Some(super::PunctuationSpacing::Compact);
        language.inner_text_settings.offset_y = -12.0;
        language.author_text_settings.line_height = Some(1.2);
        language.page_text_overrides.insert(
            "2".into(),
            serde_json::from_value(json!({
                "font_family": "Yozai", "font_size": 24, "font_weight": 300, "line_height": 2.0,
                "compact_apostrophes": true, "punctuation_spacing": "apostrophes", "simulate_bold": false
            }))
            .unwrap(),
        );
        language.region_text_overrides.insert(
            "body/text-1".into(),
            serde_json::from_value(json!({
                "formatting": {"source": "Hello", "spans": [{"start": 0, "end": 2, "text_color": "#b23456"}]}
            }))
            .unwrap(),
        );
        let serialized = serde_json::to_value(&state).unwrap();
        let override_json = &serialized["languages"]["zh-CN"]["page_text_overrides"]["2"];
        assert!(override_json.get("offset_x").is_none());
        assert!(override_json.get("offset_y").is_none());
        assert!(serialized["languages"]["zh-CN"]["title_text_settings"]
            .get("line_height")
            .is_none());
        let decoded: ProjectState = serde_json::from_value(serialized.clone()).unwrap();
        let language = &decoded.languages["zh-CN"];
        assert_eq!(language.inner_text_settings.line_height, Some(1.8));
        assert_eq!(language.inner_text_settings.simulate_bold, Some(true));
        assert_eq!(
            language.inner_text_settings.compact_apostrophes,
            Some(false)
        );
        assert_eq!(language.inner_text_settings.offset_y, -12.0);
        assert_eq!(
            language.inner_text_settings.punctuation_spacing,
            Some(super::PunctuationSpacing::Compact)
        );
        assert_eq!(language.author_text_settings.line_height, Some(1.2));
        let page = &language.page_text_overrides["2"];
        assert_eq!(page.font_family.as_deref(), Some("Yozai"));
        assert_eq!(page.font_size, Some(24.0));
        assert_eq!(page.font_weight, Some(300));
        assert_eq!(page.simulate_bold, Some(false));
        assert_eq!(page.line_height, Some(2.0));
        assert_eq!(page.compact_apostrophes, Some(true));
        assert_eq!(
            page.punctuation_spacing,
            Some(super::PunctuationSpacing::Apostrophes)
        );
        assert_eq!(page.offset_x, None);
        assert_eq!(page.offset_y, None);
        let formatting = language.region_text_overrides["body/text-1"].formatting.as_ref().unwrap();
        assert_eq!(formatting.spans[0].text_color.as_deref(), Some("#b23456"));
        assert_eq!(serde_json::to_value(decoded).unwrap(), serialized);
    }
    #[test]
    fn composite_effects_round_trip_per_language_and_page() {
        let mut state = ProjectState::default();
        let effects = serde_json::json!({"outline": 25, "halo": 45, "backdrop": "wash", "strength": 60,
            "seed": 230, "roughness": 55, "feather": 75, "color": "#ffeedd"});
        state
            .languages
            .get_mut("zh-CN")
            .unwrap()
            .inner_text_settings
            .text_effects = Some(serde_json::from_value(effects.clone()).unwrap());
        let serialized = serde_json::to_value(&state).unwrap();
        let decoded: ProjectState = serde_json::from_value(serialized.clone()).unwrap();
        assert_eq!(
            serialized["languages"]["zh-CN"]["inner_text_settings"]["text_effects"]["seed"],
            230
        );
        assert!(
            serialized["languages"]["zh-CN"]["inner_text_settings"]["text_effects"]
                .get("wash_style")
                .is_none()
        );
        assert_eq!(
            decoded.languages["zh-CN"]
                .inner_text_settings
                .text_effects
                .as_ref()
                .unwrap()
                .halo,
            45.0
        );
        let page: super::PageTextOverride = serde_json::from_value(
            serde_json::json!({"offset_x": 0, "offset_y": 0, "text_effects": effects}),
        )
        .unwrap();
        assert_eq!(page.text_effects.unwrap().color.as_deref(), Some("#ffeedd"));
    }

    #[test]
    fn natural_soft_wash_round_trips_on_language_and_page_text() {
        let effects = serde_json::json!({
            "outline": 0, "halo": 0, "backdrop": "wash", "strength": 65,
            "seed": 1, "roughness": 0, "feather": 80, "color": "#f4e2d0",
            "wash_style": "soft"
        });
        let mut state = ProjectState::default();
        let language = state.languages.get_mut("zh-CN").unwrap();
        language.author_text_settings.text_effects =
            Some(serde_json::from_value(effects.clone()).unwrap());
        language.page_text_overrides.insert(
            "1".into(),
            serde_json::from_value(
                serde_json::json!({"offset_x": 12, "offset_y": -5, "text_effects": effects}),
            )
            .unwrap(),
        );
        let serialized = serde_json::to_value(&state).unwrap();
        let decoded: ProjectState = serde_json::from_value(serialized.clone()).unwrap();
        let language = &decoded.languages["zh-CN"];
        let author = language.author_text_settings.text_effects.as_ref().unwrap();
        let page = language.page_text_overrides["1"]
            .text_effects
            .as_ref()
            .unwrap();
        assert_eq!(author.wash_style, Some(super::WashStyle::Soft));
        assert_eq!(page.wash_style, author.wash_style);
        assert_eq!(author.color.as_deref(), Some("#f4e2d0"));
        assert_eq!(page.color, author.color);
        assert_eq!(
            serialized["languages"]["zh-CN"]["author_text_settings"]["text_effects"]["wash_style"],
            "soft"
        );
        assert_eq!(
            serialized["languages"]["zh-CN"]["page_text_overrides"]["1"]["text_effects"]
                ["wash_style"],
            "soft"
        );
    }

    #[test]
    fn illustration_continuity_round_trips_only_its_exact_page_region_and_image() {
        let old: super::Storyboard =
            serde_json::from_value(serde_json::json!({"page_ids":["p1"]})).unwrap();
        let old_wire = serde_json::to_value(old).unwrap();
        assert!(old_wire.get("illustration_continuity").is_none());
        assert!(old_wire.get("preset_style_sample").is_none());
        let board: super::Storyboard = serde_json::from_value(serde_json::json!({
            "page_ids":["p1"], "preset_style_sample":"sample.png",
            "illustration_continuity":{"p1":{
                "@page":{"image":"whole.png","requirements":["The kettle is red."]},
                "image-2":{"image":"second.png","requirements":["The fox faces left."],
                    "locked_requirements":[" Two yellow buttons. ", null, "Two yellow buttons.", " "]}
            }}
        }))
        .unwrap();
        let whole = board
            .illustration_continuity_for_image("p1", None, "whole.png")
            .unwrap();
        assert_eq!(whole.requirements, ["The kettle is red."]);
        assert!(whole.locked_requirements.is_empty());
        let second = board
            .illustration_continuity_for_image("p1", Some("image-2"), "second.png")
            .unwrap();
        assert_eq!(second.requirements, ["The fox faces left."]);
        assert_eq!(second.locked_requirements, ["Two yellow buttons."]);
        assert!(board
            .illustration_continuity_for_image("p1", Some("image-1"), "second.png")
            .is_none());
        assert!(board
            .illustration_continuity_for_image("p2", None, "whole.png")
            .is_none());
        assert!(board
            .illustration_continuity_for_image("p1", Some("image-2"), "whole.png")
            .is_none());
        assert_eq!(
            serde_json::from_value::<super::Storyboard>(serde_json::to_value(&board).unwrap())
                .unwrap(),
            board
        );
        let malformed: super::IllustrationContinuity = serde_json::from_value(serde_json::json!({
            "image":"whole.png","locked_requirements":"a malformed scalar"
        }))
        .unwrap();
        assert!(malformed.locked_requirements.is_empty());
    }
}
