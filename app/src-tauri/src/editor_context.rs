//! Model-facing projections of the live editor snapshot. The complete snapshot
//! remains local for revision checks and operation validation.
use serde::Deserialize;
use serde_json::{json, Map, Value};

pub(crate) const DEFAULT_FONT_LIMIT: usize = 40;
pub(crate) const MAX_FONT_LIMIT: usize = 100;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum EditorContextPart {
    Text,
    Scene,
    Layout,
    Format,
    Image,
    Style,
    Characters,
    Fonts,
    Draft,
    Candidates,
    Project,
    Index,
    All,
}

impl EditorContextPart {
    pub(crate) const NAMES: &'static [&'static str] = &[
        "text",
        "scene",
        "layout",
        "format",
        "image",
        "style",
        "characters",
        "fonts",
        "draft",
        "candidates",
        "project",
        "index",
        "all",
    ];
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum EditorContextScope {
    #[default]
    Selection,
    Book,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct EditorContextRequest {
    pub(crate) page_ids: Option<Vec<String>>,
    pub(crate) parts: Vec<EditorContextPart>,
    pub(crate) scope: EditorContextScope,
    pub(crate) font_query: Option<String>,
    pub(crate) font_offset: usize,
    pub(crate) font_limit: usize,
    pub(crate) font_page_requested: bool,
}

impl Default for EditorContextRequest {
    fn default() -> Self {
        Self {
            page_ids: None,
            parts: vec![
                EditorContextPart::Text,
                EditorContextPart::Scene,
                EditorContextPart::Index,
            ],
            scope: EditorContextScope::Selection,
            font_query: None,
            font_offset: 0,
            font_limit: DEFAULT_FONT_LIMIT,
            font_page_requested: false,
        }
    }
}

impl EditorContextRequest {
    pub(crate) fn includes(&self, part: EditorContextPart) -> bool {
        self.parts.contains(&EditorContextPart::All) || self.parts.contains(&part)
    }

    fn reads_pages(&self) -> bool {
        use EditorContextPart::*;
        [Text, Scene, Layout, Format, Image]
            .iter()
            .any(|part| self.includes(*part))
    }
}

const PAGE_IDENTITY: &[&str] = &[
    "id",
    "index",
    "role",
    "number",
    "hasImage",
    "printOnly",
    "hideText",
    "composed",
];
const EDITOR_IDENTITY: &[&str] = &[
    "workspaceId",
    "lastModified",
    "language",
    "selectedPageId",
    "selectedRegionId",
    "canvasWidth",
    "canvasHeight",
    "canPaginate",
    "storedManuscriptAvailable",
];

fn copy_fields(source: &Value, output: &mut Map<String, Value>, keys: &[&str]) {
    for key in keys {
        if let Some(value) = source.get(*key) {
            output.insert((*key).to_string(), value.clone());
        }
    }
}

fn selected_fields(source: &Value, keys: &[&str]) -> Map<String, Value> {
    let mut fields = Map::new();
    copy_fields(source, &mut fields, keys);
    fields
}

fn annotate_page(page: &Value, result: &mut Map<String, Value>) {
    // Every actual page is editable, independent of its export settings.
    result.insert("editable".into(), json!(true));
    result.insert(
        "isBackCover".into(),
        json!(page["isBackCover"].as_bool().unwrap_or(false)),
    );
}

fn page_identity(page: &Value) -> Map<String, Value> {
    let mut fields = selected_fields(page, PAGE_IDENTITY);
    annotate_page(page, &mut fields);
    fields
}

fn distinct_region_content(page: &Value, region: &Value, request: &EditorContextRequest) -> bool {
    use EditorContextPart::*;
    (request.includes(Text)
        && region.get("text").is_some()
        && region.get("text") != page.get("text"))
        || (request.includes(Scene)
            && region.get("scene").is_some()
            && region.get("scene") != page.get("scene"))
}

fn region_projection(
    page: &Value,
    region: &Value,
    request: &EditorContextRequest,
    selected: bool,
) -> Value {
    use EditorContextPart::*;
    let mut fields = selected_fields(
        region,
        &[
            "id",
            "kind",
            "name",
            "role",
            "slot",
            "hasImage",
            "auto_height",
            "legacy_layout",
        ],
    );
    let distinct = page["composed"] == true || selected;
    if request.includes(Text) && (distinct || region.get("text") != page.get("text")) {
        copy_fields(region, &mut fields, &["text"]);
    }
    if request.includes(Scene) && (distinct || region.get("scene") != page.get("scene")) {
        copy_fields(region, &mut fields, &["scene"]);
    }
    if request.includes(Layout) {
        copy_fields(region, &mut fields, &["rect", "fit", "rotation"]);
    }
    if request.includes(Format) {
        copy_fields(region, &mut fields, &["style"]);
    }
    if request.includes(Image) {
        copy_fields(region, &mut fields, &["source", "fit", "adjustments"]);
    }
    Value::Object(fields)
}

fn page_projection(
    page: &Value,
    request: &EditorContextRequest,
    selected_region: Option<&str>,
) -> Result<Value, String> {
    use EditorContextPart::*;
    if request.parts.contains(&All) {
        let mut result = page
            .as_object()
            .ok_or("STORYBOARD_REQUEST_INVALID")?
            .clone();
        annotate_page(page, &mut result);
        return Ok(Value::Object(result));
    }
    let mut fields = page_identity(page);
    if request.includes(Text) {
        copy_fields(page, &mut fields, &["text"]);
    }
    if request.includes(Scene) {
        copy_fields(page, &mut fields, &["scene"]);
    }
    if request.includes(Layout) {
        copy_fields(page, &mut fields, &["layoutPreset", "retiredRegionIds"]);
    }
    if request.includes(Format) {
        copy_fields(page, &mut fields, &["textStyle", "authorTextStyle"]);
    }
    if request.includes(Image) {
        copy_fields(page, &mut fields, &["source", "imageAdjustments"]);
    }
    if let Some(regions) = page["regions"].as_array() {
        let reads_region_details = page["composed"] == true
            || [Layout, Format, Image]
                .iter()
                .any(|part| request.includes(*part));
        let projected: Vec<_> = regions
            .iter()
            .filter_map(|region| {
                let selected = selected_region.is_some_and(|id| region["id"].as_str() == Some(id));
                (reads_region_details || selected || distinct_region_content(page, region, request))
                    .then(|| region_projection(page, region, request, selected))
            })
            .collect();
        if reads_region_details || !projected.is_empty() {
            fields.insert("regions".into(), Value::Array(projected));
        }
    }
    Ok(Value::Object(fields))
}

fn requested_pages<'a>(
    context: &'a Value,
    pages: &'a [Value],
    request: &EditorContextRequest,
) -> Result<Vec<&'a Value>, String> {
    let find_page = |id: &str| {
        pages
            .iter()
            .find(|page| page["id"].as_str() == Some(id))
            .ok_or_else(|| "UNKNOWN_PAGE_ID".to_string())
    };
    if let Some(ids) = request.page_ids.as_ref().filter(|ids| !ids.is_empty()) {
        return ids.iter().map(|id| find_page(id)).collect();
    }
    if request.scope == EditorContextScope::Book {
        return Ok(pages.iter().collect());
    }
    if let Some(id) = context["selectedPageId"].as_str() {
        return Ok(vec![find_page(id)?]);
    }
    Ok(Vec::new())
}

fn character_index(context: &Value) -> Value {
    Value::Array(
        context["characters"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|card| Value::Object(selected_fields(card, &["id", "name"])))
            .collect(),
    )
}

fn candidate_index(candidates: &Value) -> Value {
    let mut result = Map::new();
    for (kind, keys) in [
        (
            "pageIllustrations",
            &[
                "id",
                "pageId",
                "regionId",
                "status",
                "projectRevision",
                "language",
            ][..],
        ),
        (
            "characterDesigns",
            &["id", "name", "existingCharacterId"][..],
        ),
        ("styleDesigns", &["id"][..]),
    ] {
        if let Some(items) = candidates[kind].as_array() {
            result.insert(
                kind.into(),
                Value::Array(
                    items
                        .iter()
                        .map(|candidate| Value::Object(selected_fields(candidate, keys)))
                        .collect(),
                ),
            );
        }
    }
    if let Some(pagination) = candidates
        .get("pagination")
        .filter(|value| value.is_object())
    {
        result.insert(
            "pagination".into(),
            Value::Object(selected_fields(
                pagination,
                &["id", "projectRevision", "stale"],
            )),
        );
    }
    Value::Object(result)
}

fn font_page(
    context: &Value,
    request: &EditorContextRequest,
    fields: &mut Map<String, Value>,
) -> Result<(), String> {
    if !(1..=MAX_FONT_LIMIT).contains(&request.font_limit) {
        return Err("STORYBOARD_REQUEST_INVALID".into());
    }
    let query = request.font_query.as_deref().map(str::to_lowercase);
    let fonts: Vec<_> = context["fontOptions"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|font| {
            query.as_ref().is_none_or(|query| {
                font["family"]
                    .as_str()
                    .is_some_and(|family| family.to_lowercase().contains(query))
            })
        })
        .collect();
    let page: Vec<_> = fonts
        .iter()
        .skip(request.font_offset)
        .take(request.font_limit)
        .copied()
        .collect();
    let next = request.font_offset.saturating_add(page.len());
    fields.insert("fontOptions".into(), json!(page));
    fields.insert(
        "fontPagination".into(),
        json!({
            "offset":request.font_offset,"limit":request.font_limit,"total":fonts.len(),
            "nextOffset":(next < fonts.len()).then_some(next),
        }),
    );
    Ok(())
}

/// Select exactly the requested live editor facts. This function never changes
/// the caller's complete snapshot or the stable IDs inside it.
pub(crate) fn project_editor_context(
    context: &Value,
    request: &EditorContextRequest,
) -> Result<Value, String> {
    use EditorContextPart::*;
    let pages = context["pages"]
        .as_array()
        .ok_or("STORYBOARD_REQUEST_INVALID")?;
    let selected = requested_pages(context, pages, request)?;
    let all = request.parts.contains(&All);
    let mut fields = if all {
        context
            .as_object()
            .ok_or("STORYBOARD_REQUEST_INVALID")?
            .clone()
    } else {
        selected_fields(context, EDITOR_IDENTITY)
    };

    if request.reads_pages() {
        fields.insert(
            "pages".into(),
            Value::Array(
                selected
                    .into_iter()
                    .map(|page| {
                        let selected_region = (page["id"] == context["selectedPageId"])
                            .then(|| context["selectedRegionId"].as_str())
                            .flatten();
                        page_projection(page, request, selected_region)
                    })
                    .collect::<Result<_, _>>()?,
            ),
        );
    }
    if request.parts.contains(&Index) {
        fields.insert(
            "pageIndex".into(),
            Value::Array(
                pages
                    .iter()
                    .map(|page| Value::Object(page_identity(page)))
                    .collect(),
            ),
        );
        fields.insert("characterIndex".into(), character_index(context));
    }
    if request.includes(Text) || request.includes(Project) {
        copy_fields(context, &mut fields, &["coverText", "author"]);
    }
    if request.includes(Format) {
        copy_fields(context, &mut fields, &["bodyDefaultTypography"]);
    }
    if request.includes(Style) {
        copy_fields(context, &mut fields, &["style", "referenceCount"]);
    }
    if request.includes(Characters) {
        copy_fields(context, &mut fields, &["characters"]);
    }
    if request.includes(Draft) {
        copy_fields(context, &mut fields, &["draftStoryboard"]);
    }
    if request.includes(Draft) || request.includes(Project) || request.includes(Index) {
        fields.insert(
            "draftStoryboardAvailable".into(),
            json!(context
                .get("draftStoryboard")
                .is_some_and(|draft| !draft.is_null())),
        );
    }
    if request.includes(Candidates) {
        copy_fields(context, &mut fields, &["pendingCandidates"]);
    } else if request.includes(Index) || request.includes(Draft) {
        if let Some(candidates) = context.get("pendingCandidates") {
            fields.insert("pendingCandidates".into(), candidate_index(candidates));
        }
    }
    if request.includes(Fonts) && (!all || request.font_page_requested) {
        font_page(context, request, &mut fields)?;
    }
    Ok(Value::Object(fields))
}

#[cfg(test)]
mod tests {
    use super::*;
    use EditorContextPart::*;

    fn editor() -> Value {
        let fonts: Vec<_> = (0..45)
            .map(|index| json!({"family":format!("Font {index:02}"),"weights":[400,700]}))
            .collect();
        let regions = vec![
            json!({"id":"image-a","kind":"image","name":"Top","scene":"Forest","source":"a.png","hasImage":true,"fit":"cover","rect":{"x":0.0,"y":0.0,"width":0.5,"height":0.5},"adjustments":{"brightness":2}}),
            json!({"id":"image-b","kind":"image","name":"Bottom","scene":"Moon","source":"b.png","hasImage":true,"fit":"contain","rect":{"x":0.5,"y":0.5,"width":0.5,"height":0.5},"adjustments":{"contrast":8}}),
            json!({"id":"text-a","kind":"text","name":"Caption one","slot":1,"text":"Reader caption","rotation":42.5,"rect":{"x":0.5,"y":0.0,"width":0.5,"height":0.5},"style":{"font_family":"Font 03","font_size":24}}),
            json!({"id":"text-b","kind":"text","name":"Caption two","slot":2,"text":"Second independent caption","rect":{"x":0.0,"y":0.5,"width":0.5,"height":0.5},"style":{"font_family":"Font 02","font_size":18}}),
        ];
        let legacy_regions = vec![
            json!({"id":"legacy-image","kind":"image","name":"Image","scene":"Last scene","hasImage":false,"fit":"cover","rect":{"x":0,"y":0,"width":1,"height":1}}),
            json!({"id":"legacy-text","kind":"text","name":"Text","slot":1,"text":"Last caption","style":{"font_size":20},"rect":{"x":0,"y":0,"width":1,"height":1}}),
        ];
        let pages = vec![
            json!({"id":"cover","index":0,"role":"cover","number":null,"text":"故事","scene":"Book cover","hasImage":true,"printOnly":false,"composed":false}),
            json!({"id":"p2","index":1,"role":"body","number":1,"text":"Reader caption","scene":"Main scene","hasImage":true,"printOnly":false,"composed":true,"layoutPreset":"diagonal-down","retiredRegionIds":["old"],"textStyle":{"fontFamily":"Font 03","fontSize":24},"imageAdjustments":{"brightness":9},"regions":regions}),
            json!({"id":"last","index":2,"role":"body","number":2,"text":"Last caption","scene":"Last scene","hasImage":false,"printOnly":true,"editable":false,"isBackCover":true,"composed":false,"regions":legacy_regions}),
        ];
        let candidates = json!({"pageIllustrations":[{"id":"job1","pageId":"p2","regionId":"image-b","status":"review","projectRevision":"rev-2","language":"zh-CN","candidateImage":"candidate.png","scene":"Candidate scene"}],"characterDesigns":[{"id":"character-job","name":"Fox","filename":"fox.png"}],"styleDesigns":[{"id":"style-job","description":"style draft"}],"pagination":{"id":"draft-id","projectRevision":"rev-2","stale":false}});
        json!({
            "workspaceId":"book","lastModified":"rev-2","language":"zh-CN",
            "selectedPageId":"p2","selectedRegionId":"image-b","canvasWidth":800,"canvasHeight":600,
            "canPaginate":false,"storedManuscriptAvailable":true,
            "coverText":"故事","author":"作者","style":"watercolor","referenceCount":2,
            "characters":[{"id":"fox","name":"狐狸","description":"Blue scarf."}],
            "fontOptions":fonts,"bodyDefaultTypography":{"fontFamily":"Font 01","fontWeight":400},
            "draftStoryboard":{"cover":"Draft","pages":[{"text":"draft caption","scene":"draft scene"}]},
            "pendingCandidates":candidates,"pages":pages
        })
    }

    fn request(parts: &[EditorContextPart]) -> EditorContextRequest {
        EditorContextRequest {
            parts: parts.to_vec(),
            ..Default::default()
        }
    }

    #[test]
    fn default_selection_keeps_exact_composed_content_and_compact_book_index() {
        let source = editor();
        let result = project_editor_context(&source, &EditorContextRequest::default()).unwrap();
        assert_eq!(result["workspaceId"], "book");
        assert_eq!(result["lastModified"], "rev-2");
        assert_eq!(result["selectedRegionId"], "image-b");
        assert_eq!(result["pages"].as_array().unwrap().len(), 1);
        let selected = &result["pages"][0];
        assert_eq!(selected["id"], "p2");
        assert_eq!(selected["text"], "Reader caption");
        assert_eq!(selected["scene"], "Main scene");
        assert_eq!(selected["regions"][1]["id"], "image-b");
        assert_eq!(selected["regions"][1]["scene"], "Moon");
        assert_eq!(selected["regions"][3]["slot"], 2);
        assert_eq!(selected["regions"][3]["text"], "Second independent caption");
        for key in [
            "textStyle",
            "imageAdjustments",
            "layoutPreset",
            "retiredRegionIds",
        ] {
            assert!(selected.get(key).is_none(), "{key}");
        }
        for key in ["rect", "source", "fit", "adjustments", "style"] {
            assert!(selected["regions"][1].get(key).is_none(), "{key}");
        }
        assert_eq!(result["pageIndex"].as_array().unwrap().len(), 3);
        assert_eq!(result["pageIndex"][2]["id"], "last");
        assert_eq!(result["pageIndex"][2]["isBackCover"], true);
        assert_eq!(result["pageIndex"][2]["editable"], true);
        assert!(result["pageIndex"][1].get("text").is_none());
        assert_eq!(
            result["characterIndex"],
            json!([{"id":"fox","name":"狐狸"}])
        );
        assert_eq!(
            result["pendingCandidates"]["pageIllustrations"][0]["id"],
            "job1"
        );
        assert!(result["pendingCandidates"]["pageIllustrations"][0]
            .get("scene")
            .is_none());
        assert_eq!(result["draftStoryboardAvailable"], true);
        for key in [
            "fontOptions",
            "draftStoryboard",
            "bodyDefaultTypography",
            "characters",
            "style",
        ] {
            assert!(result.get(key).is_none(), "{key}");
        }
        assert_eq!(source, editor());
    }

    #[test]
    fn text_scene_book_scope_avoids_legacy_duplicate_and_explicit_ids_override_scope() {
        let source = editor();
        let book = EditorContextRequest {
            scope: EditorContextScope::Book,
            ..request(&[Text, Scene])
        };
        let result = project_editor_context(&source, &book).unwrap();
        assert_eq!(result["pages"].as_array().unwrap().len(), 3);
        assert_eq!(result["pages"][2]["text"], "Last caption");
        assert_eq!(result["pages"][2]["scene"], "Last scene");
        assert!(result["pages"][2].get("regions").is_none());
        assert_eq!(result["pages"][2]["printOnly"], true);
        let exact = EditorContextRequest {
            page_ids: Some(vec!["last".into(), "cover".into()]),
            ..book.clone()
        };
        let result = project_editor_context(&source, &exact).unwrap();
        assert_eq!(result["pages"][0]["id"], "last");
        assert_eq!(result["pages"][1]["id"], "cover");
        assert!(project_editor_context(
            &source,
            &EditorContextRequest {
                page_ids: Some(vec!["missing".into()]),
                ..book
            }
        )
        .is_err());
        let mut selected_legacy = source.clone();
        selected_legacy["selectedPageId"] = json!("last");
        selected_legacy["selectedRegionId"] = json!("legacy-text");
        let result = project_editor_context(&selected_legacy, &request(&[Text])).unwrap();
        assert_eq!(result["pages"][0]["regions"][0]["id"], "legacy-text");
        assert_eq!(result["pages"][0]["regions"][0]["text"], "Last caption");
        selected_legacy["selectedPageId"] = Value::Null;
        let result = project_editor_context(&selected_legacy, &Default::default()).unwrap();
        assert_eq!(result["pages"], json!([]));
        assert_eq!(result["pageIndex"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn layout_format_image_and_global_facets_are_independent() {
        let source = editor();
        let result = project_editor_context(&source, &request(&[Layout, Format, Image])).unwrap();
        let page = &result["pages"][0];
        assert_eq!(page["layoutPreset"], "diagonal-down");
        assert_eq!(page["retiredRegionIds"], json!(["old"]));
        assert_eq!(page["regions"][1]["fit"], "contain");
        assert_eq!(page["regions"][1]["source"], "b.png");
        assert_eq!(page["regions"][1]["rect"]["x"], 0.5);
        assert_eq!(page["regions"][1]["adjustments"]["contrast"], 8);
        assert_eq!(page["regions"][2]["rotation"], 42.5);
        assert_eq!(page["regions"][3]["style"]["font_size"], 18);
        assert_eq!(result["bodyDefaultTypography"]["fontFamily"], "Font 01");
        assert!(page.get("text").is_none());
        assert!(page["regions"][1].get("scene").is_none());
        assert!(page["regions"][3].get("text").is_none());
        let global =
            project_editor_context(&source, &request(&[Characters, Style, Draft, Candidates]))
                .unwrap();
        assert!(global.get("pages").is_none());
        assert_eq!(global["characters"][0]["description"], "Blue scarf.");
        assert_eq!(global["style"], "watercolor");
        assert_eq!(global["draftStoryboard"]["cover"], "Draft");
        assert_eq!(
            global["pendingCandidates"]["pageIllustrations"][0]["candidateImage"],
            "candidate.png"
        );
    }

    #[test]
    fn explicit_all_keeps_complete_legacy_view_and_font_requests_page_only() {
        let source = editor();
        let complete = EditorContextRequest {
            scope: EditorContextScope::Book,
            ..request(&[All])
        };
        let result = project_editor_context(&source, &complete).unwrap();
        assert_eq!(result["fontOptions"], source["fontOptions"]);
        assert!(result.get("fontPagination").is_none());
        assert_eq!(result["draftStoryboard"], source["draftStoryboard"]);
        assert_eq!(result["pages"][1]["regions"], source["pages"][1]["regions"]);
        assert_eq!(result["pendingCandidates"], source["pendingCandidates"]);
        let fonts = EditorContextRequest {
            font_query: Some("fOnT 0".into()),
            font_offset: 2,
            font_limit: 3,
            font_page_requested: true,
            ..request(&[Fonts])
        };
        let page = project_editor_context(&source, &fonts).unwrap();
        assert_eq!(page["fontOptions"].as_array().unwrap().len(), 3);
        assert_eq!(page["fontOptions"][0]["family"], "Font 02");
        assert_eq!(page["fontOptions"][0]["weights"], json!([400, 700]));
        assert_eq!(
            page["fontPagination"],
            json!({"offset":2,"limit":3,"total":10,"nextOffset":5})
        );
        assert!(page.get("pages").is_none());
        let last = project_editor_context(
            &source,
            &EditorContextRequest {
                font_offset: 9,
                ..fonts.clone()
            },
        )
        .unwrap();
        assert_eq!(last["fontOptions"].as_array().unwrap().len(), 1);
        assert_eq!(last["fontPagination"]["nextOffset"], Value::Null);
        let full_paged = project_editor_context(
            &source,
            &EditorContextRequest {
                font_page_requested: true,
                font_limit: 2,
                ..complete
            },
        )
        .unwrap();
        assert_eq!(full_paged["fontOptions"].as_array().unwrap().len(), 2);
        assert_eq!(full_paged["fontPagination"]["total"], 45);
        assert!(project_editor_context(
            &source,
            &EditorContextRequest {
                font_limit: 101,
                ..fonts
            }
        )
        .is_err());
    }
}
