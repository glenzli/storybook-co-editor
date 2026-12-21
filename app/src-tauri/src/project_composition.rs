use super::{ImageAdjustments, PageTextOverride, ProjectState};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap, HashSet};

const MAX_REGIONS: usize = 16;
const MAX_SLOT: u64 = 9_007_199_254_740_991;
const FULL_PAGE: RegionRect = RegionRect {
    x: 0.0,
    y: 0.0,
    width: 1.0,
    height: 1.0,
};
const CAPTION_RECT: RegionRect = RegionRect {
    x: 0.05,
    y: 0.68,
    width: 0.9,
    height: 0.28,
};
const AUTHOR_RECT: RegionRect = RegionRect {
    x: 0.05,
    y: 0.91,
    width: 0.9,
    height: 0.07,
};
const NEW_IMAGE_RECT: RegionRect = RegionRect {
    x: 0.15,
    y: 0.15,
    width: 0.7,
    height: 0.7,
};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct RegionRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct PartialRegionRect {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub x: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub y: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<f64>,
}

impl RegionRect {
    fn edited(self, changes: PartialRegionRect) -> Result<Self, String> {
        let rect = Self {
            x: changes.x.unwrap_or(self.x),
            y: changes.y.unwrap_or(self.y),
            width: changes.width.unwrap_or(self.width),
            height: changes.height.unwrap_or(self.height),
        };
        if ![rect.x, rect.y, rect.width, rect.height]
            .into_iter()
            .all(f64::is_finite)
            || rect.x < 0.0
            || rect.y < 0.0
            || rect.width < 0.01
            || rect.height < 0.01
            || rect.x + rect.width > 1.000000001
            || rect.y + rect.height > 1.000000001
        {
            return Err("INVALID_REGION_RECT".into());
        }
        let width = rect.width.min(1.0);
        let height = rect.height.min(1.0);
        Ok(Self {
            x: rect.x.min(1.0 - width),
            y: rect.y.min(1.0 - height),
            width,
            height,
        })
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PageLayoutPreset {
    Single,
    Columns,
    Rows,
    Grid,
    #[serde(rename = "diagonal-down")]
    DiagonalDown,
    #[serde(rename = "diagonal-up")]
    DiagonalUp,
    Free,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum PageImageFit {
    #[default]
    Cover,
    Contain,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PageTextRole {
    Author,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PageRegionKind {
    Image,
    Text,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PageRegionAction {
    Create,
    Update,
    Remove,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PageImageRegion {
    pub id: String,
    pub name: String,
    pub rect: RegionRect,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(default)]
    pub scene: String,
    #[serde(default)]
    pub fit: PageImageFit,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adjustments: Option<ImageAdjustments>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PageTextRegion {
    pub id: String,
    pub name: String,
    pub rect: RegionRect,
    pub slot: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<PageTextRole>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub legacy_layout: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct PageComposition {
    pub image_regions: Vec<PageImageRegion>,
    pub text_regions: Vec<PageTextRegion>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub background_color: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset: Option<PageLayoutPreset>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub retired_region_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct RegionTextOverride {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub style: Option<PageTextOverride>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rect: Option<RegionRect>,
}

/// The planner uses sparse edits. Only artwork adoption accepts an image source.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PageRegionEdit {
    pub id: String,
    pub kind: PageRegionKind,
    pub action: PageRegionAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rect: Option<PartialRegionRect>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language_rect: Option<PartialRegionRect>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub clear_language_rect: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scene: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fit: Option<PageImageFit>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adjustments: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub style: Option<PageTextOverride>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<PageTextRole>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot: Option<u64>,
}

pub fn valid_page_region_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id.as_bytes()[0].is_ascii_alphanumeric()
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        && !matches!(
            id,
            "constructor"
                | "toString"
                | "valueOf"
                | "hasOwnProperty"
                | "isPrototypeOf"
                | "propertyIsEnumerable"
                | "toLocaleString"
        )
}

pub fn region_text_key(page_id: &str, region_id: &str) -> String {
    format!("{page_id}/{region_id}")
}

fn is_artwork(source: &str) -> bool {
    !source.is_empty() && !source.starts_with("blank://")
}

fn valid_adopted_artwork(source: &str) -> bool {
    is_artwork(source) && !source.contains(['/', '\\', '\0']) && !matches!(source, "." | "..")
}

fn checked_name(name: &str) -> Result<String, String> {
    if name.trim().is_empty() || name.encode_utf16().count() > 120 || name.contains('\0') {
        Err("INVALID_REGION_NAME".into())
    } else {
        Ok(name.trim().into())
    }
}

fn new_image(id: String, name: String, rect: RegionRect) -> PageImageRegion {
    PageImageRegion {
        id,
        name,
        rect,
        source: None,
        scene: String::new(),
        fit: PageImageFit::Cover,
        adjustments: None,
    }
}

fn new_text(id: String, slot: u64, rect: RegionRect) -> PageTextRegion {
    PageTextRegion {
        id,
        name: format!("Text {slot}"),
        rect,
        slot,
        role: None,
        legacy_layout: false,
    }
}

fn author_region(id: String, legacy_layout: bool) -> PageTextRegion {
    PageTextRegion {
        id,
        name: "Author".into(),
        rect: AUTHOR_RECT,
        slot: 0,
        role: Some(PageTextRole::Author),
        legacy_layout,
    }
}

impl PageComposition {
    fn id_used(&self, id: &str) -> bool {
        self.retired_region_ids.iter().any(|region| region == id)
            || self.image_regions.iter().any(|region| region.id == id)
            || self.text_regions.iter().any(|region| region.id == id)
    }

    fn available_id(&self, kind: &str, start: u64) -> String {
        let mut index = start;
        loop {
            let id = format!("{kind}-{index}");
            if !self.id_used(&id) {
                return id;
            }
            index += 1;
        }
    }

    fn available_slot(&self) -> u64 {
        let slots: HashSet<_> = self.text_regions.iter().map(|region| region.slot).collect();
        (1..)
            .find(|slot| !slots.contains(slot))
            .expect("finite region collection")
    }

    pub fn representative_source(&self, page_id: &str, previous: &str) -> String {
        self.image_regions
            .iter()
            .find_map(|region| region.source.as_deref().filter(|source| is_artwork(source)))
            .map(str::to_owned)
            .unwrap_or_else(|| {
                if previous.starts_with("blank://") {
                    previous.into()
                } else if page_id.starts_with("draft-") {
                    format!("blank://story-{page_id}")
                } else {
                    format!("blank://empty-{page_id}")
                }
            })
    }
}

#[derive(Clone, Copy)]
struct StoryTag<'a> {
    label: &'a str,
    slot: u64,
    start: usize,
    end: usize,
}

impl StoryTag<'_> {
    fn is_author(self) -> bool {
        self.label.eq_ignore_ascii_case("author") || self.label == "作者"
    }
    fn is_title(self) -> bool {
        self.label.eq_ignore_ascii_case("title") || self.label == "扉页"
    }
    fn is_cover(self) -> bool {
        self.label.eq_ignore_ascii_case("cover") || self.label == "封面"
    }
    fn page_index(self, has_title: bool) -> Option<usize> {
        if self.is_cover() {
            Some(0)
        } else if self.is_title() {
            Some(1)
        } else if self.is_author() {
            None
        } else {
            self.label
                .parse::<usize>()
                .ok()?
                .checked_add(usize::from(has_title))
        }
    }
}

fn tag_parts(value: &str) -> Option<(&str, u64)> {
    let (label, suffix) = match value.split_once('.') {
        Some((label, suffix)) => (label, Some(suffix)),
        None => (value, None),
    };
    let front = label.eq_ignore_ascii_case("cover")
        || label.eq_ignore_ascii_case("title")
        || matches!(label, "封面" | "扉页");
    let author = label.eq_ignore_ascii_case("author") || label == "作者";
    let numeric = !label.is_empty() && label.bytes().all(|byte| byte.is_ascii_digit());
    if author {
        return suffix.is_none().then_some((label, 1));
    }
    if !front && !numeric {
        return None;
    }
    let slot = if let Some(suffix) = suffix {
        if suffix.is_empty()
            || suffix.starts_with('0')
            || !suffix.bytes().all(|byte| byte.is_ascii_digit())
        {
            return None;
        }
        let slot = suffix.parse::<u64>().ok()?;
        if slot > MAX_SLOT {
            return None;
        }
        slot
    } else {
        1
    };
    Some((label, slot))
}

pub fn valid_story_region_tag(value: &str) -> bool {
    tag_parts(value).is_some()
}

fn story_tags(script: &str) -> Vec<StoryTag<'_>> {
    script
        .match_indices('[')
        .filter_map(|(start, _)| {
            let close = start + 1 + script[start + 1..].find(']')?;
            let (label, slot) = tag_parts(&script[start + 1..close])?;
            Some(StoryTag {
                label,
                slot,
                start,
                end: close + 1,
            })
        })
        .collect()
}

pub(super) fn story_has_title(script: &str) -> bool {
    story_tags(script).into_iter().any(StoryTag::is_title)
}

fn target_text(script: &str, index: usize, slot: u64, author: bool) -> Option<&str> {
    let tags = story_tags(script);
    let has_title = tags.iter().any(|tag| tag.is_title());
    let (i, tag) = tags.iter().enumerate().rev().find(|(_, tag)| {
        if author {
            tag.is_author()
        } else {
            tag.slot == slot && tag.page_index(has_title) == Some(index)
        }
    })?;
    Some(script[tag.end..tags.get(i + 1).map_or(script.len(), |next| next.start)].trim())
}

pub fn story_region_text(script: &str, index: usize, slot: u64) -> Option<&str> {
    target_text(script, index, slot, slot == 0)
}

fn replace_tag_text(script: &str, tags: &[StoryTag<'_>], index: usize, content: &str) -> String {
    let tag = tags[index];
    let end = tags.get(index + 1).map_or(script.len(), |item| item.start);
    let previous = &script[tag.end..end];
    if previous.trim() == content {
        return script.into();
    }
    let leading = &previous[..previous.len() - previous.trim_start().len()];
    let leading = if leading.is_empty() { "\n" } else { leading };
    let trailing = if previous.trim().is_empty() {
        if index + 1 < tags.len() {
            "\n\n"
        } else {
            ""
        }
    } else {
        &previous[previous.trim_end().len()..]
    };
    format!(
        "{}{leading}{content}{trailing}{}",
        &script[..tag.end],
        &script[end..]
    )
}

fn insert_story_block(script: &str, offset: usize, label: &str, content: &str) -> String {
    if offset == script.len() {
        let prior = script.trim_end();
        let separation = if prior.is_empty() { "" } else { "\n\n" };
        return format!("{prior}{separation}[{label}]\n{content}");
    }
    let prior = &script[..offset];
    let separation = if !prior.is_empty()
        && !prior
            .trim_end_matches(|c: char| c.is_whitespace() && c != '\n')
            .ends_with('\n')
    {
        "\n\n"
    } else {
        ""
    };
    format!(
        "{prior}{separation}[{label}]\n{content}\n\n{}",
        &script[offset..]
    )
}

fn replace_region_text(script: &str, index: usize, slot: u64, text: &str) -> String {
    let tags = story_tags(script);
    let has_title = tags.iter().any(|tag| tag.is_title());
    let content = text.trim();
    if let Some(i) = tags.iter().rposition(|tag| {
        if slot == 0 {
            tag.is_author()
        } else {
            tag.slot == slot && tag.page_index(has_title) == Some(index)
        }
    }) {
        return replace_tag_text(script, &tags, i, content);
    }
    if content.is_empty() {
        return script.into();
    }
    if slot == 0 {
        let last_cover = tags.iter().rposition(|tag| tag.is_cover());
        let insertion = tags
            .get(last_cover.map_or(0, |i| i + 1))
            .map_or(script.len(), |tag| tag.start);
        let chinese = last_cover.is_some_and(|i| tags[i].label == "封面")
            || last_cover.is_none() && tags.iter().any(|tag| tag.label == "扉页");
        return insert_story_block(
            script,
            insertion,
            if chinese { "作者" } else { "Author" },
            content,
        );
    }

    let first_page_tag = tags
        .iter()
        .find(|tag| tag.page_index(has_title) == Some(index));
    let label = if index == 0 {
        if slot != 1 && first_page_tag.is_some_and(|tag| tag.label == "封面") {
            "封面".into()
        } else {
            "Cover".into()
        }
    } else if has_title && index == 1 {
        if slot != 1 && first_page_tag.is_some_and(|tag| tag.label == "扉页") {
            "扉页".into()
        } else {
            "Title".into()
        }
    } else {
        (index - usize::from(has_title)).to_string()
    };
    let label = if slot == 1 {
        label
    } else {
        format!("{label}.{slot}")
    };
    let insertion = tags
        .iter()
        .find(|tag| {
            let page = tag.page_index(has_title);
            page.is_some_and(|value| value > index)
                || page == Some(index) && tag.slot > slot
                || index == 0 && page.is_none()
        })
        .map_or(script.len(), |tag| tag.start);
    insert_story_block(script, insertion, &label, content)
}

fn clear_region_text(script: &str, index: usize, slot: u64) -> String {
    let tags = story_tags(script);
    let has_title = tags.iter().any(|tag| tag.is_title());
    let mut result = script.to_owned();
    for (i, tag) in tags.iter().enumerate().rev() {
        let matches = if slot == 0 {
            tag.is_author()
        } else {
            tag.slot == slot && tag.page_index(has_title) == Some(index)
        };
        if !matches {
            continue;
        }
        let end = tags.get(i + 1).map_or(script.len(), |next| next.start);
        if slot <= 1 {
            // Keep front matter and first-caption labels; only remove their text.
            let current_tags = story_tags(&result);
            result = replace_tag_text(&result, &current_tags, i, "");
        } else {
            result.replace_range(tag.start..end, "");
        }
    }
    if slot > 1 && has_title && !story_has_title(&result) {
        let label = if tags.iter().any(|tag| tag.label == "扉页") {
            "扉页"
        } else {
            "Title"
        };
        let insertion = story_tags(&result)
            .iter()
            .find(|tag| tag.label.bytes().all(|byte| byte.is_ascii_digit()))
            .map_or(result.len(), |tag| tag.start);
        result = insert_story_block(&result, insertion, label, "");
    }
    result
}

fn layout_cell(preset: PageLayoutPreset, count: usize, position: usize) -> RegionRect {
    let columns = match preset {
        PageLayoutPreset::Columns => count,
        PageLayoutPreset::Rows => 1,
        _ => (count as f64).sqrt().ceil() as usize,
    };
    let rows = count.div_ceil(columns);
    let column = position % columns;
    let row = position / columns;
    let left = if column == 0 { 0.0 } else { 0.005 };
    let right = if column + 1 == columns { 0.0 } else { 0.005 };
    let top = if row == 0 { 0.0 } else { 0.005 };
    let bottom = if row + 1 == rows { 0.0 } else { 0.005 };
    RegionRect {
        x: column as f64 / columns as f64 + left,
        y: row as f64 / rows as f64 + top,
        width: 1.0 / columns as f64 - left - right,
        height: 1.0 / rows as f64 - top - bottom,
    }
}

fn caption_in_cell(cell: RegionRect, author: bool) -> RegionRect {
    let bottom = cell.y + cell.height >= 0.999 && author;
    RegionRect {
        x: cell.x + cell.width * 0.05,
        y: cell.y + cell.height * if bottom { 0.59 } else { 0.68 },
        width: cell.width * 0.9,
        height: cell.height * if bottom { 0.22 } else { 0.28 },
    }
}

fn diagonal_layout_rects(
    preset: PageLayoutPreset,
    count: usize,
    position: usize,
    has_author: bool,
) -> Result<(RegionRect, RegionRect), String> {
    let top = 0.035;
    let end = if has_author { 0.89 } else { 0.965 };
    let gap = 0.012;
    let row_height = (end - top - (count - 1) as f64 * gap) / count as f64;
    if row_height * 0.76 < 0.01 {
        return Err("TOO_MANY_PAGE_REGIONS".into());
    }
    let y = top + position as f64 * (row_height + gap);
    let image_left = (position % 2 == 0) == (preset == PageLayoutPreset::DiagonalDown);
    Ok((
        RegionRect {
            x: if image_left { 0.035 } else { 0.405 },
            y,
            width: 0.56,
            height: row_height,
        },
        RegionRect {
            x: if image_left { 0.63 } else { 0.035 },
            y: y + row_height * 0.12,
            width: 0.335,
            height: row_height * 0.76,
        },
    ))
}

fn merge_style(previous: Option<&PageTextOverride>, next: &PageTextOverride) -> PageTextOverride {
    let mut merged = previous.cloned().unwrap_or_default();
    macro_rules! update {
        ($($field:ident),*) => { $(if next.$field.is_some() { merged.$field = next.$field.clone(); })* }
    }
    update!(
        text_effects,
        offset_x,
        offset_y,
        font_family,
        font_size,
        font_weight,
        line_height,
        text_color,
        text_align,
        readability_mode,
        readability_strength,
        max_width_percent
    );
    merged
}

fn merge_adjustments(
    previous: Option<&ImageAdjustments>,
    next: &serde_json::Value,
) -> Result<ImageAdjustments, String> {
    let mut value = if let Some(adjustments) = previous {
        serde_json::to_value(adjustments).map_err(|_| "INVALID_IMAGE_ADJUSTMENTS")?
    } else {
        let default: ImageAdjustments = serde_json::from_value(serde_json::json!({}))
            .map_err(|_| "INVALID_IMAGE_ADJUSTMENTS")?;
        serde_json::to_value(default).map_err(|_| "INVALID_IMAGE_ADJUSTMENTS")?
    };
    let merged = value.as_object_mut().ok_or("INVALID_IMAGE_ADJUSTMENTS")?;
    for (key, adjustment) in next.as_object().ok_or("INVALID_IMAGE_ADJUSTMENTS")? {
        if !merged.contains_key(key) {
            return Err("INVALID_IMAGE_ADJUSTMENTS".into());
        }
        merged.insert(key.clone(), adjustment.clone());
    }
    serde_json::from_value(value).map_err(|_| "INVALID_IMAGE_ADJUSTMENTS".into())
}

impl ProjectState {
    fn composition_page_index(&self, page_id: &str) -> Option<usize> {
        crate::storyboard_assets::project_page_ids(self)
            .iter()
            .position(|id| id == page_id)
    }

    fn scripts(&self) -> impl Iterator<Item = &str> {
        self.languages
            .values()
            .map(|content| content.script.as_str())
            .chain(self.global_script.as_deref())
    }

    pub fn has_page_composition(&self, page_id: &str) -> bool {
        self.page_compositions.contains_key(page_id)
    }

    pub fn requires_page_composition(&self, page_id: &str) -> bool {
        if self.has_page_composition(page_id) {
            return true;
        }
        let Some(index) = self.composition_page_index(page_id) else {
            return false;
        };
        self.scripts().any(|script| {
            let tags = story_tags(script);
            let has_title = tags.iter().any(|tag| tag.is_title());
            tags.iter()
                .any(|tag| tag.slot > 1 && tag.page_index(has_title) == Some(index))
        })
    }

    fn implicit_composition(&self, page_id: &str, index: usize) -> PageComposition {
        let source = &self.visible_images[index];
        let adjustments = self.image_adjustments.get(&index.to_string()).cloned();
        let scene = self
            .storyboard
            .as_ref()
            .and_then(|board| board.scenes.get(page_id))
            .cloned()
            .unwrap_or_default();
        let image = PageImageRegion {
            id: "image-1".into(),
            name: "Image 1".into(),
            rect: FULL_PAGE,
            source: is_artwork(source).then(|| source.to_owned()),
            scene,
            fit: PageImageFit::Contain,
            adjustments: adjustments.clone(),
        };
        let mut captions = vec![PageTextRegion {
            legacy_layout: true,
            ..new_text("text-1".into(), 1, CAPTION_RECT)
        }];
        if index == 0 {
            captions.push(author_region("author".into(), true));
        }
        PageComposition {
            image_regions: vec![image],
            text_regions: captions,
            preset: Some(PageLayoutPreset::Single),
            background_color: adjustments.and_then(|value| value.bg_color),
            ..Default::default()
        }
    }

    fn base_page_composition(&self, page_id: &str) -> Option<PageComposition> {
        let index = self.composition_page_index(page_id)?;
        let mut composition = self
            .page_compositions
            .get(page_id)
            .cloned()
            .unwrap_or_else(|| self.implicit_composition(page_id, index));
        let mut slots = BTreeSet::new();
        let mut has_author = false;
        for script in self.scripts() {
            let tags = story_tags(script);
            let has_title = tags.iter().any(|tag| tag.is_title());
            let mut captions = HashMap::new();
            let mut author_text = "";
            for (i, tag) in tags.iter().enumerate() {
                let end = tags.get(i + 1).map_or(script.len(), |next| next.start);
                let text = script[tag.end..end].trim();
                if tag.page_index(has_title) == Some(index) {
                    captions.insert(tag.slot, text);
                }
                if index == 0 && tag.is_author() {
                    author_text = text;
                }
            }
            has_author |= !author_text.is_empty();
            slots.extend(
                captions
                    .into_iter()
                    .filter_map(|(slot, text)| (slot > 1 || !text.is_empty()).then_some(slot)),
            );
        }
        let missing: Vec<_> = slots
            .into_iter()
            .filter(|slot| {
                !composition
                    .text_regions
                    .iter()
                    .any(|region| region.slot == *slot)
            })
            .collect();
        let columns = ((missing.len() as f64 / 3.0).sqrt().ceil() as usize).max(1);
        let rows = missing.len().div_ceil(columns).max(1);
        for (i, slot) in missing.into_iter().enumerate() {
            let width = 0.96 / columns as f64;
            let height = 0.62 / rows as f64;
            let rect = RegionRect {
                x: 0.02 + (i % columns) as f64 * width,
                y: 0.02 + (i / columns) as f64 * height,
                width: width * 0.96,
                height: height * 0.94,
            };
            composition.text_regions.push(new_text(
                composition.available_id("text", slot),
                slot,
                rect,
            ));
        }
        if has_author
            && !composition
                .text_regions
                .iter()
                .any(|region| region.role == Some(PageTextRole::Author))
        {
            let id = if composition.id_used("author") {
                composition.available_id("text", 1)
            } else {
                "author".into()
            };
            composition.text_regions.push(author_region(id, false));
        }
        Some(composition)
    }

    /// The stable region IDs and actual art sources are returned for old books too.
    pub fn page_composition(
        &self,
        page_id: &str,
        language: Option<&str>,
    ) -> Option<PageComposition> {
        let mut composition = self.base_page_composition(page_id)?;
        let overrides = self
            .language(language)
            .map(|content| &content.region_text_overrides)
            .or_else(|| self.region_text_overrides.as_ref());
        for region in &mut composition.text_regions {
            if let Some(rect) = overrides
                .and_then(|overrides| overrides.get(&region_text_key(page_id, &region.id)))
                .and_then(|value| value.rect)
            {
                region.rect = rect;
                region.legacy_layout = false;
            }
        }
        Some(composition)
    }

    pub fn page_region_text(
        &self,
        page_id: &str,
        region: &PageTextRegion,
        language: Option<&str>,
    ) -> Result<&str, String> {
        let index = self
            .composition_page_index(page_id)
            .ok_or("PAGE_NOT_FOUND")?;
        Ok(story_region_text(self.story_script(language)?, index, region.slot).unwrap_or(""))
    }

    pub fn active_artwork_sources(&self) -> HashSet<String> {
        let mut sources = HashSet::new();
        for (id, source) in crate::storyboard_assets::project_page_ids(self)
            .iter()
            .zip(&self.visible_images)
        {
            if let Some(composition) = self.page_compositions.get(id) {
                sources.extend(
                    composition
                        .image_regions
                        .iter()
                        .filter_map(|region| region.source.as_deref())
                        .filter(|source| is_artwork(source))
                        .map(str::to_owned),
                );
            } else if is_artwork(source) {
                sources.insert(source.clone());
            }
        }
        sources
    }

    pub fn project_asset_sources(&self) -> HashSet<String> {
        let mut sources = self.active_artwork_sources();
        if let Some(board) = &self.storyboard {
            sources.extend(board.references.iter().cloned());
            sources.extend(
                board
                    .characters
                    .iter()
                    .filter_map(|character| character.reference.clone()),
            );
        }
        sources
    }

    pub(crate) fn synchronize_composition_sources(&mut self) {
        if self.page_compositions.is_empty() {
            return;
        }
        let ids = crate::storyboard_assets::project_page_ids(self);
        for (id, source) in ids.iter().zip(&mut self.visible_images) {
            if let Some(composition) = self.page_compositions.get(id) {
                *source = composition.representative_source(id, source);
            }
        }
        let active = self.project_asset_sources();
        self.trashed_images
            .retain(|source| !active.contains(source));
    }

    pub(crate) fn validate_page_compositions(&self) -> Result<(), String> {
        let page_ids = crate::storyboard_assets::project_page_ids(self);
        for (id, composition) in &self.page_compositions {
            let index = page_ids
                .iter()
                .position(|page_id| page_id == id)
                .ok_or("INVALID_PAGE_COMPOSITION")?;
            let mut ids = HashSet::new();
            let mut slots = HashSet::new();
            for retired in &composition.retired_region_ids {
                if !valid_page_region_id(retired) || !ids.insert(retired) {
                    return Err("INVALID_PAGE_COMPOSITION".into());
                }
            }
            for image in &composition.image_regions {
                if !valid_page_region_id(&image.id)
                    || !ids.insert(&image.id)
                    || image
                        .source
                        .as_deref()
                        .is_some_and(|source| !valid_adopted_artwork(source))
                {
                    return Err("INVALID_PAGE_COMPOSITION".into());
                }
                checked_name(&image.name)?;
                image.rect.edited(PartialRegionRect::default())?;
            }
            for text in &composition.text_regions {
                if !valid_page_region_id(&text.id)
                    || !ids.insert(&text.id)
                    || !slots.insert(text.slot)
                    || (text.role == Some(PageTextRole::Author)) != (text.slot == 0)
                    || text.slot > MAX_SLOT
                    || text.slot == 0 && index != 0
                {
                    return Err("INVALID_PAGE_COMPOSITION".into());
                }
                checked_name(&text.name)?;
                text.rect.edited(PartialRegionRect::default())?;
            }
        }
        for overrides in self
            .languages
            .values()
            .map(|content| &content.region_text_overrides)
            .chain(self.region_text_overrides.as_ref())
        {
            for value in overrides.values() {
                if let Some(rect) = value.rect {
                    rect.edited(PartialRegionRect::default())?;
                }
            }
        }
        Ok(())
    }

    fn apply_page_composition(
        &mut self,
        page_id: &str,
        composition: PageComposition,
    ) -> Result<(), String> {
        let ids = crate::storyboard_assets::project_page_ids(self);
        let index = ids
            .iter()
            .position(|id| id == page_id)
            .ok_or("PAGE_NOT_FOUND")?;
        let previous = self.active_artwork_sources();
        self.storyboard
            .get_or_insert_with(Default::default)
            .page_ids = ids;
        self.visible_images[index] =
            composition.representative_source(page_id, &self.visible_images[index]);
        self.image_adjustments.remove(&index.to_string());
        self.page_compositions.insert(page_id.into(), composition);
        let active = self.project_asset_sources();
        self.trashed_images
            .retain(|source| !active.contains(source));
        for source in previous {
            if !active.contains(&source) && !self.trashed_images.contains(&source) {
                self.trashed_images.push(source);
            }
        }
        Ok(())
    }

    pub fn set_page_layout(
        &mut self,
        page_id: &str,
        preset: PageLayoutPreset,
    ) -> Result<(), String> {
        let mut composition = self
            .base_page_composition(page_id)
            .ok_or("PAGE_NOT_FOUND")?;
        composition.preset = Some(preset);
        if preset == PageLayoutPreset::Free {
            return self.apply_page_composition(page_id, composition);
        }
        let count = match preset {
            PageLayoutPreset::Single => 1,
            PageLayoutPreset::Grid => 4,
            _ => 2,
        };
        while composition.image_regions.len() < count {
            composition.image_regions.push(new_image(
                composition.available_id("image", 1),
                format!("Image {}", composition.image_regions.len() + 1),
                NEW_IMAGE_RECT,
            ));
        }
        while composition
            .text_regions
            .iter()
            .filter(|region| region.role.is_none())
            .count()
            < count
        {
            let slot = composition.available_slot();
            composition.text_regions.push(new_text(
                composition.available_id("text", slot),
                slot,
                CAPTION_RECT,
            ));
        }
        let captions = composition
            .text_regions
            .iter()
            .filter(|region| region.role.is_none())
            .count();
        let cells = composition.image_regions.len().max(captions);
        if preset == PageLayoutPreset::Single && cells > 1 {
            composition.preset = Some(PageLayoutPreset::Free);
            return self.apply_page_composition(page_id, composition);
        }
        let has_author = composition
            .text_regions
            .iter()
            .any(|region| region.role.is_some());
        let diagonal = matches!(
            preset,
            PageLayoutPreset::DiagonalDown | PageLayoutPreset::DiagonalUp
        );
        for (i, region) in composition.image_regions.iter_mut().enumerate() {
            region.rect = if diagonal {
                diagonal_layout_rects(preset, cells, i, has_author)?.0
            } else {
                layout_cell(preset, cells, i)
            };
        }
        for (i, region) in composition
            .text_regions
            .iter_mut()
            .filter(|region| region.role.is_none())
            .enumerate()
        {
            if preset == PageLayoutPreset::Single && region.legacy_layout {
                continue;
            }
            region.rect = if diagonal {
                diagonal_layout_rects(preset, cells, i, has_author)?.1
            } else {
                caption_in_cell(layout_cell(preset, cells, i), has_author)
            };
            region.legacy_layout = false;
        }
        if preset != PageLayoutPreset::Single {
            if let Some(author) = composition
                .text_regions
                .iter_mut()
                .find(|region| region.role.is_some())
            {
                author.rect = AUTHOR_RECT;
                author.legacy_layout = false;
            }
        }
        self.apply_page_composition(page_id, composition)
    }

    fn clear_text_region(&mut self, page_id: &str, index: usize, region: &PageTextRegion) {
        let key = region_text_key(page_id, &region.id);
        for content in self.languages.values_mut() {
            content.script = clear_region_text(&content.script, index, region.slot);
            content.region_text_overrides.remove(&key);
        }
        if let Some(script) = &mut self.global_script {
            *script = clear_region_text(script, index, region.slot);
        }
        if let Some(overrides) = &mut self.region_text_overrides {
            overrides.remove(&key);
        }
    }

    fn edit_text_region(
        &mut self,
        page_id: &str,
        index: usize,
        language: Option<&str>,
        region: &PageTextRegion,
        edit: &PageRegionEdit,
    ) -> Result<(), String> {
        if edit
            .text
            .as_deref()
            .is_some_and(|text| !story_tags(text).is_empty())
        {
            return Err("INVALID_STORY_TAGS".into());
        }
        if edit.clear_language_rect && edit.language_rect.is_some() {
            return Err("INVALID_REGION_RECT".into());
        }
        let text = edit.text.as_ref().map(|text| {
            replace_region_text(
                self.story_script(language).unwrap_or_default(),
                index,
                region.slot,
                text,
            )
        });
        let legacy = self.languages.is_empty();
        if legacy {
            if let Some(text) = text {
                self.global_script = Some(text);
            }
        } else if let Some(text) = text {
            self.language_mut(language)?.script = text;
        }
        if edit.style.is_none() && edit.language_rect.is_none() && !edit.clear_language_rect {
            return Ok(());
        }
        let overrides = if legacy {
            self.region_text_overrides
                .get_or_insert_with(Default::default)
        } else {
            &mut self.language_mut(language)?.region_text_overrides
        };
        let key = region_text_key(page_id, &region.id);
        let value = overrides.entry(key.clone()).or_default();
        if let Some(style) = &edit.style {
            value.style = Some(merge_style(value.style.as_ref(), style));
        }
        if let Some(rect) = edit.language_rect {
            value.rect = Some(value.rect.unwrap_or(region.rect).edited(rect)?);
        }
        if edit.clear_language_rect {
            value.rect = None;
        }
        if value.rect.is_none() && value.style.is_none() {
            overrides.remove(&key);
        }
        Ok(())
    }

    /// Validate and project a complete explicit batch atomically.
    pub fn apply_page_region_edits(
        &mut self,
        page_id: &str,
        language: Option<&str>,
        edits: &[PageRegionEdit],
    ) -> Result<(), String> {
        let index = self
            .composition_page_index(page_id)
            .ok_or("PAGE_NOT_FOUND")?;
        let mut composition = self
            .base_page_composition(page_id)
            .ok_or("PAGE_NOT_FOUND")?;
        self.story_script(language)?;
        let mut next = self.clone();
        for edit in edits {
            if !valid_page_region_id(&edit.id) {
                return Err("INVALID_REGION_EDIT".into());
            }
            let image = composition
                .image_regions
                .iter()
                .position(|region| region.id == edit.id);
            let text = composition
                .text_regions
                .iter()
                .position(|region| region.id == edit.id);
            let existing = match edit.kind {
                PageRegionKind::Image => image,
                PageRegionKind::Text => text,
            };
            if edit.action == PageRegionAction::Create {
                if composition.id_used(&edit.id) {
                    return Err("REGION_ID_ALREADY_USED".into());
                }
            } else if existing.is_none() {
                return Err("REGION_NOT_FOUND".into());
            }
            if edit.action == PageRegionAction::Remove {
                if let Some(image) = image {
                    composition.image_regions.remove(image);
                }
                if let Some(text) = text {
                    let region = composition.text_regions.remove(text);
                    next.clear_text_region(page_id, index, &region);
                }
                composition.retired_region_ids.push(edit.id.clone());
                composition.preset = Some(PageLayoutPreset::Free);
                continue;
            }

            match edit.kind {
                PageRegionKind::Image => {
                    if edit.text.is_some()
                        || edit.style.is_some()
                        || edit.language_rect.is_some()
                        || edit.clear_language_rect
                        || edit.role.is_some()
                        || edit.slot.is_some()
                    {
                        return Err("INVALID_IMAGE_REGION_EDIT".into());
                    }
                    if edit
                        .scene
                        .as_deref()
                        .is_some_and(|scene| scene.contains('\0'))
                    {
                        return Err("INVALID_REGION_SCENE".into());
                    }
                    let region = if let Some(index) = image {
                        &mut composition.image_regions[index]
                    } else {
                        if composition.image_regions.len() >= MAX_REGIONS {
                            return Err("TOO_MANY_PAGE_REGIONS".into());
                        }
                        composition.image_regions.push(new_image(
                            edit.id.clone(),
                            format!("Image {}", composition.image_regions.len() + 1),
                            NEW_IMAGE_RECT,
                        ));
                        composition.image_regions.last_mut().expect("new image")
                    };
                    if let Some(name) = &edit.name {
                        region.name = checked_name(name)?;
                    }
                    if let Some(rect) = edit.rect {
                        region.rect = region.rect.edited(rect)?;
                    }
                    if let Some(scene) = &edit.scene {
                        region.scene = scene.clone();
                    }
                    if let Some(fit) = edit.fit {
                        region.fit = fit;
                    }
                    if let Some(adjustments) = &edit.adjustments {
                        region.adjustments =
                            Some(merge_adjustments(region.adjustments.as_ref(), adjustments)?);
                    }
                }
                PageRegionKind::Text => {
                    if edit.scene.is_some() || edit.fit.is_some() || edit.adjustments.is_some() {
                        return Err("INVALID_TEXT_REGION_EDIT".into());
                    }
                    let region = if let Some(region_index) = text {
                        let region = &mut composition.text_regions[region_index];
                        if edit.role.is_some() && edit.role != region.role
                            || edit.slot.is_some_and(|slot| slot != region.slot)
                        {
                            return Err("INVALID_STORY_REGION_SLOT".into());
                        }
                        region
                    } else {
                        if composition.text_regions.len() >= MAX_REGIONS {
                            return Err("TOO_MANY_PAGE_REGIONS".into());
                        }
                        let author = edit.role == Some(PageTextRole::Author);
                        let slot = if author {
                            0
                        } else {
                            edit.slot.unwrap_or_else(|| composition.available_slot())
                        };
                        if edit.slot.is_some_and(|specified| specified != slot)
                            || author && index != 0
                            || !author && (slot == 0 || slot > MAX_SLOT)
                            || composition
                                .text_regions
                                .iter()
                                .any(|region| region.slot == slot)
                        {
                            return Err("INVALID_STORY_REGION_SLOT".into());
                        }
                        composition.text_regions.push(if author {
                            author_region(edit.id.clone(), false)
                        } else {
                            new_text(edit.id.clone(), slot, CAPTION_RECT)
                        });
                        composition.text_regions.last_mut().expect("new text")
                    };
                    if let Some(name) = &edit.name {
                        region.name = checked_name(name)?;
                    }
                    if let Some(rect) = edit.rect {
                        region.rect = region.rect.edited(rect)?;
                        region.legacy_layout = false;
                    }
                    next.edit_text_region(page_id, index, language, region, edit)?;
                }
            }
            if edit.action == PageRegionAction::Create || edit.rect.is_some() {
                composition.preset = Some(PageLayoutPreset::Free);
            }
        }
        next.apply_page_composition(page_id, composition)?;
        *self = next;
        Ok(())
    }

    #[cfg(test)]
    pub fn adopt_page_region_artwork(
        &mut self,
        page_id: &str,
        region_id: &str,
        source: &str,
        scene: Option<&str>,
    ) -> Result<(), String> {
        if !valid_adopted_artwork(source) {
            return Err("INVALID_REGION_ARTWORK".into());
        }
        let mut composition = self
            .base_page_composition(page_id)
            .ok_or("PAGE_NOT_FOUND")?;
        let region = composition
            .image_regions
            .iter_mut()
            .find(|region| region.id == region_id)
            .ok_or("REGION_NOT_FOUND")?;
        region.source = Some(source.into());
        if let Some(scene) = scene {
            region.scene = scene.into();
        }
        self.apply_page_composition(page_id, composition)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn edit(value: serde_json::Value) -> PageRegionEdit {
        serde_json::from_value(value).unwrap()
    }

    fn book() -> ProjectState {
        let mut state = ProjectState::new_storybook(None).unwrap();
        state.language_mut(None).unwrap().script =
            "[封面]\n绘本\n[作者]\n林\n[扉页]\n标题\n[1]\n正文".into();
        state.visible_images.push("body.png".into());
        state
            .storyboard
            .as_mut()
            .unwrap()
            .page_ids
            .push("body".into());
        state
            .storyboard
            .as_mut()
            .unwrap()
            .scenes
            .insert("body".into(), "Original scene".into());
        state
    }

    fn assert_rect(actual: RegionRect, expected: RegionRect) {
        for (actual, expected) in [
            (actual.x, expected.x),
            (actual.y, expected.y),
            (actual.width, expected.width),
            (actual.height, expected.height),
        ] {
            assert!((actual - expected).abs() < 1e-12, "{actual} != {expected}");
        }
    }

    #[test]
    fn native_diagonal_presets_serialize_and_mirror_rectangular_regions_without_losing_content() {
        let mut state = book();
        for (wire, preset) in [
            ("diagonal-down", PageLayoutPreset::DiagonalDown),
            ("diagonal-up", PageLayoutPreset::DiagonalUp),
        ] {
            assert_eq!(serde_json::to_value(preset).unwrap(), json!(wire));
            assert_eq!(
                serde_json::from_value::<PageLayoutPreset>(json!(wire)).unwrap(),
                preset
            );
            state.set_page_layout("body", preset).unwrap();
            let composition = state.page_composition("body", None).unwrap();
            let left = preset == PageLayoutPreset::DiagonalDown;
            assert_eq!(composition.preset, Some(preset));
            assert_eq!(
                composition
                    .image_regions
                    .iter()
                    .map(|region| region.id.as_str())
                    .collect::<Vec<_>>(),
                ["image-1", "image-2"]
            );
            assert_eq!(
                composition
                    .text_regions
                    .iter()
                    .map(|region| region.id.as_str())
                    .collect::<Vec<_>>(),
                ["text-1", "text-2"]
            );
            assert_rect(
                composition.image_regions[0].rect,
                RegionRect {
                    x: if left { 0.035 } else { 0.405 },
                    y: 0.035,
                    width: 0.56,
                    height: 0.459,
                },
            );
            assert_rect(
                composition.image_regions[1].rect,
                RegionRect {
                    x: if left { 0.405 } else { 0.035 },
                    y: 0.506,
                    width: 0.56,
                    height: 0.459,
                },
            );
            assert_rect(
                composition.text_regions[0].rect,
                RegionRect {
                    x: if left { 0.63 } else { 0.035 },
                    y: 0.09008,
                    width: 0.335,
                    height: 0.34884,
                },
            );
            assert_rect(
                state.page_compositions["body"].text_regions[1].rect,
                RegionRect {
                    x: if left { 0.035 } else { 0.63 },
                    y: 0.56108,
                    width: 0.335,
                    height: 0.34884,
                },
            );
            assert_eq!(
                composition.image_regions[0].source.as_deref(),
                Some("body.png")
            );
            assert_eq!(composition.image_regions[0].scene, "Original scene");
            if left {
                state
                    .adopt_page_region_artwork(
                        "body",
                        "image-2",
                        "second.png",
                        Some("A second scene"),
                    )
                    .unwrap();
                state.apply_page_region_edits("body", None, &[
                    edit(json!({"id":"text-2","kind":"text","action":"update","text":"第二段","style":{"font_size":24},
                        "language_rect":{"x":0.07,"y":0.64,"width":0.26,"height":0.2}})),
                ]).unwrap();
            } else {
                let stored = &state.page_compositions["body"];
                assert_eq!(
                    stored.image_regions[1].source.as_deref(),
                    Some("second.png")
                );
                assert_eq!(stored.image_regions[1].scene, "A second scene");
                assert_rect(
                    composition.text_regions[1].rect,
                    RegionRect {
                        x: 0.07,
                        y: 0.64,
                        width: 0.26,
                        height: 0.2,
                    },
                );
                assert_rect(
                    stored.text_regions[1].rect,
                    RegionRect {
                        x: 0.63,
                        y: 0.56108,
                        width: 0.335,
                        height: 0.34884,
                    },
                );
                assert_eq!(
                    state
                        .page_region_text("body", &composition.text_regions[1], None)
                        .unwrap(),
                    "第二段"
                );
            }
        }
        assert!(state.validate_page_compositions().is_ok());
        assert_eq!(state.visible_images[2], "body.png");
        assert!(state.trashed_images.is_empty());
    }

    #[test]
    fn native_diagonal_covers_preserve_all_rows_and_reserve_the_author_region() {
        let mut state = book();
        let cover = state.storyboard.as_ref().unwrap().page_ids[0].clone();
        state
            .set_page_layout(&cover, PageLayoutPreset::Grid)
            .unwrap();
        state
            .apply_page_region_edits(
                &cover,
                None,
                &[edit(
                    json!({"id":"image-4","kind":"image","action":"remove"}),
                )],
            )
            .unwrap();
        state
            .set_page_layout(&cover, PageLayoutPreset::DiagonalDown)
            .unwrap();
        let composition = state.page_composition(&cover, None).unwrap();
        let captions = composition
            .text_regions
            .iter()
            .filter(|region| region.role.is_none())
            .collect::<Vec<_>>();
        let author = composition
            .text_regions
            .iter()
            .find(|region| region.role == Some(PageTextRole::Author))
            .unwrap();
        assert_eq!(composition.image_regions.len(), 3);
        assert_eq!(captions.len(), 4);
        assert_eq!(
            composition
                .image_regions
                .iter()
                .map(|region| region.rect.x)
                .collect::<Vec<_>>(),
            [0.035, 0.405, 0.035]
        );
        assert_eq!(
            captions
                .iter()
                .map(|region| region.rect.x)
                .collect::<Vec<_>>(),
            [0.63, 0.035, 0.63, 0.035]
        );
        for (image, caption) in composition.image_regions.iter().zip(&captions) {
            assert!((image.rect.height - 0.20475).abs() < 1e-12);
            assert!((caption.rect.y - image.rect.y - image.rect.height * 0.12).abs() < 1e-12);
        }
        assert!(captions[3].rect.y + captions[3].rect.height < 0.89);
        assert!(author.rect.y > 0.89);
        assert_eq!(state.page_region_text(&cover, author, None).unwrap(), "林");
        assert!(state.validate_page_compositions().is_ok());
    }

    #[test]
    fn native_composition_preserves_legacy_sources_and_projects_independent_regions() {
        let mut state = book();
        let legacy = state.page_composition("body", None).unwrap();
        assert!(!state.has_page_composition("body"));
        assert_eq!(legacy.image_regions[0].fit, PageImageFit::Contain);
        assert_eq!(legacy.image_regions[0].source.as_deref(), Some("body.png"));
        assert!(legacy.text_regions[0].legacy_layout);
        state
            .set_page_layout("body", PageLayoutPreset::Columns)
            .unwrap();
        let split = state.page_composition("body", None).unwrap();
        assert_eq!(
            split.image_regions[0].rect,
            RegionRect {
                x: 0.0,
                y: 0.0,
                width: 0.495,
                height: 1.0
            }
        );
        assert_eq!(
            split.image_regions[1].rect,
            RegionRect {
                x: 0.505,
                y: 0.0,
                width: 0.495,
                height: 1.0
            }
        );
        assert_eq!(split.image_regions[1].id, "image-2");
        assert_eq!(split.text_regions[1].id, "text-2");
        state.apply_page_region_edits("body", None, &[
            edit(json!({"id":"text-2","kind":"text","action":"update","text":"第二段","style":{"font_size":30}})),
            edit(json!({"id":"image-2","kind":"image","action":"update","scene":"Second scene","adjustments":{"brightness":20}})),
            edit(json!({"id":"image-2","kind":"image","action":"update","adjustments":{"scale":1.3}})),
        ]).unwrap();
        state
            .adopt_page_region_artwork("body", "image-2", "other.png", None)
            .unwrap();
        assert_eq!(state.visible_images[2], "body.png");
        let composition = state.page_composition("body", None).unwrap();
        assert_eq!(
            composition.image_regions[1].source.as_deref(),
            Some("other.png")
        );
        assert_eq!(
            composition.image_regions[1]
                .adjustments
                .as_ref()
                .unwrap()
                .brightness,
            20.0
        );
        assert_eq!(
            composition.image_regions[1]
                .adjustments
                .as_ref()
                .unwrap()
                .scale,
            1.3
        );
        assert_eq!(
            state
                .page_region_text("body", &composition.text_regions[1], None)
                .unwrap(),
            "第二段"
        );
        assert!(state.active_artwork_sources().contains("other.png"));
        state
            .set_page_layout("body", PageLayoutPreset::Single)
            .unwrap();
        assert_eq!(
            state.page_composition("body", None).unwrap().preset,
            Some(PageLayoutPreset::Free)
        );
        assert!(state.validate_page_compositions().is_ok());
    }

    #[test]
    fn native_region_edit_batches_reject_invalid_geometry_and_retired_ids_atomically() {
        let mut state = book();
        state
            .set_page_layout("body", PageLayoutPreset::Rows)
            .unwrap();
        let before = serde_json::to_value(&state).unwrap();
        let invalid = state.apply_page_region_edits(
            "body",
            None,
            &[
                edit(json!({"id":"image-1","kind":"image","action":"update","scene":"Changed"})),
                edit(json!({"id":"image-2","kind":"image","action":"update","rect":{"x":0.99}})),
            ],
        );
        assert_eq!(invalid.unwrap_err(), "INVALID_REGION_RECT");
        assert_eq!(serde_json::to_value(&state).unwrap(), before);
        state
            .apply_page_region_edits(
                "body",
                None,
                &[edit(
                    json!({"id":"image-2","kind":"image","action":"remove"}),
                )],
            )
            .unwrap();
        state
            .set_page_layout("body", PageLayoutPreset::Columns)
            .unwrap();
        assert_eq!(
            state.page_composition("body", None).unwrap().image_regions[1].id,
            "image-3"
        );
        assert_eq!(
            state
                .adopt_page_region_artwork("body", "image-2", "stale.png", None)
                .unwrap_err(),
            "REGION_NOT_FOUND"
        );
    }

    #[test]
    fn native_secondary_slots_are_bilingual_and_legacy_fallback_is_shared_across_editions() {
        let mut state = book();
        state.language_mut(None).unwrap().script += "\n[1.4]\n额外";
        let composition = state.page_composition("body", None).unwrap();
        assert!(state.requires_page_composition("body"));
        assert_eq!(composition.text_regions[1].slot, 4);
        assert_eq!(
            state
                .page_region_text("body", &composition.text_regions[1], None)
                .unwrap(),
            "额外"
        );
        assert!(story_has_title("[扉页.2]\nSupplement"));
        assert_eq!(
            story_region_text("[Title.2]\nTitle\n[1.2]\nSecond", 2, 2),
            Some("Second")
        );
        assert!(!valid_story_region_tag("Author.2"));
        assert!(valid_story_region_tag("Cover.2"));
        assert_eq!(
            story_region_text(
                &clear_region_text("[Title.2]\nTitle\n[1.2]\nSecond", 1, 2),
                2,
                2
            ),
            Some("Second")
        );
        state
            .apply_page_region_edits(
                "body",
                None,
                &[edit(json!({"id":"text-4","kind":"text","action":"remove"}))],
            )
            .unwrap();
        assert_eq!(
            story_region_text(state.story_script(None).unwrap(), 2, 4),
            None
        );
        assert!(state
            .page_composition("body", None)
            .unwrap()
            .text_regions
            .iter()
            .all(|region| region.slot != 4));
    }
}
