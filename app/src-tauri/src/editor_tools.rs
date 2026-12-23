//! The editor's transport-independent tool catalog. Both Codex DynamicToolSpec
//! and local MCP expose these same sparse arguments and use this parser.
use crate::editor_context::{
    EditorContextPart, EditorContextRequest, EditorContextScope, DEFAULT_FONT_LIMIT, MAX_FONT_LIMIT,
};
use crate::storyboard_assets::{is_reference_filename, MAX_SOURCE_UNITS};
use crate::storyboard_chat::valid_editor_page_edit;
use crate::storyboard_jobs::valid_id;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::OnceLock;

const INVALID: &str = "STUDIO_TOOL_ARGUMENTS_INVALID";
const MAX_ARGUMENT_BYTES: usize = 1_536_000;
const PAGE_ID_PATTERN: &str = "^[A-Za-z0-9_-]{1,96}$";
const REGION_ID_PATTERN: &str = "^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$";
const COLOR_PATTERN: &str = "^#[0-9A-Fa-f]{6}$";
const REFERENCE_PATTERN: &str = "^style-ref-[0-9a-f]{64}\\.(png|jpg|webp|gif)$";
const MAX_REFERENCES: usize = 6;
const DEFAULT_HISTORY_LIMIT: usize = 10;
const MAX_HISTORY_LIMIT: usize = 32;
const DEFAULT_MANUSCRIPT_LIMIT: usize = 8_000;
const MAX_MANUSCRIPT_LIMIT: usize = 20_000;
const MAX_CURSOR: u64 = 9_007_199_254_740_991;

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum EditorHistoryDetail {
    #[default]
    Compact,
    Full,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ManuscriptSource {
    Attached,
    #[default]
    Stored,
}

pub(crate) enum EditorToolCall {
    Context(EditorContextRequest),
    PageImages {
        page_ids: Vec<String>,
        rendered: bool,
    },
    RegionImage {
        page_id: String,
        region_id: String,
        candidate_id: Option<String>,
    },
    Manuscript {
        source: ManuscriptSource,
        offset: usize,
        limit: usize,
    },
    DescribeTools {
        names: Vec<String>,
    },
    History {
        sequences: Option<Vec<u64>>,
        after_sequence: Option<u64>,
        limit: usize,
        detail: EditorHistoryDetail,
    },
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
            "clear_language_rect":{"type":"boolean","enum":[true]},"auto_height":{"type":"boolean"},"scene":text(4000,false),
            "fit":choice(&["cover","contain"]),"adjustments":adjustments,"clear_artwork":{"type":"boolean","enum":[true]},"text":text(8000,false),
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
    if fields.contains_key("clear_artwork") {
        return fields.len() == 4
            && edit["kind"] == "image"
            && edit["action"] == "update"
            && edit["clear_artwork"] == true;
    }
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
            "auto_height",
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
            "clearContent":choice(&["artwork","all"]),
            "hideText":{"type":"boolean"},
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

fn build_full_tool_specs() -> Vec<Value> {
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
        spec("get_editor_context", concat!(
            "Read selected live editor facts by part. Without pageIds the default scope is selection; scope=book selects every actual page. Explicit pageIds override scope. Empty pageIds is equivalent to omitting them. ",
            "Default parts are text and scene, plus compact book page/character index (and candidate IDs) when no exact page IDs are supplied. Text and scene include the independent region IDs and applicable contents of composed pages. ",
            "Use layout for page presets and normalized region geometry; format for text typography and styles; image for artwork facts, fit and adjustments; style for book art direction; characters for complete cards; draft for the current pagination proposal; candidates for pending review details; project for book identity; index for compact book IDs. ",
            "Use fonts for available font families and weights, optionally with fontQuery (case-insensitive substring), fontOffset and fontLimit (default 40, maximum 100). Continue with fontPagination.nextOffset. Supplying font query or paging arguments also requests fonts. ",
            "For complete editor context explicitly use scope=book and parts=[all]; that retains the complete font catalog unless font query or paging arguments are supplied. All actual pages including print-only pages are editable. Use the stable page/region/candidate IDs for later tools."
        ), object(json!({
            "pageIds":page_ids(0,122),"parts":array(choice(EditorContextPart::NAMES),1,EditorContextPart::NAMES.len(),true),
            "scope":{"type":"string","enum":["selection","book"],"default":"selection"},
            "fontQuery":text(128,true),"fontOffset":integer(0,1_000_000),
            "fontLimit":{"type":"integer","minimum":1,"maximum":MAX_FONT_LIMIT,"default":DEFAULT_FONT_LIMIT}
        }), &[])),
        spec("get_page_images", "Read up to six specified page images. rendered=true gives the complete composited editor preview with every image and text region. The default false reads original artwork only on legacy single-picture pages. For a composed page use rendered=true or get_region_image for one specific original. Any actual page can be previewed, including blank or print-only pages. Current revisions and exact page IDs only.", object(json!({"pageIds":page_ids(1,MAX_REFERENCES),"rendered":{"type":"boolean","default":false}}), &["pageIds"])),
        spec("get_region_image", "Read the actual original artwork of one exact image region, or the unadopted review candidate if candidateId is supplied. Copy the page ID, region ID and optional current candidate ID from editor context. The returned image is independent of other page regions and their text.", object(json!({"pageId":id(),"regionId":region_id(),"candidateId":id()}), &["pageId","regionId"])),
        spec("get_manuscript", "Read a segment of the original manuscript when required. source=stored reads the project's saved manuscript (default); source=attached reads the current native turn's attached manuscript if available. Offsets count Unicode scalar characters from zero, default limit 8000 and maximum 20000. The result reports availability, totalChars, manuscript and nextOffset (null at the end). Use nextOffset to continue. An unavailable source has manuscript=null.", object(json!({
            "source":{"type":"string","enum":["attached","stored"],"default":"stored"},
            "offset":integer(0,MAX_SOURCE_UNITS as u64),
            "limit":{"type":"integer","minimum":1,"maximum":MAX_MANUSCRIPT_LIMIT,"default":DEFAULT_MANUSCRIPT_LIMIT}
        }), &[])),
        spec("describe_editor_tools", "Return the complete canonical function definitions, exact schemas, limits and detailed operation rules for the named tools. Supply exact tool names; use this when a compact tool definition lacks a needed detail.", object(json!({"names":array(text(80,true),1,21,true)}), &["names"])),
        spec("get_editor_history", "Read retained native editor conversation exchanges by logical sequence number. Pass explicit sequences to retrieve those exact entries, or afterSequence for ascending entries strictly after that cursor; without either, returns the latest limit entries (default 10, maximum 32). Exact sequences are independent of limit and cannot be combined with afterSequence. detail=compact (default) gives concise exchange facts; detail=full expands the retained original exchange. Missing requested sequences are unavailable. External MCP clients do not have access to this internal thread.", object(json!({
            "sequences":array(integer(1,MAX_CURSOR),1,MAX_HISTORY_LIMIT,true),"afterSequence":integer(0,MAX_CURSOR),
            "limit":{"type":"integer","minimum":1,"maximum":MAX_HISTORY_LIMIT,"default":DEFAULT_HISTORY_LIMIT},
            "detail":{"type":"string","enum":["compact","full"],"default":"compact"}
        }), &[])),
        spec("edit_pages", concat!(
            "Change existing pages in one undoable batch using stable page IDs. Each changes object is sparse: omit untouched fields. ",
            "Use text for reader text (including the separate title page), scene for storyboard direction alone, and reversible fields for typography/image filters. All actual pages, including a print-only or blank back cover, are editable regardless of their electronic-export flags. ",
            "To clear a page, clearContent=artwork removes all artwork while preserving its layout, captions in every edition and scenes; clearContent=all makes an ordinary blank page, clearing artwork, every caption/byline, scenes, region layout and canvas background without deleting the page. Supply clearContent alone in changes. Use edit_page_regions clear_artwork for one image region. ",
            "hideText=true hides all page captions and cover byline visually in every edition; false shows them. It preserves text, artwork, geometry, print-only status and typography; it is page-wide, independent of author or body-default typography scopes. ",
            "Author typography uses textLayer=author on the cover; default main. Use edit_cover for the cover title/byline wording. ",
            "typographyScope=bodyDefault changes shared body fontFamily, fontSize, fontWeight or lineHeight; page overrides take precedence. ",
            "Choose an available fontFamily/weight from context. Text offsets are canvas pixels (+X right, +Y down); image offsets are percent. ",
            "Font size main 12–100, author 8–100. Colors use #RRGGBB; canvasColor may be transparent. resetImage=true is exclusive of other image adjustments. ",
            "Use edit_page_regions for region-specific geometry, typography, image filters and secondary captions in composed pages. Use generate_page for a creative single-picture page revision and generate_region for a picture in a composed page."
        ), object(json!({"edits":array(object(json!({"pageId":id(),"changes":page_changes_schema()}), &["pageId","changes"]),1,120,false)}), &["edits"])),
        spec("edit_cover", "Change the reader-facing book title on the cover and/or author byline independently, without changing pagination or publication metadata. Use edit_pages for the separate title page. Supply only the fields to update; empty string clears a field.", object(json!({"cover":text(8000,false),"author":text(8000,false)}), &[])),
        spec("paginate", "Propose ordered body pages for review, with separate reader text and complete independent illustration scene. Include cover title and author. Omit title to preserve the existing title page and its text, or leave a book without one unchanged. Supply a string (including empty) to explicitly retain or create a title page. Supply null only when explicitly requested to remove or omit it. The editor assigns actual body page IDs when the proposal is adopted.", object(json!({"cover":text(8000,false),"author":text(8000,false),"title":nullable(text(8000,false)),"pages":array(page,1,120,false)}), &["cover","author","pages"])),
        spec("set_page_layout", "Set the composition preset on an actual page. single collapses to one full-page image and one primary caption, keeping a separate cover author region. Optional keepImageRegionId is only valid for single and must identify an existing image region; otherwise the first region with artwork is kept, then the first empty region or a new one. The other image regions are retired; all caption slots are combined in reading order within each edition, retaining the primary caption and retiring extras. single preserves the surviving IDs; removed IDs are never reused. Other presets retain existing content: columns/rows provide two panels, grid four, diagonal-down starts upper-left and diagonal-up mirrors it with opposing captions, and free retains custom geometry. Receipts include the projected regions for subsequent calls. Use edit_page_regions for individual changes.", object(json!({"pageId":id(),"preset":choice(&["single","columns","rows","grid","diagonal-down","diagonal-up","free"]),"keepImageRegionId":region_id()}), &["pageId","preset"])),
        spec("edit_page_regions", "Create, update, or remove explicit image/text regions on one actual page. Geometry in rect uses page-relative fractions x,y,width,height, top-left origin; create requires name and all four coordinates, update is sparse. Rectangles must fit within the page. To clear a region's picture alone use kind=image, action=update, clear_artwork=true; omit all other change fields. Remove deletes the exact region and retires its ID, including its caption in every edition for text; omit other fields. Text create/update only: auto_height=true measures content using the region width and text style; false uses the stored rectangular height. A new explicit text region defaults to auto; absent on an existing explicit region means fixed. Switching legacy placement to auto or fixed uses explicit rect geometry; supply a rect to retain desired placement. language_rect or clear_language_rect=true changes geometry only in the active edition; mutually exclusive. auto_height is shared between editions. Other image fields: scene, fit, adjustments. Text fields: text, style with snake_case font_size/font_family/text_align etc; optional slot on creation, otherwise assigned; role=author uses cover byline slot zero. Updates omit role and slot. Projected regions can be referenced by generate_region in the same turn.", object(json!({"pageId":id(),"edits":array(region_edit_schema(),1,64,false)}), &["pageId","edits"])),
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

fn full_catalog() -> &'static [Value] {
    static CATALOG: OnceLock<Vec<Value>> = OnceLock::new();
    CATALOG.get_or_init(build_full_tool_specs)
}

/// Complete transport-independent definitions. The same catalog validates every
/// tool call and supplies on-demand definitions to the model.
pub(crate) fn full_tool_specs() -> Vec<Value> {
    full_catalog().to_vec()
}

pub(crate) fn compact_schema(schema: &mut Value) {
    let Some(fields) = schema.as_object_mut() else {
        return;
    };
    // Types, alternatives, enum choices, defaults, required members and
    // additionalProperties remain visible. Mechanical bounds are enforced
    // against the full schema when the call arrives.
    for key in [
        "minLength",
        "maxLength",
        "pattern",
        "minimum",
        "maximum",
        "minItems",
        "maxItems",
        "uniqueItems",
    ] {
        fields.remove(key);
    }
    if let Some(properties) = fields.get_mut("properties").and_then(Value::as_object_mut) {
        properties.values_mut().for_each(compact_schema);
    }
    if let Some(items) = fields.get_mut("items") {
        compact_schema(items);
    }
    if let Some(alternatives) = fields.get_mut("anyOf").and_then(Value::as_array_mut) {
        alternatives.iter_mut().for_each(compact_schema);
    }
}

fn concise_description(name: &str) -> &'static str {
    match name {
        "get_editor_context" => "Read requested editor facts. Default: selection text/scene and compact index. Use pageIds or scope=book with parts; all/book explicitly expands the complete context. Fonts are read separately with query/paging.",
        "get_page_images" => "Read up to six page images. rendered=true includes layout; false reads a legacy single-picture original. Use get_region_image for a composed original.",
        "get_region_image" => "Read one exact image region's original or pending candidate by pageId, regionId and optional candidateId.",
        "get_manuscript" => "Read attached or stored manuscript (stored default). Unicode-character offset/limit, default 8000, max 20000. Continue at nextOffset.",
        "describe_editor_tools" => "Read complete schemas and detailed rules for named tools.",
        "get_editor_history" => "Read retained dialogue by exact sequences or afterSequence cursor; default latest 10, limit 1–32; detail compact/full.",
        "edit_pages" => "Sparse edits to actual page IDs. hideText true/false hides/shows captions and byline in every edition, preserving content. clearContent alone: artwork preserves layout/text/scenes; all clears content/layout/background but keeps page ID. Text and scene independent; region edits for composed geometry.",
        "edit_cover" => "Set cover title and/or author wording. Omit unchanged fields; empty text clears. Separate title page uses edit_pages.",
        "paginate" => "Draft ordered body pages for review with text and scene. title omitted preserves, null removes, string retains/creates. Editor assigns actual IDs.",
        "set_page_layout" => "Set a page preset. single keeps one full-page image (optional exact keepImageRegionId; default first with art) and merges captions in each edition, retiring extras. Other presets retain content; diagonal-down starts upper-left, diagonal-up mirrors it. Receipts give projected IDs.",
        "edit_page_regions" => "Create/update/remove exact regions. Text auto_height true sizes to content, false uses stored height; new defaults auto. Image/update clear_artwork=true alone detaches art. Create needs name+rect; remove retires exact ID and omits other fields.",
        "generate_page" => "Request one legacy page illustration for review; use an exact candidateId to refine. Use scene for complete proposed direction; review=false only for immediate adoption of missing art.",
        "generate_region" => "Request one image region's illustration for review by exact pageId/regionId. Each distinct region is independent; candidateId refines existing review.",
        "edit_character" => "Update an existing reusable character description by exact characterId.",
        "generate_character" => "Request a reusable character reference or turnaround. Use exact existing ID/name, or omit ID for a new card.",
        "extract_characters" => "Extract depicted characters into reusable cards. Read page art before crop boxes (normalized 0–1000); reuse exact existing IDs/names.",
        "set_style" => "Set complete book-wide art direction. Empty clears.",
        "save_style_references" => "Save one to six attached reference filenames or illustrated body-page IDs as style references; optional style text.",
        "generate_style" => "Request a standalone artwork style sample for review; optional reference IDs and complete proposedStyle.",
        "show_target" => "Navigate to an actual page, region, character, style or script.",
        "ask_user" => "Ask a concise question with optional choices; a target choice can pin the editor target.",
        _ => unreachable!("catalog tool must have a visible description"),
    }
}

/// Flat FunctionDynamicToolSpec accepted by Codex and advertised through AGY/MCP.
pub(crate) fn tool_specs() -> Vec<Value> {
    static VISIBLE: OnceLock<Vec<Value>> = OnceLock::new();
    VISIBLE
        .get_or_init(|| {
            full_tool_specs()
                .into_iter()
                .map(|mut tool| {
                    let description =
                        concise_description(tool["name"].as_str().expect("catalog tool name"));
                    tool["description"] = json!(description);
                    compact_schema(&mut tool["inputSchema"]);
                    tool
                })
                .collect()
        })
        .clone()
}

pub(crate) fn describe_editor_tools(names: &[String]) -> Result<Value, String> {
    let tools = names
        .iter()
        .map(|name| {
            full_catalog()
                .iter()
                .find(|tool| tool["name"].as_str() == Some(name.as_str()))
                .cloned()
                .ok_or_else(|| "STUDIO_TOOL_UNKNOWN".to_string())
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(json!({"tools":tools}))
}

pub(crate) fn manuscript_chunk(
    source: ManuscriptSource,
    text: Option<&str>,
    offset: usize,
    limit: usize,
) -> Result<Value, String> {
    if offset > MAX_SOURCE_UNITS || !(1..=MAX_MANUSCRIPT_LIMIT).contains(&limit) {
        return Err("STORYBOARD_REQUEST_INVALID".into());
    }
    if text
        .is_some_and(|text| text.contains('\0') || text.encode_utf16().count() > MAX_SOURCE_UNITS)
    {
        return Err("STORYBOARD_SOURCE_TOO_LARGE".into());
    }
    let Some(text) = text else {
        return Ok(
            json!({"source":source,"available":false,"offset":offset,"manuscript":null,"totalChars":0,"nextOffset":null}),
        );
    };
    let total = text.chars().count();
    let manuscript: String = text.chars().skip(offset).take(limit).collect();
    let next = offset + manuscript.chars().count();
    Ok(
        json!({"source":source,"available":true,"offset":offset,"manuscript":manuscript,"totalChars":total,"nextOffset":(next < total).then_some(next)}),
    )
}

pub(crate) fn is_read_tool(name: &str) -> bool {
    matches!(
        name,
        "get_editor_context"
            | "get_page_images"
            | "get_region_image"
            | "get_manuscript"
            | "describe_editor_tools"
            | "get_editor_history"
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

fn context_request(args: &Value) -> Result<EditorContextRequest, String> {
    use EditorContextPart::*;
    let page_ids = args
        .get("pageIds")
        .map(strings)
        .filter(|ids| !ids.is_empty());
    let font_page_requested = ["fontQuery", "fontOffset", "fontLimit"]
        .iter()
        .any(|key| args.get(*key).is_some());
    let mut parts: Vec<EditorContextPart> = if let Some(parts) = args.get("parts") {
        serde_json::from_value(parts.clone()).map_err(|_| INVALID)?
    } else if font_page_requested {
        vec![Fonts]
    } else if page_ids.is_some() {
        vec![Text, Scene]
    } else {
        EditorContextRequest::default().parts
    };
    if font_page_requested && !parts.contains(&All) && !parts.contains(&Fonts) {
        parts.push(Fonts);
    }
    let scope: EditorContextScope = args
        .get("scope")
        .map(|value| serde_json::from_value(value.clone()))
        .transpose()
        .map_err(|_| INVALID)?
        .unwrap_or_default();
    Ok(EditorContextRequest {
        page_ids,
        parts,
        scope,
        font_query: args["fontQuery"].as_str().map(str::to_owned),
        font_offset: args["fontOffset"].as_u64().unwrap_or(0) as usize,
        font_limit: args["fontLimit"]
            .as_u64()
            .unwrap_or(DEFAULT_FONT_LIMIT as u64) as usize,
        font_page_requested,
    })
}

/// Parse the model/client's sparse tool arguments using the catalog schema,
/// then translate to the editor's existing typed operations. No user prose is matched.
pub(crate) fn parse_tool_call(name: &str, args: &Value) -> Result<EditorToolCall, String> {
    if serde_json::to_vec(args).map_or(true, |encoded| encoded.len() > MAX_ARGUMENT_BYTES) {
        return Err(argument_error("$", "ARGUMENT_SIZE_LIMIT"));
    }
    let specification = full_catalog()
        .iter()
        .find(|tool| tool["name"] == name)
        .ok_or("STUDIO_TOOL_UNKNOWN")?;
    validate_schema(&specification["inputSchema"], args, "$")?;
    let call = match name {
        "get_editor_context" => EditorToolCall::Context(context_request(args)?),
        "get_page_images" => EditorToolCall::PageImages {
            page_ids: strings(&args["pageIds"]),
            rendered: args["rendered"].as_bool().unwrap_or(false),
        },
        "get_region_image" => EditorToolCall::RegionImage {
            page_id: args["pageId"].as_str().ok_or(INVALID)?.to_owned(),
            region_id: args["regionId"].as_str().ok_or(INVALID)?.to_owned(),
            candidate_id: args["candidateId"].as_str().map(str::to_owned),
        },
        "get_manuscript" => EditorToolCall::Manuscript {
            source: args
                .get("source")
                .map(|value| serde_json::from_value(value.clone()))
                .transpose()
                .map_err(|_| INVALID)?
                .unwrap_or_default(),
            offset: args["offset"].as_u64().unwrap_or(0) as usize,
            limit: args["limit"]
                .as_u64()
                .unwrap_or(DEFAULT_MANUSCRIPT_LIMIT as u64) as usize,
        },
        "describe_editor_tools" => {
            let names = strings(&args["names"]);
            if names.iter().any(|name| {
                !full_catalog()
                    .iter()
                    .any(|tool| tool["name"].as_str() == Some(name.as_str()))
            }) {
                return Err("STUDIO_TOOL_UNKNOWN".into());
            }
            EditorToolCall::DescribeTools { names }
        }
        "get_editor_history" => {
            let sequences = args["sequences"]
                .as_array()
                .map(|sequences| {
                    sequences
                        .iter()
                        .map(|value| value.as_u64().ok_or(INVALID))
                        .collect::<Result<Vec<_>, _>>()
                })
                .transpose()?;
            let after_sequence = args["afterSequence"].as_u64();
            if sequences.is_some() && after_sequence.is_some() {
                return Err(argument_error("$", "HISTORY_CURSOR_CONFLICT"));
            }
            EditorToolCall::History {
                sequences,
                after_sequence,
                limit: args["limit"]
                    .as_u64()
                    .unwrap_or(DEFAULT_HISTORY_LIMIT as u64) as usize,
                detail: args
                    .get("detail")
                    .map(|value| serde_json::from_value(value.clone()))
                    .transpose()
                    .map_err(|_| INVALID)?
                    .unwrap_or_default(),
            }
        }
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
        "set_page_layout" => {
            let mut action =
                json!({"type":"layout","pageId":args["pageId"],"preset":args["preset"]});
            if let Some(keep) = args.get("keepImageRegionId") {
                if args["preset"] != "single" {
                    return Err(argument_error(
                        "$.keepImageRegionId",
                        "SINGLE_LAYOUT_REQUIRED",
                    ));
                }
                action["keepImageRegionId"] = keep.clone();
            }
            plan_actions(vec![action])
        }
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

    #[test]
    fn single_layout_keep_is_exact_optional_and_shared_with_legacy_batches() {
        let expected = json!({"actions":[{"type":"layout","pageId":"p1","preset":"single","keepImageRegionId":"image-2"}]});
        assert_eq!(
            plan(
                "set_page_layout",
                json!({"pageId":"p1","preset":"single","keepImageRegionId":"image-2"})
            ),
            expected
        );
        assert_eq!(
            parse_legacy_batch(expected["actions"].as_array().unwrap()).unwrap(),
            expected
        );
        assert_eq!(
            plan("set_page_layout", json!({"pageId":"p1","preset":"single"})),
            json!({"actions":[{"type":"layout","pageId":"p1","preset":"single"}]})
        );
        for args in [
            json!({"pageId":"p1","preset":"columns","keepImageRegionId":"image-2"}),
            json!({"pageId":"p1","preset":"single","keepImageRegionId":"../asset"}),
            json!({"pageId":"p1","preset":"single","keepImageRegionId":null}),
            json!({"pageId":"p1","preset":"single","source":"injected.png"}),
        ] {
            assert!(parse_tool_call("set_page_layout", &args).is_err(), "{args}");
        }
    }

    #[test]
    fn visibility_and_auto_height_have_shared_strict_boolean_tool_fields() {
        for hidden in [true, false] {
            let raw = json!({"edits":[{"pageId":"p1","changes":{"hideText":hidden}}]});
            let expected = json!({"actions":[{"type":"edit","pageId":"p1","hideText":hidden}]});
            assert_eq!(plan("edit_pages", raw), expected);
            assert_eq!(
                parse_legacy_batch(expected["actions"].as_array().unwrap()).unwrap(),
                expected
            );
            let edit = json!({"id":"text-1","kind":"text","action":"update","auto_height":hidden,"language_rect":{"height":0.2}});
            assert_eq!(
                plan("edit_page_regions", json!({"pageId":"p1","edits":[edit]}))["actions"][0]
                    ["edits"][0],
                edit
            );
        }
        for changes in [
            json!({"hideText":"true"}),
            json!({"hideText":null}),
            json!({"hideText":true,"clearContent":"all"}),
            json!({"hideText":true,"textLayer":"author","fontSize":12}),
            json!({"hideText":false,"typographyScope":"bodyDefault","fontSize":20}),
        ] {
            assert!(
                parse_tool_call(
                    "edit_pages",
                    &json!({"edits":[{"pageId":"p1","changes":changes}]})
                )
                .is_err(),
                "{changes}"
            );
        }
        for edit in [
            json!({"id":"image-1","kind":"image","action":"update","auto_height":false}),
            json!({"id":"text-1","kind":"text","action":"remove","auto_height":true}),
            json!({"id":"text-1","kind":"text","action":"update","auto_height":"auto"}),
            json!({"id":"text-1","kind":"text","action":"update","auto_height":null}),
        ] {
            assert!(
                parse_tool_call("edit_page_regions", &json!({"pageId":"p1","edits":[edit]}))
                    .is_err(),
                "{edit}"
            );
        }
    }

    #[test]
    fn explicit_clear_operations_share_canonical_and_legacy_wire_validation() {
        let region = json!({"id":"image-2","kind":"image","action":"update","clear_artwork":true});
        let region_plan = plan("edit_page_regions", json!({"pageId":"p1","edits":[region]}));
        assert_eq!(
            region_plan["actions"][0],
            json!({"type":"regions","pageId":"p1","edits":[region]})
        );
        for scope in ["artwork", "all"] {
            let expected = json!({"actions":[{"type":"edit","pageId":"p1","clearContent":scope}]});
            assert_eq!(
                plan(
                    "edit_pages",
                    json!({"edits":[{"pageId":"p1","changes":{"clearContent":scope}}]})
                ),
                expected
            );
            assert_eq!(
                parse_legacy_batch(expected["actions"].as_array().unwrap()).unwrap(),
                expected
            );
        }
        assert_eq!(
            parse_legacy_batch(region_plan["actions"].as_array().unwrap()).unwrap(),
            region_plan
        );
        for edits in [
            json!({"clearContent":"artwork","text":"Other"}),
            json!({"clearContent":"all","scene":null}),
            json!({"clearContent":"all","textLayer":"main"}),
            json!({"clearContent":"artwork","resetImage":true}),
            json!({"clearContent":"all","source":"injected.png"}),
            json!({"clearContent":"page"}),
            json!({"clearContent":true}),
        ] {
            assert!(
                parse_tool_call(
                    "edit_pages",
                    &json!({"edits":[{"pageId":"p1","changes":edits}]})
                )
                .is_err(),
                "{edits}"
            );
        }
        assert!(parse_legacy_batch(&[
            json!({"type":"edit","pageId":"p1","clearContent":"all","text":"Other"})
        ])
        .is_err());
        for edit in [
            json!({"id":"image-2","kind":"image","action":"update","clear_artwork":false}),
            json!({"id":"image-2","kind":"image","action":"update","clear_artwork":null}),
            json!({"id":"image-2","kind":"image","action":"update","clear_artwork":true,"source":"injected.png"}),
            json!({"id":"image-2","kind":"image","action":"update","clear_artwork":true,"scene":"Other"}),
            json!({"id":"image-2","kind":"image","action":"remove","clear_artwork":true}),
            json!({"id":"image-2","kind":"image","action":"create","name":"New","rect":{"x":0,"y":0,"width":1,"height":1},"clear_artwork":true}),
            json!({"id":"text-2","kind":"text","action":"update","clear_artwork":true}),
        ] {
            assert!(
                parse_tool_call("edit_page_regions", &json!({"pageId":"p1","edits":[edit]}))
                    .is_err(),
                "{edit}"
            );
        }
        let visible = tool_specs();
        let page = visible
            .iter()
            .find(|tool| tool["name"] == "edit_pages")
            .unwrap();
        assert_eq!(
            page["inputSchema"]["properties"]["edits"]["items"]["properties"]["changes"]
                ["properties"]["clearContent"]["enum"],
            json!(["artwork", "all"])
        );
        let regions = visible
            .iter()
            .find(|tool| tool["name"] == "edit_page_regions")
            .unwrap();
        assert_eq!(
            regions["inputSchema"]["properties"]["edits"]["items"]["properties"]["clear_artwork"]
                ["enum"],
            json!([true])
        );
    }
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
                "describe_editor_tools",
                "get_editor_history",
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
                Ok(EditorToolCall::Context(request)) if request == EditorContextRequest::default()
            ));
        }
        assert!(
            matches!(parse_tool_call("get_editor_context", &json!({"pageIds":["page-2"]})), Ok(EditorToolCall::Context(request)) if request.page_ids == Some(vec!["page-2".to_owned()]) && request.parts == [EditorContextPart::Text,EditorContextPart::Scene])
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
            Ok(EditorToolCall::Manuscript {
                source: ManuscriptSource::Stored,
                offset: 0,
                limit: DEFAULT_MANUSCRIPT_LIMIT
            })
        ));
    }

    #[test]
    fn concise_definitions_keep_shapes_while_full_catalog_enforces_exact_bounds() {
        let visible = tool_specs();
        let full = full_tool_specs();
        assert_eq!(visible.len(), full.len());
        assert!(
            serde_json::to_vec(&visible).unwrap().len() < serde_json::to_vec(&full).unwrap().len()
        );
        for (short, complete) in visible.iter().zip(&full) {
            assert_eq!(short["name"], complete["name"]);
            let mut schema = complete["inputSchema"].clone();
            compact_schema(&mut schema);
            assert_eq!(short["inputSchema"], schema);
        }
        let short = visible
            .iter()
            .find(|tool| tool["name"] == "edit_page_regions")
            .unwrap();
        let complete = full
            .iter()
            .find(|tool| tool["name"] == "edit_page_regions")
            .unwrap();
        let short_item = &short["inputSchema"]["properties"]["edits"]["items"];
        let full_item = &complete["inputSchema"]["properties"]["edits"]["items"];
        assert_eq!(short_item["required"], json!(["id", "kind", "action"]));
        assert_eq!(short_item["additionalProperties"], false);
        assert_eq!(
            short_item["properties"]["kind"]["enum"],
            json!(["image", "text"])
        );
        assert!(short_item["properties"]["id"].get("pattern").is_none());
        assert_eq!(full_item["properties"]["id"]["pattern"], REGION_ID_PATTERN);
        assert!(parse_tool_call(
            "edit_page_regions",
            &json!({"pageId":"p1","edits":[{"id":"../invalid","kind":"text","action":"remove"}]})
        )
        .is_err());
        assert!(parse_tool_call(
            "edit_pages",
            &json!({"edits":[{"pageId":"p1","changes":{"fontSize":101}}]})
        )
        .is_err());
        let details =
            describe_editor_tools(&["edit_page_regions".into(), "get_editor_context".into()])
                .unwrap();
        assert_eq!(details["tools"][0], *complete);
        assert_eq!(details["tools"][1]["name"], "get_editor_context");
        assert!(describe_editor_tools(&["unknown".into()]).is_err());
        assert!(
            matches!(parse_tool_call("describe_editor_tools", &json!({"names":["get_manuscript"]})), Ok(EditorToolCall::DescribeTools {names}) if names == ["get_manuscript"])
        );
    }

    #[test]
    fn context_queries_parse_typed_parts_and_explicit_font_page() {
        let EditorToolCall::Context(request) = parse_tool_call("get_editor_context", &json!({"scope":"book","pageIds":["p2","p1"],"parts":["scene","layout"],"fontQuery":"Noto","fontOffset":20,"fontLimit":5})).unwrap() else { panic!("context") };
        assert_eq!(request.scope, EditorContextScope::Book);
        assert_eq!(request.page_ids.unwrap(), ["p2", "p1"]);
        assert_eq!(
            request.parts,
            [
                EditorContextPart::Scene,
                EditorContextPart::Layout,
                EditorContextPart::Fonts
            ]
        );
        assert_eq!(request.font_query.as_deref(), Some("Noto"));
        assert_eq!(request.font_offset, 20);
        assert_eq!(request.font_limit, 5);
        assert!(request.font_page_requested);
        assert!(
            matches!(parse_tool_call("get_editor_context", &json!({"scope":"book","parts":["all"]})), Ok(EditorToolCall::Context(request)) if !request.font_page_requested)
        );
        assert!(
            matches!(parse_tool_call("get_editor_context", &json!({"fontQuery":"Noto"})), Ok(EditorToolCall::Context(request)) if request.parts == [EditorContextPart::Fonts])
        );
        for args in [
            json!({"parts":["Text"]}),
            json!({"scope":"BOOK"}),
            json!({"parts":[]}),
            json!({"parts":["scene","scene"]}),
            json!({"fontLimit":101}),
            json!({"fontOffset":-1}),
        ] {
            assert!(
                parse_tool_call("get_editor_context", &args).is_err(),
                "{args}"
            );
        }
    }

    #[test]
    fn history_and_manuscript_queries_keep_exact_sources_offsets_and_cursors() {
        assert!(matches!(
            parse_tool_call("get_editor_history", &json!({})),
            Ok(EditorToolCall::History {
                sequences: None,
                after_sequence: None,
                limit: DEFAULT_HISTORY_LIMIT,
                detail: EditorHistoryDetail::Compact
            })
        ));
        assert!(
            matches!(parse_tool_call("get_editor_history", &json!({"sequences":[8,3],"detail":"full"})), Ok(EditorToolCall::History {sequences:Some(sequences),after_sequence:None,detail:EditorHistoryDetail::Full,..}) if sequences == [8,3])
        );
        assert!(matches!(
            parse_tool_call("get_editor_history", &json!({"afterSequence":0,"limit":4})),
            Ok(EditorToolCall::History {
                sequences: None,
                after_sequence: Some(0),
                limit: 4,
                ..
            })
        ));
        for args in [
            json!({"sequences":[1],"afterSequence":1}),
            json!({"sequences":[0]}),
            json!({"sequences":[1,1]}),
            json!({"detail":"Full"}),
            json!({"limit":33}),
        ] {
            assert!(
                parse_tool_call("get_editor_history", &args).is_err(),
                "{args}"
            );
        }
        assert!(matches!(
            parse_tool_call(
                "get_manuscript",
                &json!({"source":"attached","offset":1,"limit":2})
            ),
            Ok(EditorToolCall::Manuscript {
                source: ManuscriptSource::Attached,
                offset: 1,
                limit: 2
            })
        ));
        for args in [
            json!({"source":"Attached"}),
            json!({"offset":-1}),
            json!({"limit":20001}),
        ] {
            assert!(parse_tool_call("get_manuscript", &args).is_err(), "{args}");
        }
        let manuscript = "A猫🐱e\u{301}尾";
        assert_eq!(
            manuscript_chunk(ManuscriptSource::Attached, Some(manuscript), 1, 2).unwrap(),
            json!({"source":"attached","available":true,"offset":1,"manuscript":"猫🐱","totalChars":6,"nextOffset":3})
        );
        assert_eq!(
            manuscript_chunk(ManuscriptSource::Attached, Some(manuscript), 3, 3).unwrap(),
            json!({"source":"attached","available":true,"offset":3,"manuscript":"e\u{301}尾","totalChars":6,"nextOffset":null})
        );
        assert_eq!(
            manuscript_chunk(ManuscriptSource::Stored, None, 0, 10).unwrap(),
            json!({"source":"stored","available":false,"offset":0,"manuscript":null,"totalChars":0,"nextOffset":null})
        );
        for tool in [
            "get_editor_context",
            "get_page_images",
            "get_region_image",
            "get_manuscript",
            "describe_editor_tools",
            "get_editor_history",
        ] {
            assert!(is_read_tool(tool));
        }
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
