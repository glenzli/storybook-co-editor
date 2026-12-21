//! The editor's transport-independent tool catalog. Both Codex DynamicToolSpec
//! and local MCP expose these same sparse arguments and use this parser.
use crate::storyboard_assets::is_reference_filename;
use crate::storyboard_chat::valid_editor_page_edit;
use crate::storyboard_jobs::valid_id;
use serde_json::{json, Value};

const INVALID: &str = "STUDIO_TOOL_ARGUMENTS_INVALID";
const MAX_ARGUMENT_BYTES: usize = 1_536_000;
const PAGE_ID_PATTERN: &str = "^[A-Za-z0-9_-]{1,96}$";
const REGION_ID_PATTERN: &str = "^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$";
const COLOR_PATTERN: &str = "^#[0-9A-Fa-f]{6}$";
const REFERENCE_PATTERN: &str = "^style-ref-[0-9a-f]{64}\\.(png|jpg|webp|gif)$";
const MAX_REFERENCES: usize = 6;

pub(crate) enum EditorToolCall {
    Context {
        page_ids: Option<Vec<String>>,
    },
    PageImages {
        page_ids: Vec<String>,
        rendered: bool,
    },
    RegionImage {
        page_id: String,
        region_id: String,
        candidate_id: Option<String>,
    },
    Manuscript,
    /// Internal typed operation envelope, shared by the native chat plan resolver
    /// and the frontend executor. It is never exposed as a model output schema.
    Plan(Value),
}

fn object(properties: Value, required: &[&str]) -> Value {
    json!({"type":"object","properties":properties,"required":required,"additionalProperties":false})
}

fn text(max: usize, nonempty: bool) -> Value {
    json!({"type":"string","maxLength":max,"minLength":usize::from(nonempty)})
}

fn id() -> Value {
    json!({"type":"string","pattern":PAGE_ID_PATTERN})
}

fn region_id() -> Value {
    json!({"type":"string","pattern":REGION_ID_PATTERN})
}

fn number(min: f64, max: f64) -> Value {
    json!({"type":"number","minimum":min,"maximum":max})
}

fn integer(min: u64, max: u64) -> Value {
    json!({"type":"integer","minimum":min,"maximum":max})
}

fn choice(values: &[&str]) -> Value {
    json!({"type":"string","enum":values})
}

fn nullable(schema: Value) -> Value {
    json!({"anyOf":[schema,{"type":"null"}]})
}

fn array(items: Value, min: usize, max: usize, unique: bool) -> Value {
    json!({"type":"array","items":items,"minItems":min,"maxItems":max,"uniqueItems":unique})
}

fn page_ids(min: usize, max: usize) -> Value {
    array(id(), min, max, true)
}

pub(crate) fn attachment_filenames_schema() -> Value {
    array(
        json!({"type":"string","pattern":REFERENCE_PATTERN}),
        0,
        MAX_REFERENCES,
        true,
    )
}

fn target_schema() -> Value {
    json!({"anyOf":[
        object(json!({"kind":choice(&["page","character"]),"id":id()}), &["kind","id"]),
        object(json!({"kind":choice(&["region"]),"pageId":id(),"id":region_id()}), &["kind","pageId","id"]),
        object(json!({"kind":choice(&["style","script"])}), &["kind"])
    ]})
}

fn region_rect_schema() -> Value {
    object(
        json!({"x":number(0.0,1.0),"y":number(0.0,1.0),
        "width":number(0.01,1.0),"height":number(0.01,1.0)}),
        &[],
    )
}

fn region_edit_schema() -> Value {
    let signed = number(-100.0, 100.0);
    let color = json!({"type":"string","pattern":COLOR_PATTERN});
    let adjustments = object(
        json!({
            "offset_x":signed,"offset_y":signed,"scale":number(0.1,3.0),
            "bg_color":{"anyOf":[color,choice(&["transparent"])]},
            "remove_bg_color":color,"remove_white_bg":number(0.0,100.0),
            "brightness":signed,"exposure":signed,"temperature":signed,"highlights":signed,
            "shadows":signed,"contrast":signed,"saturate":signed,"tint":signed
        }),
        &[],
    );
    let style = object(
        json!({
            "font_family":text(128,true),"font_size":number(8.0,100.0),
            "font_weight":{"type":"integer","enum":[300,400,700]},"line_height":number(1.0,2.2),
            "text_color":color,"text_align":choice(&["left","center","right"]),
            "readability_mode":choice(&["none","outline","halo","wash","panel"]),
            "readability_strength":number(0.0,100.0),"max_width_percent":number(30.0,96.0)
        }),
        &[],
    );
    object(
        json!({
            "id":region_id(),"kind":choice(&["image","text"]),"action":choice(&["create","update","remove"]),
            "name":text(120,true),"rect":region_rect_schema(),"language_rect":region_rect_schema(),
            "clear_language_rect":{"type":"boolean","enum":[true]},"scene":text(4000,false),
            "fit":choice(&["cover","contain"]),"adjustments":adjustments,"text":text(8000,false),
            "style":style,"role":choice(&["author"]),"slot":integer(0,9_007_199_254_740_991)
        }),
        &["id", "kind", "action"],
    )
}

pub(crate) fn valid_region_id(value: &str) -> bool {
    crate::project_model::valid_page_region_id(value)
}

fn valid_rect_patch(rect: &Value, complete: bool) -> bool {
    rect.as_object()
        .is_some_and(|fields| !fields.is_empty() && (!complete || fields.len() == 4))
        && [("x", "width"), ("y", "height")]
            .iter()
            .all(|(start, length)| {
                rect[*start]
                    .as_f64()
                    .zip(rect[*length].as_f64())
                    .is_none_or(|(start, length)| start + length <= 1.0 + 1e-9)
            })
}

pub(crate) fn valid_region_edit(edit: &Value) -> bool {
    if validate_schema(&region_edit_schema(), edit, "$").is_err() {
        return false;
    }
    let Some(fields) = edit.as_object() else {
        return false;
    };
    if edit["action"] == "remove" {
        return fields.len() == 3;
    }
    let create = edit["action"] == "create";
    if create && (!edit["name"].is_string() || !valid_rect_patch(&edit["rect"], true))
        || !create
            && (fields.len() == 3 || fields.contains_key("slot") || fields.contains_key("role"))
        || (fields.contains_key("language_rect") && fields.contains_key("clear_language_rect"))
        || ["rect", "language_rect"].iter().any(|key| {
            fields
                .get(*key)
                .is_some_and(|value| !valid_rect_patch(value, false))
        })
        || ["adjustments", "style"].iter().any(|key| {
            fields
                .get(*key)
                .is_some_and(|value| value.as_object().is_none_or(|fields| fields.is_empty()))
        })
    {
        return false;
    }
    if edit["kind"] == "image" {
        return ![
            "language_rect",
            "clear_language_rect",
            "text",
            "style",
            "role",
            "slot",
        ]
        .iter()
        .any(|key| fields.contains_key(*key));
    }
    !["scene", "fit", "adjustments"]
        .iter()
        .any(|key| fields.contains_key(*key))
        && (if edit["role"] == "author" {
            edit["slot"].as_u64().is_none_or(|slot| slot == 0)
        } else {
            edit["slot"] != 0
        })
        && (!create
            || edit["role"] == "author"
            || edit["style"]["font_size"]
                .as_f64()
                .is_none_or(|size| size >= 12.0))
        && edit["text"]
            .as_str()
            .is_none_or(crate::storyboard_chat::valid_script_page_text)
}

fn page_changes_schema() -> Value {
    let color = json!({"type":"string","pattern":COLOR_PATTERN});
    let strength = number(0.0, 100.0);
    let signed = number(-100.0, 100.0);
    object(
        json!({
            "text":text(8000,false), "scene":text(4000,true),
            "textLayer":choice(&["main","author"]), "typographyScope":choice(&["page","bodyDefault"]),
            "fontFamily":text(128,true), "fontSize":number(8.0,100.0),
            "fontWeight":{"type":"integer","enum":[300,400,700]}, "lineHeight":number(1.0,2.2),
            "offsetX":number(-16384.0,16384.0), "offsetY":number(-16384.0,16384.0),
            "color":color, "alignment":choice(&["left","center","right"]),
            "readability":choice(&["none","outline","halo","wash","panel"]),
            "strength":strength, "maxWidth":number(30.0,96.0),
            "outlineStrength":strength, "haloStrength":strength, "backdropTint":color,
            "backdropFeather":strength, "scale":number(0.1,3.0),
            "imageOffsetX":signed,"imageOffsetY":signed,"brightness":signed,"exposure":signed,
            "highlights":signed,"shadows":signed,"contrast":signed,"saturation":signed,
            "temperature":signed,"tint":signed,
            "canvasColor":{"anyOf":[color,choice(&["transparent"])]},
            "removeColor":color,"removeStrength":strength,"resetImage":{"type":"boolean","enum":[true]}
        }),
        &[],
    )
}

fn spec(name: &str, description: &str, input_schema: Value) -> Value {
    json!({"type":"function","name":name,"description":description,"inputSchema":input_schema})
}

/// Flat FunctionDynamicToolSpec, as accepted by Codex App Server thread/start.
pub(crate) fn tool_specs() -> Vec<Value> {
    let page = object(
        json!({"text":text(8000,false),"scene":text(4000,true)}),
        &["text", "scene"],
    );
    let crop = object(
        json!({"left":integer(0,1000),"top":integer(0,1000),"right":integer(0,1000),"bottom":integer(0,1000)}),
        &["left", "top", "right", "bottom"],
    );
    let card = object(
        json!({"name":text(80,true),"description":text(1000,false),"existingCharacterId":nullable(id()),"box":nullable(crop)}),
        &["name", "description"],
    );
    let option = json!({"anyOf":[
        object(json!({"kind":choice(&["answer"]),"label":text(120,true),"answer":text(4000,true),"target":{"type":"null"}}), &["kind","label","answer"]),
        object(json!({"kind":choice(&["target"]),"label":text(120,true),"answer":text(4000,true),"target":target_schema()}), &["kind","label","answer","target"])
    ]});
    vec![
        spec("get_editor_context", "Read the current book, selected page and region, stable page IDs, and each page's regions (stable ID, kind, name, normalized geometry, text or scene, fit, artwork source and style). Includes language, character cards, fonts and pending candidate IDs with page/region scope. All actual pages including print-only pages are editable. Omit pageIds or pass an empty array for the whole context. Use these IDs for later tools.", object(json!({"pageIds":page_ids(0,122)}), &[])),
        spec("get_page_images", "Read up to six specified page images. rendered=true gives the complete composited editor preview with every image and text region. The default false reads original artwork only on legacy single-picture pages. For a composed page use rendered=true or get_region_image for one specific original. Any actual page can be previewed, including blank or print-only pages. Current revisions and exact page IDs only.", object(json!({"pageIds":page_ids(1,MAX_REFERENCES),"rendered":{"type":"boolean","default":false}}), &["pageIds"])),
        spec("get_region_image", "Read the actual original artwork of one exact image region, or the unadopted review candidate if candidateId is supplied. Copy the page ID, region ID and optional current candidate ID from editor context. The returned image is independent of other page regions and their text.", object(json!({"pageId":id(),"regionId":region_id(),"candidateId":id()}), &["pageId","regionId"])),
        spec("get_manuscript", "Read the saved manuscript when required for the user's current task. An attached manuscript may already be in conversation context.", object(json!({}), &[])),
        spec("edit_pages", concat!(
            "Change existing pages in one undoable batch using stable page IDs. Each changes object is sparse: omit untouched fields. ",
            "Use text for reader text (including the separate title page), scene for storyboard direction alone, and reversible fields for typography/image filters. All actual pages, including a print-only or blank back cover, are editable regardless of their electronic-export flags. ",
            "Author typography uses textLayer=author on the cover; default main. Use edit_cover for the cover title/byline wording. ",
            "typographyScope=bodyDefault changes shared body fontFamily, fontSize, fontWeight or lineHeight; page overrides take precedence. ",
            "Choose an available fontFamily/weight from context. Text offsets are canvas pixels (+X right, +Y down); image offsets are percent. ",
            "Font size main 12–100, author 8–100. Colors use #RRGGBB; canvasColor may be transparent. resetImage=true is exclusive of other image adjustments. ",
            "Use edit_page_regions for region-specific geometry, typography, image filters and secondary captions in composed pages. Use generate_page for a creative single-picture page revision and generate_region for a picture in a composed page."
        ), object(json!({"edits":array(object(json!({"pageId":id(),"changes":page_changes_schema()}), &["pageId","changes"]),1,120,false)}), &["edits"])),
        spec("edit_cover", "Change the reader-facing book title on the cover and/or author byline independently, without changing pagination or publication metadata. Use edit_pages for the separate title page. Supply only the fields to update; empty string clears a field.", object(json!({"cover":text(8000,false),"author":text(8000,false)}), &[])),
        spec("paginate", "Propose ordered body pages for review, with separate reader text and complete independent illustration scene. Include cover title and author. Omit title to preserve the existing title page and its text, or leave a book without one unchanged. Supply a string (including empty) to explicitly retain or create a title page. Supply null only when explicitly requested to remove or omit it. The editor assigns actual body page IDs when the proposal is adopted.", object(json!({"cover":text(8000,false),"author":text(8000,false),"title":nullable(text(8000,false)),"pages":array(page,1,120,false)}), &["cover","author","pages"])),
        spec("set_page_layout", "Set the composition preset on an actual page. columns and rows provide two panels, grid provides four. diagonal-down starts with an upper-left illustration and a lower-right illustration, while diagonal-up mirrors them. Both diagonal presets alternate rectangular illustrations and opposite captions from top to bottom. free retains custom geometry, and single preserves existing regions and content. Initial presets assign deterministic region IDs image-1, image-2 and text-1, text-2, etc. Existing IDs are preserved and removed IDs are never reused. The receipt includes the projected regions so later calls in this turn may address them. Use edit_page_regions for individual changes.", object(json!({"pageId":id(),"preset":choice(&["single","columns","rows","grid","diagonal-down","diagonal-up","free"])}), &["pageId","preset"])),
        spec("edit_page_regions", "Create, update, or remove explicit image/text regions on one actual page. Geometry in rect uses page-relative fractions x,y,width,height, top-left origin; create requires name and all four coordinates, update is sparse. language_rect or clear_language_rect=true changes geometry only in the active text edition. All art and default geometry are shared across editions. Image fields: scene, fit, adjustments. Text fields: text, style with snake_case font_size/font_family/text_align etc; optional slot on creation, otherwise assigned; role=author uses cover byline slot zero. Remove affects only the exact region (including its text slot in editions); omit all other fields. The returned projected regions can be referenced by generate_region in the same turn.", object(json!({"pageId":id(),"edits":array(region_edit_schema(),1,64,false)}), &["pageId","edits"])),
        spec("generate_page", "Request one illustration for an actual single-picture legacy page, including blank cover, title, or print-only back cover. Use generate_region for composed pages. Use its exact stable page ID. Include a complete proposed scene when changing the visual narrative and instructions for artwork. To refine an unadopted candidate, use its exact candidateId from current context for this page. The editor stages the image and scene for review by default. review=false may only be used for an initial missing illustration when immediate adoption is requested.", object(json!({"pageId":id(),"scene":text(4000,true),"instructions":text(8000,false),"candidateId":id(),"review":{"type":"boolean","default":true}}), &["pageId"])),
        spec("generate_region", "Stage creation/refinement of one independent image region, using its exact pageId and regionId. Regions created earlier in this same turn are valid. Explicitly requested distinct image regions on the same page may each be generated with separate calls; generation remains independent and each is normally reviewed. Optional scene is the complete candidate direction and is adopted only with the artwork; instructions are the requested visual changes. candidateId picks an exact current review candidate for this same region. review=false only for a missing illustration and immediate adoption requested.", object(json!({"pageId":id(),"regionId":region_id(),"scene":text(4000,true),"instructions":text(8000,false),"candidateId":id(),"review":{"type":"boolean","default":true}}), &["pageId","regionId"])),
        spec("edit_character", "Update the description of an existing reusable character card by stable character ID, preserving compatible identity details.", object(json!({"characterId":id(),"description":text(1000,false)}), &["characterId","description"])),
        spec("generate_character", "Request a standalone single-view or front-side-back character reference for review. Use the exact existing character ID and stored name for an existing card; omit existingCharacterId for a new character. Include the name, established description and latest visual instructions.", object(json!({"name":text(80,true),"description":text(1000,false),"existingCharacterId":nullable(id()),"instructions":text(8000,true),"layout":choice(&["single","front-side-back"])}), &["name","instructions"])),
        spec("extract_characters", "Save depicted characters from one illustrated page as reusable cards. Use exact existing IDs/names for matching cards. Before supplying crop boxes, read that page image. Coordinates are integers 0–1000 over the full delivered image; original artwork takes precedence if both original and rendered versions were read. Omit unreliable boxes.", object(json!({"pageId":id(),"cards":array(card,1,16,false)}), &["pageId","cards"])),
        spec("set_style", "Set the complete reusable book-wide textual art direction, preserving compatible existing style details. Empty text clears the style.", object(json!({"style":text(8000,false)}), &["style"])),
        spec("save_style_references", "Save selected one-time attachment filenames or illustrated body page IDs (including print-only body pages) as reusable book-style references. Select one to six total. Optional style replaces textual art direction in the same edit.", object(json!({"pageIds":page_ids(0,MAX_REFERENCES),"attachmentFilenames":attachment_filenames_schema(),"style":text(8000,false)}), &[])),
        spec("generate_style", "Request a standalone sample of the desired art style for review. Select zero to six reference attachment filenames or illustrated body page IDs, including print-only body pages. Optional proposedStyle is the complete book-wide text style to adopt with the sample.", object(json!({"description":text(8000,true),"instructions":text(8000,true),"pageIds":page_ids(0,MAX_REFERENCES),"attachmentFilenames":attachment_filenames_schema(),"proposedStyle":nullable(text(8000,true))}), &["description","instructions"])),
        spec("show_target", "Navigate to an existing page, exact region, character card, book style or script without editing its content.", object(json!({"target":target_schema()}), &["target"])),
        spec("ask_user", "Ask a concise question when the current task needs the editor's choice, information or confirmation. Use two to four distinct response options, or omit options for a free answer. A target option pins its exact existing editor target on continuation. The answer is a complete natural-language follow-up.", object(json!({"question":text(1000,true),"options":array(option,0,4,false)}), &["question"])),
    ]
}

pub(crate) fn is_read_tool(name: &str) -> bool {
    matches!(
        name,
        "get_editor_context" | "get_page_images" | "get_region_image" | "get_manuscript"
    )
}

// Validate the precise schema subset used by the catalog. A field path and
// bounded reason help the model correct rejected arguments without echoing values.
fn argument_error(path: &str, reason: &str) -> String {
    format!("{INVALID}|{path}|{reason}")
}

fn member_path(parent: &str, member: &str) -> String {
    let safe = if member.len() <= 64
        && member
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        member
    } else {
        "<unknown>"
    };
    format!("{parent}.{safe}")
}

fn validate_schema(schema: &Value, value: &Value, path: &str) -> Result<(), String> {
    let error = |reason| argument_error(path, reason);
    if let Some(alternatives) = schema["anyOf"].as_array() {
        if alternatives
            .iter()
            .any(|schema| validate_schema(schema, value, path).is_ok())
        {
            return Ok(());
        }
        return Err(error("INVALID_ALTERNATIVE"));
    }
    if schema["enum"]
        .as_array()
        .is_some_and(|values| !values.contains(value))
    {
        return Err(error("VALUE_NOT_ALLOWED"));
    }
    let in_range = |number: f64| {
        schema["minimum"].as_f64().is_none_or(|min| number >= min)
            && schema["maximum"].as_f64().is_none_or(|max| number <= max)
    };
    let length_valid = |key_min: &str, key_max: &str, len: usize| {
        schema[key_min].as_u64().is_none_or(|min| len as u64 >= min)
            && schema[key_max].as_u64().is_none_or(|max| len as u64 <= max)
    };
    match schema["type"].as_str() {
        Some("object") => {
            let fields = value.as_object().ok_or_else(|| error("EXPECTED_OBJECT"))?;
            let required = schema["required"]
                .as_array()
                .ok_or_else(|| error("INVALID_SCHEMA"))?;
            for key in required {
                let key = key.as_str().ok_or_else(|| error("INVALID_SCHEMA"))?;
                if !fields.contains_key(key) {
                    return Err(argument_error(&member_path(path, key), "REQUIRED_FIELD"));
                }
            }
            for (key, value) in fields {
                let child = member_path(path, key);
                let schema = schema["properties"]
                    .get(key)
                    .ok_or_else(|| argument_error(&child, "UNKNOWN_FIELD"))?;
                validate_schema(schema, value, &child)?;
            }
        }
        Some("array") => {
            let items = value.as_array().ok_or_else(|| error("EXPECTED_ARRAY"))?;
            if !length_valid("minItems", "maxItems", items.len()) {
                return Err(error("ARRAY_LENGTH_OUT_OF_RANGE"));
            }
            for (index, item) in items.iter().enumerate() {
                let child = format!("{path}[{index}]");
                if schema["uniqueItems"] == true && items[..index].contains(item) {
                    return Err(argument_error(&child, "DUPLICATE_ITEM"));
                }
                validate_schema(&schema["items"], item, &child)?;
            }
        }
        Some("string") => {
            let text = value.as_str().ok_or_else(|| error("EXPECTED_STRING"))?;
            if text.contains('\0') {
                return Err(error("INVALID_CONTROL_CHARACTER"));
            }
            if !length_valid("minLength", "maxLength", text.encode_utf16().count()) {
                return Err(error("STRING_LENGTH_OUT_OF_RANGE"));
            }
            if schema["minLength"].as_u64().unwrap_or(0) > 0 && text.trim().is_empty() {
                return Err(error("EMPTY_TEXT"));
            }
            let valid_pattern = match schema["pattern"].as_str() {
                None => true,
                Some(PAGE_ID_PATTERN) => valid_id(text, 96),
                Some(REGION_ID_PATTERN) => valid_region_id(text),
                Some(REFERENCE_PATTERN) => is_reference_filename(text),
                Some(COLOR_PATTERN) => text.strip_prefix('#').is_some_and(|digits| {
                    digits.len() == 6 && digits.bytes().all(|digit| digit.is_ascii_hexdigit())
                }),
                Some(_) => false,
            };
            if !valid_pattern {
                return Err(error("INVALID_FORMAT"));
            }
        }
        Some("number") | Some("integer") => {
            let number = if schema["type"] == "integer" {
                value
                    .as_i64()
                    .map(|number| number as f64)
                    .ok_or_else(|| error("EXPECTED_INTEGER"))?
            } else {
                value.as_f64().ok_or_else(|| error("EXPECTED_NUMBER"))?
            };
            if !in_range(number) {
                return Err(error("OUT_OF_RANGE"));
            }
        }
        Some("boolean") if value.is_boolean() => {}
        Some("null") if value.is_null() => {}
        Some("boolean") => return Err(error("EXPECTED_BOOLEAN")),
        Some("null") => return Err(error("EXPECTED_NULL")),
        _ => return Err(error("INVALID_SCHEMA")),
    }
    Ok(())
}

fn strings(value: &Value) -> Vec<String> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

fn plan_actions(actions: Vec<Value>) -> EditorToolCall {
    EditorToolCall::Plan(json!({"actions":actions}))
}

fn plan_field(key: &str, value: Value) -> EditorToolCall {
    let mut plan = json!({"actions":[]});
    plan[key] = value;
    EditorToolCall::Plan(plan)
}

fn references(args: &Value, allow_empty: bool) -> Result<Value, String> {
    let pages = strings(&args["pageIds"]);
    let files = strings(&args["attachmentFilenames"]);
    if !(usize::from(!allow_empty)..=MAX_REFERENCES).contains(&(pages.len() + files.len())) {
        return Err(argument_error("$", "REFERENCE_COUNT_OUT_OF_RANGE"));
    }
    Ok(json!({"pageIds":pages,"attachmentFilenames":files}))
}

/// Parse the model/client's sparse tool arguments using the catalog schema,
/// then translate to the editor's existing typed operations. No user prose is matched.
pub(crate) fn parse_tool_call(name: &str, args: &Value) -> Result<EditorToolCall, String> {
    if serde_json::to_vec(args).map_or(true, |encoded| encoded.len() > MAX_ARGUMENT_BYTES) {
        return Err(argument_error("$", "ARGUMENT_SIZE_LIMIT"));
    }
    let specification = tool_specs()
        .into_iter()
        .find(|tool| tool["name"] == name)
        .ok_or("STUDIO_TOOL_UNKNOWN")?;
    validate_schema(&specification["inputSchema"], args, "$")?;
    let call = match name {
        "get_editor_context" => EditorToolCall::Context {
            page_ids: args
                .get("pageIds")
                .map(strings)
                .filter(|ids| !ids.is_empty()),
        },
        "get_page_images" => EditorToolCall::PageImages {
            page_ids: strings(&args["pageIds"]),
            rendered: args["rendered"].as_bool().unwrap_or(false),
        },
        "get_region_image" => EditorToolCall::RegionImage {
            page_id: args["pageId"].as_str().ok_or(INVALID)?.to_owned(),
            region_id: args["regionId"].as_str().ok_or(INVALID)?.to_owned(),
            candidate_id: args["candidateId"].as_str().map(str::to_owned),
        },
        "get_manuscript" => EditorToolCall::Manuscript,
        "edit_pages" => {
            let actions = args["edits"]
                .as_array()
                .ok_or(INVALID)?
                .iter()
                .enumerate()
                .map(|(index, edit)| {
                    let path = format!("$.edits[{index}].changes");
                    let mut fields = edit["changes"].as_object().ok_or(INVALID)?.clone();
                    if !fields
                        .keys()
                        .any(|key| !matches!(key.as_str(), "textLayer" | "typographyScope"))
                    {
                        return Err(argument_error(&path, "MISSING_CHANGE"));
                    }
                    if fields.get("textLayer").and_then(Value::as_str) != Some("author")
                        && fields
                            .get("fontSize")
                            .and_then(Value::as_f64)
                            .is_some_and(|size| size < 12.0)
                    {
                        return Err(argument_error(
                            &member_path(&path, "fontSize"),
                            "OUT_OF_RANGE",
                        ));
                    }
                    fields.insert("type".to_owned(), json!("edit"));
                    fields.insert("pageId".to_owned(), edit["pageId"].clone());
                    let action = Value::Object(fields);
                    if !valid_editor_page_edit(&action, None) {
                        return Err(argument_error(&path, "INVALID_PAGE_CHANGE"));
                    }
                    Ok(action)
                })
                .collect::<Result<Vec<_>, String>>()?;
            plan_actions(actions)
        }
        "edit_cover" => {
            if args.get("cover").is_none() && args.get("author").is_none() {
                return Err(argument_error("$", "MISSING_CHANGE"));
            }
            let mut action = json!({"type":"editScript","edits":[]});
            for key in ["cover", "author"] {
                if let Some(value) = args.get(key) {
                    action[key] = value.clone();
                }
            }
            plan_actions(vec![action])
        }
        "paginate" => {
            let mut action = json!({"type":"paginate","cover":args["cover"],"author":args["author"],"pages":args["pages"]});
            // Omission keeps the existing title page; explicit null requests
            // removal. The shared context resolver fills the omitted field.
            if let Some(title) = args.get("title") {
                action["title"] = title.clone();
            }
            plan_actions(vec![action])
        }
        "set_page_layout" => plan_actions(vec![
            json!({"type":"layout","pageId":args["pageId"],"preset":args["preset"]}),
        ]),
        "edit_page_regions" => {
            let edits = args["edits"].as_array().ok_or(INVALID)?;
            for (index, edit) in edits.iter().enumerate() {
                if !valid_region_edit(edit) {
                    return Err(argument_error(
                        &format!("$.edits[{index}]"),
                        "INVALID_REGION_CHANGE",
                    ));
                }
            }
            plan_actions(vec![
                json!({"type":"regions","pageId":args["pageId"],"edits":edits}),
            ])
        }
        "generate_page" => {
            let mut actions = Vec::new();
            if let Some(scene) = args.get("scene") {
                actions.push(json!({"type":"edit","pageId":args["pageId"],"scene":scene}));
            }
            let review = args["review"].as_bool().unwrap_or(true);
            let mut illustrate = json!({"type":"illustrate","pageId":args["pageId"],"instructions":args["instructions"].as_str().unwrap_or(""),"review":review});
            if let Some(candidate) = args.get("candidateId") {
                if !review {
                    return Err(argument_error("$.review", "CANDIDATE_REQUIRES_REVIEW"));
                }
                illustrate["candidateId"] = candidate.clone();
            }
            actions.push(illustrate);
            plan_actions(actions)
        }
        "generate_region" => {
            let review = args["review"].as_bool().unwrap_or(true);
            let mut illustrate = json!({"type":"illustrate","pageId":args["pageId"],"regionId":args["regionId"],
                "instructions":args["instructions"].as_str().unwrap_or(""),"review":review});
            if let Some(scene) = args.get("scene") {
                illustrate["scene"] = scene.clone();
            }
            if let Some(candidate) = args.get("candidateId") {
                if !review {
                    return Err(argument_error("$.review", "CANDIDATE_REQUIRES_REVIEW"));
                }
                illustrate["candidateId"] = candidate.clone();
            }
            plan_actions(vec![illustrate])
        }
        "edit_character" => plan_actions(vec![
            json!({"type":"editCharacter","characterId":args["characterId"],"description":args["description"]}),
        ]),
        "generate_character" => plan_field(
            "characterDesign",
            json!({"name":args["name"],"description":args["description"].as_str().unwrap_or(""),"existingCharacterId":args["existingCharacterId"],"instructions":args["instructions"],"layout":args["layout"].as_str().unwrap_or("single")}),
        ),
        "extract_characters" => {
            let mut cards = args["cards"].as_array().ok_or(INVALID)?.clone();
            for (index, card) in cards.iter_mut().enumerate() {
                let fields = card.as_object_mut().ok_or(INVALID)?;
                fields.entry("existingCharacterId").or_insert(Value::Null);
                let crop = fields.entry("box").or_insert(Value::Null);
                if !crop.is_null()
                    && (crop["left"].as_u64() >= crop["right"].as_u64()
                        || crop["top"].as_u64() >= crop["bottom"].as_u64())
                {
                    return Err(argument_error(
                        &format!("$.cards[{index}].box"),
                        "INVALID_CROP",
                    ));
                }
            }
            plan_field(
                "characterExtraction",
                json!({"pageId":args["pageId"],"cards":cards}),
            )
        }
        "set_style" => plan_actions(vec![json!({"type":"style","style":args["style"]})]),
        "save_style_references" => {
            let mut actions = Vec::new();
            if let Some(style) = args.get("style") {
                actions.push(json!({"type":"style","style":style}));
            }
            EditorToolCall::Plan(
                json!({"actions":actions,"styleReferences":references(args,false)?}),
            )
        }
        "generate_style" => plan_field(
            "styleDesign",
            json!({"description":args["description"],"instructions":args["instructions"],"references":references(args,true)?,"proposedStyle":args["proposedStyle"]}),
        ),
        "show_target" => {
            if args["target"]["kind"] == "page" {
                plan_actions(vec![json!({"type":"select","pageId":args["target"]["id"]})])
            } else if args["target"]["kind"] == "region" {
                plan_actions(vec![
                    json!({"type":"select","pageId":args["target"]["pageId"],"regionId":args["target"]["id"]}),
                ])
            } else {
                plan_field("revealTarget", args["target"].clone())
            }
        }
        "ask_user" => {
            let mut options = args["options"].as_array().cloned().unwrap_or_default();
            if !matches!(options.len(), 0 | 2..=4) {
                return Err(argument_error("$.options", "ARRAY_LENGTH_OUT_OF_RANGE"));
            }
            for option in &mut options {
                option
                    .as_object_mut()
                    .ok_or(INVALID)?
                    .entry("target")
                    .or_insert(Value::Null);
            }
            EditorToolCall::Plan(
                json!({"actions":[],"reply":args["question"],"clarification":{"question":args["question"],"options":options}}),
            )
        }
        _ => return Err("STUDIO_TOOL_UNKNOWN".to_string()),
    };
    Ok(call)
}

/// The historical MCP batch shape is a transport alias for the same catalog.
/// Apply identical validation and review semantics to each supported operation.
pub(crate) fn parse_legacy_batch(actions: &[Value]) -> Result<Value, String> {
    if actions.is_empty()
        || actions.len() > 120
        || serde_json::to_vec(actions).map_or(true, |encoded| encoded.len() > MAX_ARGUMENT_BYTES)
    {
        return Err("STUDIO_INVALID_BATCH".to_string());
    }
    let mut normalized = Vec::new();
    for action in actions {
        let mut fields = action.as_object().ok_or("STUDIO_INVALID_BATCH")?.clone();
        let kind = fields.remove("type").ok_or("STUDIO_INVALID_BATCH")?;
        let (name, args) = match kind.as_str() {
            Some("edit") => {
                let page_id = fields.remove("pageId").ok_or("STUDIO_INVALID_BATCH")?;
                (
                    "edit_pages",
                    json!({"edits":[{"pageId":page_id,"changes":fields}]}),
                )
            }
            Some("paginate") => ("paginate", Value::Object(fields)),
            Some("style") => ("set_style", Value::Object(fields)),
            Some("layout") => ("set_page_layout", Value::Object(fields)),
            Some("regions") => ("edit_page_regions", Value::Object(fields)),
            Some("illustrate") if fields.contains_key("regionId") => {
                ("generate_region", Value::Object(fields))
            }
            Some("illustrate") => ("generate_page", Value::Object(fields)),
            Some("select")
                if fields.len() == 1 || fields.len() == 2 && fields.contains_key("regionId") =>
            {
                let page_id = fields.remove("pageId").ok_or("STUDIO_INVALID_BATCH")?;
                let target = if let Some(region_id) = fields.remove("regionId") {
                    json!({"kind":"region","pageId":page_id,"id":region_id})
                } else {
                    json!({"kind":"page","id":page_id})
                };
                ("show_target", json!({"target":target}))
            }
            _ => return Err("STUDIO_INVALID_BATCH".to_string()),
        };
        let EditorToolCall::Plan(plan) = parse_tool_call(name, &args)? else {
            return Err("STUDIO_INVALID_BATCH".to_string());
        };
        normalized.extend(
            plan["actions"]
                .as_array()
                .ok_or("STUDIO_INVALID_BATCH")?
                .iter()
                .cloned(),
        );
    }
    let drawings: Vec<_> = normalized
        .iter()
        .filter(|action| action["type"] == "illustrate")
        .collect();
    let mut seen_regions = std::collections::HashSet::new();
    if drawings.len() > 1
        && drawings.iter().any(|action| {
            action["pageId"] != drawings[0]["pageId"]
                || action["regionId"]
                    .as_str()
                    .is_none_or(|id| !seen_regions.insert(id))
        })
    {
        return Err("STUDIO_SINGLE_PAGE_ILLUSTRATION_REQUIRED".to_string());
    }
    Ok(json!({"actions":normalized}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn plan(name: &str, args: Value) -> Value {
        match parse_tool_call(name, &args).unwrap() {
            EditorToolCall::Plan(plan) => plan,
            _ => panic!("expected a typed plan from {name}"),
        }
    }

    #[test]
    fn direct_tool_specs_are_unique_function_catalog_entries_with_sparse_inputs() {
        let specs = tool_specs();
        let names: HashSet<_> = specs
            .iter()
            .map(|tool| tool["name"].as_str().unwrap())
            .collect();
        assert_eq!(names.len(), specs.len());
        assert_eq!(
            names,
            [
                "get_editor_context",
                "get_page_images",
                "get_region_image",
                "get_manuscript",
                "edit_pages",
                "edit_cover",
                "paginate",
                "set_page_layout",
                "edit_page_regions",
                "generate_page",
                "generate_region",
                "edit_character",
                "generate_character",
                "extract_characters",
                "set_style",
                "save_style_references",
                "generate_style",
                "show_target",
                "ask_user"
            ]
            .into_iter()
            .collect()
        );
        for tool in &specs {
            assert_eq!(tool["type"], "function");
            assert_eq!(tool["inputSchema"]["type"], "object");
            assert_eq!(tool["inputSchema"]["additionalProperties"], false);
        }
        let edit = specs
            .iter()
            .find(|tool| tool["name"] == "edit_pages")
            .unwrap();
        let changes = &edit["inputSchema"]["properties"]["edits"]["items"]["properties"]["changes"];
        assert_eq!(changes["required"], json!([]));
        assert_eq!(changes["properties"]["fontSize"]["type"], "number");
    }

    #[test]
    fn canonical_read_arguments_use_exact_ids_and_default_to_original_artwork() {
        for args in [json!({}), json!({"pageIds":[]})] {
            assert!(matches!(
                parse_tool_call("get_editor_context", &args),
                Ok(EditorToolCall::Context { page_ids: None })
            ));
        }
        assert!(
            matches!(parse_tool_call("get_editor_context", &json!({"pageIds":["page-2"]})), Ok(EditorToolCall::Context {page_ids:Some(ids)}) if ids == ["page-2"])
        );
        assert!(parse_tool_call("get_page_images", &json!({"pageIds":[]})).is_err());
        assert!(
            matches!(parse_tool_call("get_page_images", &json!({"pageIds":["cover","page-2"]})), Ok(EditorToolCall::PageImages {page_ids,rendered:false}) if page_ids == ["cover","page-2"])
        );
        assert!(matches!(
            parse_tool_call(
                "get_page_images",
                &json!({"pageIds":["cover"],"rendered":true})
            ),
            Ok(EditorToolCall::PageImages { rendered: true, .. })
        ));
        assert!(matches!(
            parse_tool_call("get_manuscript", &json!({})),
            Ok(EditorToolCall::Manuscript)
        ));
    }

    #[test]
    fn sparse_edits_cover_and_illustration_preserve_exact_supplied_fields() {
        let edits = json!({"edits":[{"pageId":"p1","changes":{"text":"New caption","fontSize":24}},{"pageId":"p2","changes":{"scene":"A blue fox.","brightness":-12}}]});
        assert_eq!(
            plan("edit_pages", edits),
            json!({"actions":[{"type":"edit","pageId":"p1","text":"New caption","fontSize":24},{"type":"edit","pageId":"p2","scene":"A blue fox.","brightness":-12}]})
        );
        assert_eq!(
            plan("edit_cover", json!({"author":""})),
            json!({"actions":[{"type":"editScript","edits":[],"author":""}]})
        );
        assert_eq!(
            plan("generate_page", json!({"pageId":"p1"})),
            json!({"actions":[{"type":"illustrate","pageId":"p1","instructions":"","review":true}]})
        );
        assert_eq!(
            plan(
                "generate_page",
                json!({"pageId":"p1","scene":"A blue fox.","instructions":"A softer palette.","candidateId":"candidate-2"})
            ),
            json!({"actions":[{"type":"edit","pageId":"p1","scene":"A blue fox."},{"type":"illustrate","pageId":"p1","instructions":"A softer palette.","review":true,"candidateId":"candidate-2"}]})
        );
        let without_title =
            json!({"cover":"Fox","author":"A","pages":[{"text":"Once...","scene":"A forest."}]});
        assert!(plan("paginate", without_title.clone())["actions"][0]
            .get("title")
            .is_none());
        let mut explicit = without_title;
        explicit["title"] = Value::Null;
        assert_eq!(
            plan("paginate", explicit.clone())["actions"][0].get("title"),
            Some(&Value::Null)
        );
        explicit["title"] = json!("");
        assert_eq!(plan("paginate", explicit)["actions"][0]["title"], "");
    }

    #[test]
    fn diagonal_layout_tools_accept_both_wire_presets_and_reject_ambiguous_values() {
        for preset in ["diagonal-down", "diagonal-up"] {
            let layout = plan("set_page_layout", json!({"pageId":"p1","preset":preset}));
            assert_eq!(
                layout,
                json!({"actions":[{"type":"layout","pageId":"p1","preset":preset}]})
            );
            assert_eq!(
                parse_legacy_batch(layout["actions"].as_array().unwrap()).unwrap(),
                layout
            );
        }
        assert!(parse_tool_call(
            "set_page_layout",
            &json!({"pageId":"p1","preset":"diagonal"})
        )
        .is_err());
    }

    #[test]
    fn composition_tools_use_exact_sparse_region_arguments_and_legacy_batch_adapter() {
        let layout = json!({"pageId":"p1","preset":"columns"});
        let edits = json!({"pageId":"p1","edits":[
            {"id":"image-2","kind":"image","action":"update","scene":"A cottage","rect":{"width":0.4},"fit":"contain"},
            {"id":"text-2","kind":"text","action":"update","text":"Quiet.","style":{"font_size":24,"text_align":"center"}}
        ]});
        let first = json!({"pageId":"p1","regionId":"image-1","instructions":"Draw the trees."});
        let second = json!({"pageId":"p1","regionId":"image-2","scene":"A brighter cottage","candidateId":"candidate-2","instructions":"Change the sky."});
        let actions = vec![
            plan("set_page_layout", layout)["actions"][0].clone(),
            plan("edit_page_regions", edits)["actions"][0].clone(),
            plan("generate_region", first)["actions"][0].clone(),
            plan("generate_region", second)["actions"][0].clone(),
        ];
        assert_eq!(
            actions[0],
            json!({"type":"layout","pageId":"p1","preset":"columns"})
        );
        assert_eq!(
            actions[3],
            json!({"type":"illustrate","pageId":"p1","regionId":"image-2",
            "scene":"A brighter cottage","candidateId":"candidate-2","instructions":"Change the sky.","review":true})
        );
        assert_eq!(
            parse_legacy_batch(&actions).unwrap(),
            json!({"actions":actions})
        );
        assert!(
            matches!(parse_tool_call("get_region_image", &json!({"pageId":"p1","regionId":"image-2","candidateId":"c2"})),
            Ok(EditorToolCall::RegionImage { page_id, region_id, candidate_id }) if page_id=="p1" && region_id=="image-2" && candidate_id.as_deref()==Some("c2"))
        );
        assert_eq!(
            plan(
                "show_target",
                json!({"target":{"kind":"region","pageId":"p1","id":"image-2"}})
            ),
            json!({"actions":[{"type":"select","pageId":"p1","regionId":"image-2"}]})
        );
        for args in [
            json!({"pageId":"p1","edits":[{"id":"../asset","kind":"image","action":"create","name":"A","rect":{"x":0,"y":0,"width":0.5,"height":0.5}}]}),
            json!({"pageId":"p1","edits":[{"id":"image-1","kind":"image","action":"update","rect":{"x":0.8,"width":0.4}}]}),
            json!({"pageId":"p1","edits":[{"id":"image-1","kind":"image","action":"remove","scene":"No"}]}),
            json!({"pageId":"p1","edits":[{"id":"image-1","kind":"image","action":"update","source":"secret.png"}]}),
            json!({"pageId":"p1","edits":[{"id":"text-2","kind":"text","action":"update","text":"[1.3]\nAn injected slot"}]}),
        ] {
            assert!(
                parse_tool_call("edit_page_regions", &args).is_err(),
                "{args}"
            );
        }
        assert!(parse_tool_call(
            "generate_region",
            &json!({"pageId":"p1","regionId":"image-2","candidateId":"c2","review":false})
        )
        .is_err());
        let mut cross_page = actions.clone();
        cross_page[3]["pageId"] = json!("p2");
        assert!(parse_legacy_batch(&cross_page).is_err());
    }

    #[test]
    fn canonical_character_style_navigation_and_clarification_use_existing_plan_contracts() {
        assert_eq!(
            plan(
                "edit_character",
                json!({"characterId":"fox","description":"Blue scarf"})
            ),
            json!({"actions":[{"type":"editCharacter","characterId":"fox","description":"Blue scarf"}]})
        );
        assert_eq!(
            plan(
                "generate_character",
                json!({"name":"Fox","instructions":"Show the entire figure."})
            ),
            json!({"actions":[],"characterDesign":{"name":"Fox","description":"","existingCharacterId":null,"instructions":"Show the entire figure.","layout":"single"}})
        );
        let extraction = plan(
            "extract_characters",
            json!({"pageId":"p1","cards":[{"name":"Fox","description":"Blue scarf"}]}),
        );
        assert_eq!(
            extraction["characterExtraction"]["cards"][0],
            json!({"name":"Fox","description":"Blue scarf","existingCharacterId":null,"box":null})
        );
        assert_eq!(
            plan("set_style", json!({"style":"Ink"})),
            json!({"actions":[{"type":"style","style":"Ink"}]})
        );
        assert_eq!(
            plan(
                "save_style_references",
                json!({"pageIds":["p2"],"style":"Ink"})
            ),
            json!({"actions":[{"type":"style","style":"Ink"}],"styleReferences":{"pageIds":["p2"],"attachmentFilenames":[]}})
        );
        assert_eq!(
            plan(
                "generate_style",
                json!({"description":"Ink","instructions":"An ink sample."})
            ),
            json!({"actions":[],"styleDesign":{"description":"Ink","instructions":"An ink sample.","references":{"pageIds":[],"attachmentFilenames":[]},"proposedStyle":null}})
        );
        assert_eq!(
            plan("show_target", json!({"target":{"kind":"page","id":"p2"}})),
            json!({"actions":[{"type":"select","pageId":"p2"}]})
        );
        assert_eq!(
            plan("show_target", json!({"target":{"kind":"style"}})),
            json!({"actions":[],"revealTarget":{"kind":"style"}})
        );
        assert_eq!(
            plan("ask_user", json!({"question":"Which color?"})),
            json!({"actions":[],"reply":"Which color?","clarification":{"question":"Which color?","options":[]}})
        );
        let choice = plan(
            "ask_user",
            json!({"question":"Which page?","options":[{"kind":"target","label":"Page one","answer":"Use page one.","target":{"kind":"page","id":"p1"}},{"kind":"answer","label":"Other","answer":"Use a different page."}]}),
        );
        assert_eq!(choice["clarification"]["options"][1]["target"], Value::Null);
    }

    #[test]
    fn malformed_unknown_or_incompatible_tool_fields_are_rejected() {
        let file = format!("style-ref-{}.png", "a".repeat(64));
        for (name, args) in [
            ("unknown", json!({})),
            ("get_editor_context", json!({"pageIds":["../private"]})),
            ("get_page_images", json!({"pageIds":["p1","p1"]})),
            ("get_page_images", json!({"pageIds":["p1"],"rendered":null})),
            ("get_manuscript", json!({"path":"/tmp/private"})),
            (
                "edit_pages",
                json!({"edits":[{"pageId":"p1","changes":{}}]}),
            ),
            (
                "edit_pages",
                json!({"edits":[{"pageId":"p1","changes":{"textLayer":"main"}}]}),
            ),
            (
                "edit_pages",
                json!({"edits":[{"pageId":"p1","changes":{"fontSize":8}}]}),
            ),
            (
                "edit_pages",
                json!({"edits":[{"pageId":"p1","changes":{"brightness":101}}]}),
            ),
            (
                "edit_pages",
                json!({"edits":[{"pageId":"p1","changes":{"resetImage":true,"exposure":1}}]}),
            ),
            (
                "edit_pages",
                json!({"edits":[{"pageId":"p1","changes":{"fontFamily":null}}]}),
            ),
            (
                "edit_pages",
                json!({"edits":[{"pageId":"p1","changes":{"script":"bad"}}]}),
            ),
            ("edit_cover", json!({})),
            (
                "generate_page",
                json!({"pageId":"p1","candidateId":"c1","review":false}),
            ),
            ("generate_page", json!({"pageId":"p1","scene":" "})),
            (
                "extract_characters",
                json!({"pageId":"p1","cards":[{"name":"Fox","description":"X","box":{"left":90,"top":0,"right":20,"bottom":100}}]}),
            ),
            ("save_style_references", json!({})),
            (
                "save_style_references",
                json!({"pageIds":["p1","p2","p3","p4","p5","p6"],"attachmentFilenames":[file]}),
            ),
            ("show_target", json!({"target":{"kind":"style","id":"p1"}})),
            (
                "ask_user",
                json!({"question":"Which?","options":[{"kind":"answer","label":"A","answer":"A"}]}),
            ),
            (
                "ask_user",
                json!({"question":"Which?","options":[{"kind":"target","label":"A","answer":"A"},{"kind":"answer","label":"B","answer":"B"}]}),
            ),
        ] {
            assert!(parse_tool_call(name, &args).is_err(), "{name}: {args}");
        }
        let error = parse_tool_call(
            "edit_pages",
            &json!({"edits":[{"pageId":"p1","changes":{"fontSize":7}}]}),
        );
        assert_eq!(
            error.err().unwrap(),
            "STUDIO_TOOL_ARGUMENTS_INVALID|$.edits[0].changes.fontSize|OUT_OF_RANGE"
        );
        let error = parse_tool_call(
            "edit_pages",
            &json!({"edits":[{"pageId":"p1","changes":{"fontSize":8}}]}),
        );
        assert_eq!(
            error.err().unwrap(),
            "STUDIO_TOOL_ARGUMENTS_INVALID|$.edits[0].changes.fontSize|OUT_OF_RANGE"
        );
    }

    #[test]
    fn legacy_mcp_batch_is_a_canonical_adapter_and_rejects_multi_image_work() {
        let actions = vec![
            json!({"type":"edit","pageId":"p1","scene":"A fox."}),
            json!({"type":"illustrate","pageId":"p1","instructions":"A fox."}),
        ];
        let canonical_edit = plan(
            "edit_pages",
            json!({"edits":[{"pageId":"p1","changes":{"scene":"A fox."}}]}),
        );
        let canonical_draw = plan(
            "generate_page",
            json!({"pageId":"p1","instructions":"A fox."}),
        );
        assert_eq!(
            parse_legacy_batch(&actions).unwrap(),
            json!({"actions":[canonical_edit["actions"][0],canonical_draw["actions"][0]]})
        );
        assert_eq!(
            parse_legacy_batch(&[
                json!({"type":"illustrate","pageId":"p1","instructions":""}),
                json!({"type":"illustrate","pageId":"p2","instructions":""})
            ])
            .unwrap_err(),
            "STUDIO_SINGLE_PAGE_ILLUSTRATION_REQUIRED"
        );
        let paginate = vec![
            json!({"type":"paginate","cover":"A","author":"B","title":null,"pages":[{"text":"C","scene":"D"}]}),
        ];
        assert_eq!(
            parse_legacy_batch(&paginate).unwrap(),
            json!({"actions":paginate})
        );
    }
}
