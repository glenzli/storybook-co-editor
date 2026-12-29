use crate::codex_image_edit::{
    read_pinned_illustration_bytes, restyle_artwork_bytes, style_fit_snapshot_reference,
    valid_image_filename, valid_refined_scene, IllustrationCandidateTarget,
};
use crate::project_model::ProjectState;
use crate::storyboard_assets::{project_page_ids, validate_attachment_names};
use crate::storyboard_chat::valid_direction;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::Path;

pub(crate) const RESTYLE_INVALID: &str = "ILLUSTRATION_RESTYLE_REQUEST_INVALID";
pub(crate) const MAX_RESTYLE_STYLE_UNITS: usize = 4_000;
const MAX_ART_DIRECTION_UNITS: usize = 8_000;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum RestyleDimension {
    Structure,
    Style,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum StyleSource {
    Project,
    Attachments,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RestyleSettings {
    style_source: StyleSource,
    style_attachment_filenames: Option<Vec<String>>,
    max_attempts: u8,
}

impl RestyleSettings {
    pub(crate) fn validate(&self) -> Result<(), String> {
        if !(1..=5).contains(&self.max_attempts) {
            return Err(RESTYLE_INVALID.into());
        }
        match (
            self.style_source,
            self.style_attachment_filenames.as_deref(),
        ) {
            (StyleSource::Project, None) => Ok(()),
            (StyleSource::Attachments, Some(files)) if !files.is_empty() => {
                validate_attachment_names(files)
            }
            _ => Err(RESTYLE_INVALID.into()),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RestylePlan {
    pub(crate) generation_scene: String,
    pub(crate) style_direction: String,
    asset_digest: String,
}

impl RestylePlan {
    pub(crate) fn new(
        generation_scene: String,
        style_direction: String,
        assets: &str,
    ) -> Option<Self> {
        let asset_digest = plan_digest(assets, &generation_scene, &style_direction);
        let plan = Self {
            generation_scene,
            style_direction,
            asset_digest,
        };
        plan.is_valid().then_some(plan)
    }

    pub(crate) fn is_valid(&self) -> bool {
        valid_refined_scene(&self.generation_scene)
            && !self.style_direction.trim().is_empty()
            && valid_direction(&self.style_direction, MAX_RESTYLE_STYLE_UNITS)
            && self.asset_digest.len() == 64
            && self
                .asset_digest
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    }

    pub(crate) fn verify_assets(&self, assets: &str) -> Result<(), String> {
        if self.is_valid()
            && self.asset_digest
                == plan_digest(assets, &self.generation_scene, &self.style_direction)
        {
            Ok(())
        } else {
            Err("ILLUSTRATION_RESTYLE_PLAN_CHANGED".into())
        }
    }

    pub(crate) fn digest(&self) -> &str {
        &self.asset_digest
    }
}

fn plan_digest(assets: &str, scene: &str, style: &str) -> String {
    content_digest(json!([assets, scene, style]).to_string().as_bytes())
}

fn content_digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub(crate) struct RestyleSources {
    pub(crate) original: Option<String>,
    pub(crate) draft: Option<String>,
    pub(crate) project_style: String,
    pub(crate) style_references: Vec<String>,
    pub(crate) artwork_basis: String,
    pub(crate) asset_digest: String,
    pub(crate) characters: Vec<Value>,
}

pub(crate) fn scoped_artwork(
    state: &ProjectState,
    target: IllustrationCandidateTarget<'_>,
) -> Result<Option<String>, String> {
    state.story_script(Some(target.language))?;
    let ids = project_page_ids(state);
    let index = ids
        .iter()
        .position(|id| id == target.page_id)
        .ok_or("PAGE_NOT_FOUND")?;
    if let Some(region_id) = target.region_id {
        return Ok(state
            .page_composition(target.page_id, Some(target.language))
            .and_then(|composition| {
                composition
                    .image_regions
                    .into_iter()
                    .find(|region| region.id == region_id)
            })
            .ok_or("REGION_NOT_FOUND")?
            .source);
    }
    if state.requires_page_composition(target.page_id) {
        return Err("PAGE_REGION_TARGET_REQUIRED".into());
    }
    Ok(state.visible_images.get(index).cloned())
}

pub(crate) fn resolve_restyle_sources(
    workspace: &Path,
    state: &ProjectState,
    target: IllustrationCandidateTarget<'_>,
    settings: &RestyleSettings,
    expected_revision: &str,
    original: Option<&str>,
    draft: Option<&str>,
) -> Result<RestyleSources, String> {
    settings.validate()?;
    if state.last_modified != expected_revision {
        return Err("STALE_PROJECT_STATE".into());
    }
    if !std::fs::symlink_metadata(workspace).is_ok_and(|metadata| metadata.is_dir()) {
        return Err("PROJECT_CHANGED".into());
    }
    let approved = scoped_artwork(state, target)?.filter(|source| valid_image_filename(source));
    if original.is_some_and(|name| approved.as_deref() != Some(name)) {
        return Err("ILLUSTRATION_REVIEW_SOURCE_CHANGED".into());
    }
    let baseline = target.baseline(state);
    if approved.is_none() && draft.is_none() && baseline.is_none() {
        return Err("ILLUSTRATION_RESTYLE_SOURCE_MISSING".into());
    }

    let board = state.storyboard.as_ref();
    let (style, references) = match settings.style_source {
        StyleSource::Project => board
            .map(|board| (board.style.trim(), board.effective_style_references()))
            .unwrap_or_default(),
        StyleSource::Attachments => (
            "",
            settings
                .style_attachment_filenames
                .clone()
                .unwrap_or_default(),
        ),
    };
    validate_attachment_names(&references)?;
    if style.is_empty() && references.is_empty() {
        return Err("ILLUSTRATION_RESTYLE_STYLE_MISSING".into());
    }
    if !valid_direction(style, MAX_ART_DIRECTION_UNITS) {
        return Err(RESTYLE_INVALID.into());
    }

    let original_digest = approved
        .as_deref()
        .map(|name| {
            restyle_artwork_bytes(workspace, name, None).map(|bytes| content_digest(&bytes))
        })
        .transpose()?;
    let draft_digest = draft
        .map(|name| {
            restyle_artwork_bytes(workspace, name, Some(target)).map(|bytes| content_digest(&bytes))
        })
        .transpose()?;
    let pinned_digest = baseline
        .map(|baseline| {
            read_pinned_illustration_bytes(workspace, baseline).map(|bytes| content_digest(&bytes))
        })
        .transpose()?;
    let mut style_assets = Vec::with_capacity(references.len());
    for name in &references {
        let digest = content_digest(&style_fit_snapshot_reference(workspace, name)?);
        let is_character_image = board.is_some_and(|board| {
            board
                .characters
                .iter()
                .any(|card| card.reference.as_deref() == Some(name.as_str()))
        });
        if original_digest.as_deref() == Some(digest.as_str())
            || draft_digest.as_deref() == Some(digest.as_str())
            || is_character_image
        {
            return Err("ILLUSTRATION_RESTYLE_STYLE_CONFLICT".into());
        }
        style_assets.push((name, digest));
    }

    let artwork_basis = target.artwork_basis(state)?;
    let mut identity = json!({
        "workspace": workspace.file_name(), "artworkBasis": artwork_basis,
        "page": target.page_id, "region": target.region_id, "language": target.language,
        "original": approved, "originalDigest": original_digest, "draft": draft, "draftDigest": draft_digest,
        "styleSource": settings.style_source, "projectStyle": style, "styleAssets": style_assets,
    });
    if let Some(baseline) = baseline {
        identity["pinnedBaseline"] = json!({
            "digest": pinned_digest, "acceptedChanges": baseline.accepted_changes,
            "acceptedRestyle": baseline.accepted_restyle,
        });
    }
    let characters = board
        .into_iter()
        .flat_map(|board| &board.characters)
        .map(|card| json!({ "name": card.name, "description": card.description }))
        .collect();
    Ok(RestyleSources {
        original: approved,
        draft: draft.map(str::to_owned),
        project_style: style.to_owned(),
        style_references: references,
        artwork_basis,
        asset_digest: content_digest(identity.to_string().as_bytes()),
        characters,
    })
}
