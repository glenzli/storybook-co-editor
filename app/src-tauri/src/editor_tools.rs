//! The editor's transport-independent tool catalog. Both Codex DynamicToolSpec
//! and local MCP expose these same sparse arguments and use this parser.
use crate::editor_context::{
    EditorContextPart, EditorContextRequest, EditorContextScope, DEFAULT_FONT_LIMIT, MAX_FONT_LIMIT,
};
use crate::project_model::{region_horizontal_limits, PageRegionKind};
use crate::storyboard_assets::{is_reference_filename, MAX_SOURCE_UNITS};
use crate::storyboard_chat::{valid_editor_page_edit, valid_script_page_text};
use crate::storyboard_jobs::valid_id;
use crate::style_fit::{StyleToolOperation, MAX_FIT_ROUNDS, MAX_VALIDATION_IMAGES};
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
const MAX_ILLUSTRATION_ATTEMPTS: u64 = 5;
const DEFAULT_RESTYLE_ATTEMPTS: u64 = 2;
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
    Style(StyleToolOperation),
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

fn illustration_schema(region: bool) -> Value {
    let mut fields = json!({
        "pageId":id(),"scene":text(4000,true),"instructions":text(8000,false),
        "candidateId":id(),"review":{"type":"boolean","default":true},
        "autoRefine":object(json!({"maxAttempts":integer(1,MAX_ILLUSTRATION_ATTEMPTS)}), &["maxAttempts"])
    });
    fields["scene"]["description"] = json!("Standalone picture-book scene a new illustrator can draw from a blank canvas. Describe final subjects, layout, colors, actions and props in the authored language.");
    fields["instructions"]["description"] = json!("Working instructions for this request, including image references, requested changes and details to preserve.");
    if region {
        fields["regionId"] = region_id();
        object(fields, &["pageId", "regionId"])
    } else {
        object(fields, &["pageId"])
    }
}

fn restyle_selection_properties() -> Value {
    let mut attachments = attachment_filenames_schema();
    attachments["minItems"] = json!(1);
    let mut attempts = integer(1, MAX_ILLUSTRATION_ATTEMPTS);
    attempts["default"] = json!(DEFAULT_RESTYLE_ATTEMPTS);
    json!({"styleSource":choice(&["project","attachments"]),
        "styleAttachmentFilenames":attachments,"maxAttempts":attempts})
}

fn restyle_tool_schema() -> Value {
    let mut fields = restyle_selection_properties();
    fields["pageId"] = id();
    fields["regionId"] = region_id();
    fields["instructions"] = text(8000, false);
    object(fields, &["pageId", "styleSource"])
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

fn script_structure_schema() -> Value {
    let placement = object(
        json!({"pageId":id(),"side":choice(&["before","after"])}),
        &["pageId", "side"],
    );
    let operations = json!({"anyOf":[
        object(json!({"action":choice(&["insert"]),"at":placement,"text":text(8000,false),"scene":text(4000,false)}), &["action"]),
        object(json!({"action":choice(&["move"]),"pageId":id(),"at":placement}), &["action", "pageId", "at"]),
        object(json!({"action":choice(&["delete"]),"pageId":id()}), &["action", "pageId"]),
    ]});
    object(
        json!({"operations":array(operations,1,120,false)}),
        &["operations"],
    )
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
        json!({"x":number(-1.0,1.0),"y":number(0.0,1.0),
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
            "simulate_bold":{"type":"boolean"},
            "compact_apostrophes":{"type":"boolean"},
            "punctuation_spacing":choice(&["font","apostrophes","compact"]),
            "optical_quote_alignment":{"type":"boolean"},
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
            "clear_language_rect":{"type":"boolean","enum":[true]},"auto_height":{"type":"boolean"},"rotation":number(-180.0,180.0),"scene":text(4000,false),
            "fit":choice(&["cover","contain"]),"adjustments":adjustments,"clear_artwork":{"type":"boolean","enum":[true]},"text":text(8000,false),
            "style":style,"role":choice(&["author"]),"slot":integer(0,9_007_199_254_740_991)
        }),
        &["id", "kind", "action"],
    )
}

pub(crate) fn valid_region_id(value: &str) -> bool {
    crate::project_model::valid_page_region_id(value)
}

fn valid_rect_patch(rect: &Value, complete: bool, kind: PageRegionKind) -> bool {
    let default_width = if kind == PageRegionKind::Text { 1.0 } else { 0.0 };
    let width = rect["width"].as_f64().unwrap_or(default_width);
    let (min_x, max_x) = region_horizontal_limits(width, kind);
    let tolerance = if kind == PageRegionKind::Text { 1e-9 } else { 0.0 };
    rect.as_object()
        .is_some_and(|fields| !fields.is_empty() && (!complete || fields.len() == 4))
        && rect["x"]
            .as_f64()
            .is_none_or(|x| x >= min_x - tolerance && x <= max_x + 1e-9)
        && rect["y"]
            .as_f64()
            .zip(rect["height"].as_f64())
            .is_none_or(|(y, height)| y + height <= 1.0 + 1e-9)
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
    let kind = if edit["kind"] == "text" {
        PageRegionKind::Text
    } else {
        PageRegionKind::Image
    };
    let create = edit["action"] == "create";
    if create && (!edit["name"].is_string() || !valid_rect_patch(&edit["rect"], true, kind))
        || !create
            && (fields.len() == 3 || fields.contains_key("slot") || fields.contains_key("role"))
        || (fields.contains_key("language_rect") && fields.contains_key("clear_language_rect"))
        || fields
            .get("rect")
            .is_some_and(|value| !valid_rect_patch(value, false, kind))
        || fields
            .get("language_rect")
            .is_some_and(|value| !valid_rect_patch(value, false, PageRegionKind::Text))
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
            "rotation",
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
    let artwork_location = object(json!({"pageId":id(),"regionId":region_id()}), &["pageId"]);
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
        spec("transfer_artwork", concat!(
            "Move or swap existing illustrations inside this book, with their standalone scenes, image adjustments, pinned baselines and locked details. ",
            "Copy stable page IDs and exact image region IDs from get_editor_context (parts layout and image). Supply regionId for every multi-image page; ask if the intended frame is unclear. ",
            "mode=move requires a drawn source and an empty destination; it can fill an existing blank page. mode=swap requires two illustrated targets. ",
            "The edit preserves all page IDs, reader text, frame positions and sizes. It is one undoable operation. Call it alone for a request to relocate existing artwork."
        ), object(json!({"mode":choice(&["move","swap"]),"from":artwork_location.clone(),"to":artwork_location}), &["mode","from","to"])),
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
        spec("describe_editor_tools", "Return the complete canonical function definitions, exact schemas, limits and detailed operation rules for the named tools. Supply exact tool names; use this when a compact tool definition lacks a needed detail.", object(json!({"names":array(text(80,true),1,30,true)}), &["names"])),
        spec("get_editor_history", "Read retained native editor conversation exchanges by logical sequence number. Pass explicit sequences to retrieve those exact entries, or afterSequence for ascending entries strictly after that cursor; without either, returns the latest limit entries (default 10, maximum 32). Exact sequences are independent of limit and cannot be combined with afterSequence. detail=compact (default) gives concise exchange facts; detail=full expands the retained original exchange. Missing requested sequences are unavailable. External MCP clients do not have access to this internal thread.", object(json!({
            "sequences":array(integer(1,MAX_CURSOR),1,MAX_HISTORY_LIMIT,true),"afterSequence":integer(0,MAX_CURSOR),
            "limit":{"type":"integer","minimum":1,"maximum":MAX_HISTORY_LIMIT,"default":DEFAULT_HISTORY_LIMIT},
            "detail":{"type":"string","enum":["compact","full"],"default":"compact"}
        }), &[])),
        spec("edit_pages", concat!(
            "Change existing pages in one undoable batch using stable page IDs. Each changes object is sparse: omit untouched fields. ",
            "Use text for reader text (including the separate title page), scene for standalone storyboard direction that can be drawn from a blank canvas, and reversible fields for typography/image filters. All actual pages, including a print-only or blank back cover, are editable regardless of their electronic-export flags. ",
            "To clear a page, clearContent=artwork removes all artwork while preserving its layout, captions in every edition and scenes; clearContent=all makes an ordinary blank page, clearing artwork, every caption/byline, scenes, region layout and canvas background without deleting the page. Supply clearContent alone in changes. Use edit_page_regions clear_artwork for one image region. ",
            "hideText=true hides all page captions and cover byline visually in every edition; false shows them. It preserves text, artwork, geometry, print-only status and typography; it is page-wide, independent of author or body-default typography scopes. ",
            "Author typography uses textLayer=author on the cover; default main. Use edit_cover for the cover title/byline wording. ",
            "typographyScope=bodyDefault changes shared body fontFamily, fontSize, fontWeight or lineHeight; page overrides take precedence. ",
            "Choose an available fontFamily/weight from context. Text offsets are canvas pixels (+X right, +Y down); image offsets are percent. ",
            "Font size main 12–100, author 8–100. Colors use #RRGGBB; canvasColor may be transparent. resetImage=true is exclusive of other image adjustments. ",
            "Use edit_page_regions for region-specific geometry, typography, image filters and secondary captions in composed pages. Use generate_page for a creative single-picture page revision and generate_region for a picture in a composed page."
        ), object(json!({"edits":array(object(json!({"pageId":id(),"changes":page_changes_schema()}), &["pageId","changes"]),1,120,false)}), &["edits"])),
        spec("edit_cover", "Change the reader-facing book title on the cover and/or author byline independently, without changing pagination or publication metadata. Use edit_pages for the separate title page. Supply only the fields to update; empty string clears a field.", object(json!({"cover":text(8000,false),"author":text(8000,false)}), &[])),
        spec("edit_script_structure", "Insert, move, or delete body pages of the existing book in one undoable batch, in the supplied operation order. Use exact existing page IDs from get_editor_context. An insertion with no at appends before the back cover, and can supply initial caption text in the current language and a standalone illustration scene. For a move or positioned insert, at is {pageId,side} with side before or after. Move preserves artwork, scenes, composition, translated captions, and identity. Page numbers update automatically. Cover, title page, and back cover stay fixed. Delete removes the whole indicated body page in all editions. Only use delete for explicit page removal. Submit this batch by itself, then read fresh IDs before drawing a newly inserted page.", script_structure_schema()),
        spec("paginate", "Propose ordered body pages for review, with separate reader text and complete independent illustration scene. Include cover title and author. Omit title to preserve the existing title page and its text, or leave a book without one unchanged. Supply a string (including empty) to explicitly retain or create a title page. Supply null only when explicitly requested to remove or omit it. The editor assigns actual body page IDs when the proposal is adopted.", object(json!({"cover":text(8000,false),"author":text(8000,false),"title":nullable(text(8000,false)),"pages":array(page,1,120,false)}), &["cover","author","pages"])),
        spec("set_page_layout", "Set the composition preset on an actual page. single collapses to one full-page image and one primary caption, keeping a separate cover author region. Optional keepImageRegionId is only valid for single and must identify an existing image region; otherwise the first region with artwork is kept, then the first empty region or a new one. The other image regions are retired; all caption slots are combined in reading order within each edition, retaining the primary caption and retiring extras. single preserves the surviving IDs; removed IDs are never reused. Other presets retain existing content: columns/rows provide two panels, grid four, diagonal-down starts upper-left and diagonal-up mirrors it with opposing captions, and free retains custom geometry. Receipts include the projected regions for subsequent calls. Use edit_page_regions for individual changes.", object(json!({"pageId":id(),"preset":choice(&["single","columns","rows","grid","diagonal-down","diagonal-up","free"]),"keepImageRegionId":region_id()}), &["pageId","preset"])),
        spec("edit_page_regions", "Create, update, or remove explicit image/text regions on one actual page. Geometry in rect uses page-relative fractions x,y,width,height, top-left origin; create requires name and all four coordinates, update is sparse. Image rectangles fit within the page. Text rectangles can extend past either side while keeping at least 1% of the page width inside. To clear a region's picture alone use kind=image, action=update, clear_artwork=true; omit all other change fields. Remove deletes the exact region and retires its ID, including its caption in every edition for text; omit other fields. Text create/update only: auto_height=true measures content using the region width and text style; false uses the stored rectangular height. A new explicit text region defaults to auto; absent on an existing explicit region means fixed. Switching legacy placement to auto or fixed uses explicit rect geometry; supply a rect to retain desired placement. language_rect or clear_language_rect=true changes geometry only in the active edition; mutually exclusive. auto_height and rotation are shared between editions. rotation sets clockwise degrees about the text frame center; 0 resets. Other image fields: scene (standalone direction for drawing from a blank canvas), fit, adjustments. Text fields: text, style with snake_case font_size/font_family/text_align etc; optional slot on creation, otherwise assigned; role=author uses cover byline slot zero. Updates omit role and slot. Projected regions can be referenced by generate_region in the same turn.", object(json!({"pageId":id(),"edits":array(region_edit_schema(),1,64,false)}), &["pageId","edits"])),
        spec("generate_page", "Request an illustration for one actual legacy single-picture page, including blank cover, title or print-only back cover. Use generate_region for composed pages. Write scene as a complete final visual description for drawing from a blank canvas. Put image references, requested changes and preservation directions in instructions. candidateId refines the exact pending candidate. review=false is only for missing art with explicit immediate adoption. Existing artwork revisions default to two total attempts with visual checks. Blank slots draw once by default, or use three total attempts when the user requests automatic review without a count. Use autoRefine.maxAttempts for an explicit attempt budget, 1–5 total images including the first, single reviewed target. Adoption saves the image and, when confirmed by visual review, its standalone scene. A first draw without automatic visual review can save the explicitly supplied scene.", illustration_schema(false)),
        spec("generate_region", "Request an illustration for one exact pageId and image regionId, including a region created earlier this turn. Ordinary requests for distinct regions on the same page may use separate calls. Write scene as a complete final visual description for drawing this region from a blank canvas. Put image references, requested changes and preservation directions in instructions. candidateId picks the same region's pending candidate. review=false only for missing art with explicit immediate adoption. Existing artwork revisions default to two total attempts with visual checks. Blank slots draw once by default, or use three total attempts when the user requests automatic review without a count. For an explicit attempt budget use autoRefine.maxAttempts, 1–5 total images including the first, one reviewed target. Adoption saves the image and, when confirmed by visual review, its standalone scene. A first draw without automatic visual review can save the explicitly supplied scene.", illustration_schema(true)),
        spec("restyle_illustration", "Change the visual style of one existing illustration while preserving the composition, subjects, framing and actions (e.g. '这页换成这个画风，构图和动作保留'). Use the actual pageId for a single-picture page, or its exact existing image regionId on a composed page. Resolve the user's target from the pin, request or selection; ask only if the page, image frame or intended style remains ambiguous. styleSource=project uses the current book's art direction and stored style references; omit styleAttachmentFilenames. styleSource=attachments uses one to six exact current request image filenames listed in styleAttachmentFilenames, without changing the book style. The existing picture supplies the composition, and the app reads it with the current or captured draft scene to plan the rendering. Optional instructions convey the user's preservation priorities. maxAttempts counts all attempts, 1–5, default 2. Stage this operation alone. Adoption saves the reviewed image together with any standalone storyboard scene confirmed for that exact image.", restyle_tool_schema()),
        spec("edit_character", "Update the description of an existing reusable character card by stable character ID, preserving compatible identity details.", object(json!({"characterId":id(),"description":text(1000,false)}), &["characterId","description"])),
        spec("generate_character", "Request a standalone single-view or front-side-back character reference for review. Use the exact existing character ID and stored name for an existing card; omit existingCharacterId for a new character. Include the name, established description and latest visual instructions.", object(json!({"name":text(80,true),"description":text(1000,false),"existingCharacterId":nullable(id()),"instructions":text(8000,true),"layout":choice(&["single","front-side-back"])}), &["name","instructions"])),
        spec("extract_characters", "Save depicted characters from one illustrated page as reusable cards. Use exact existing IDs/names for matching cards. Before supplying crop boxes, read that page image. Coordinates are integers 0–1000 over the full delivered image; original artwork takes precedence if both original and rendered versions were read. Omit unreliable boxes.", object(json!({"pageId":id(),"cards":array(card,1,16,false)}), &["pageId","cards"])),
        spec("set_style", "Set the complete reusable book-wide textual art direction, preserving compatible existing style details. Empty text clears the style.", object(json!({"style":text(8000,false)}), &["style"])),
        spec("save_style_references", "Save selected one-time attachment filenames or illustrated body page IDs (including print-only body pages) as reusable book-style references. Select one to six total. Optional style replaces textual art direction in the same edit.", object(json!({"pageIds":page_ids(0,MAX_REFERENCES),"attachmentFilenames":attachment_filenames_schema(),"style":text(8000,false)}), &[])),
        spec("generate_style", "Request a standalone sample of the desired art style for review. Select zero to six reference attachment filenames or illustrated body page IDs, including print-only body pages. Optional proposedStyle is the complete book-wide text style to adopt with the sample.", object(json!({"description":text(8000,true),"instructions":text(8000,true),"pageIds":page_ids(0,MAX_REFERENCES),"attachmentFilenames":attachment_filenames_schema(),"proposedStyle":nullable(text(8000,true))}), &["description","instructions"])),
        spec("start_style_fit", "Start an independent iterative style-fitting task. Choose exact reference filenames from current attachments or saved book style references. Omitting referenceFilenames uses current attachments, otherwise stored references. Default 4 fit rounds and 2 verification images, threshold 80/100. Optional generator/critic models and efforts must come from the actual Codex catalog; default to the current Codex selection. Does not change the book's art direction.", object(json!({"name":text(120,true),"instructions":text(4000,false),"referenceFilenames":attachment_filenames_schema(),"generatorModel":text(200,true),"generatorEffort":text(32,true),"criticModel":text(200,true),"criticEffort":text(32,true),"maxRounds":integer(1,MAX_FIT_ROUNDS as u64),"validationImages":integer(1,MAX_VALIDATION_IMAGES as u64),"threshold":integer(0,100)}), &[])),
        spec("list_style_fits", "List this book's fitting jobs including the best score and state, and storedReferenceFilenames in their book order for selecting exact fitting references.", object(json!({}), &[])),
        spec("get_style_fit", "Read one fitting job's detailed status, best prompt, evaluated rounds and an optional exact selected round.", object(json!({"jobId":id(),"roundId":id()}), &["jobId"])),
        spec("cancel_style_fit", "Request cancellation of one fitting job while preserving its completed work.", object(json!({"jobId":id()}), &["jobId"])),
        spec("continue_style_fit", "Resume or refine a stopped fitting job using optional feedback and additional fit rounds. Preserves earlier samples; the cumulative fit-round cap is twelve.", object(json!({"jobId":id(),"additionalRounds":integer(1,MAX_FIT_ROUNDS as u64),"feedback":text(4000,false)}), &["jobId"])),
        spec("save_fitted_style", "Save an evaluated fitting round's reusable prompt, generated preview and historical scores to the independent style library. Use the best round by default or an exact evaluated round ID. Source reference images stay with the fitting job.", object(json!({"jobId":id(),"roundId":id(),"name":text(120,true)}), &["jobId","name"])),
        spec("list_style_profiles", "List saved reusable style profiles in the local library with exact IDs.", object(json!({}), &[])),
        spec("apply_style_profile", "Apply a library profile's prompt as the active book's written art direction. The editor keeps the book's existing reference images. Use an exact profile ID from list_style_profiles when the user requests adoption.", object(json!({"profileId":id()}), &["profileId"])),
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
        "transfer_artwork" => "Move existing art to an empty slot or swap two illustrated slots, with scene, baseline and locks. Use exact page and multi-image region IDs. Preserves captions and layout; call alone.",
        "edit_cover" => "Set cover title and/or author wording. Omit unchanged fields; empty text clears. Separate title page uses edit_pages.",
        "edit_script_structure" => "One batch of insert/move/delete body-page operations by stable ID, with before/after anchors. Insert without an anchor appends. Captions, artwork, layout and translations follow each page. Delete only on explicit request. Use this for edits to an existing script's page order.",
        "paginate" => "Draft ordered body pages for review with text and scene. title omitted preserves, null removes, string retains/creates. Editor assigns actual IDs.",
        "set_page_layout" => "Set a page preset. single keeps one full-page image (optional exact keepImageRegionId; default first with art) and merges captions in each edition, retiring extras. Other presets retain content; diagonal-down starts upper-left, diagonal-up mirrors it. Receipts give projected IDs.",
        "edit_page_regions" => "Create/update/remove exact regions. Text auto_height true sizes to content, false uses stored height; new defaults auto. Text rotation is clockwise degrees about the frame center (0 resets). Image/update clear_artwork=true alone detaches art. Create needs name+rect; remove retires exact ID and omits other fields.",
        "generate_page" => "Request one legacy illustration; candidateId refines. scene is a standalone visual description; instructions carry references and requested changes. review=false only for immediate adoption of missing art. Revisions default to 2 total; blank art draws once, or 3 with requested auto review. Explicit autoRefine: one reviewed target, 1–5 total.",
        "generate_region" => "Draw one exact pageId/regionId; candidateId refines. scene is a standalone visual description; instructions carry references and requested changes. Revisions default to 2 total; blank art draws once, or 3 with requested auto review. Explicit autoRefine: one reviewed target, 1–5 total.",
        "restyle_illustration" => "Restyle one existing page or exact image region, preserving composition and action. Use project style or exact current attachments. Stage alone for review.",
        "edit_character" => "Update an existing reusable character description by exact characterId.",
        "generate_character" => "Request a reusable character reference or turnaround. Use exact existing ID/name, or omit ID for a new card.",
        "extract_characters" => "Extract depicted characters into reusable cards. Read page art before crop boxes (normalized 0–1000); reuse exact existing IDs/names.",
        "set_style" => "Set complete book-wide art direction. Empty clears.",
        "save_style_references" => "Save one to six attached reference filenames or illustrated body-page IDs as style references; optional style text.",
        "generate_style" => "Request a standalone artwork style sample for review; optional reference IDs and complete proposedStyle.",
        "start_style_fit" => "Start iterative style fitting from current attachments or stored style refs. Default 4 fit/2 validation images, threshold 80; independent job without adoption.",
        "list_style_fits" => "List this book's fits, current status and ordered storedReferenceFilenames.",
        "get_style_fit" => "Read job status, best trial and optional exact round for evidence.",
        "cancel_style_fit" => "Stop one fitting job, retaining prior work.",
        "continue_style_fit" => "Resume/refine a stopped fitting job with feedback and optional extra rounds (max 12 total).",
        "save_fitted_style" => "Save an evaluated round's prompt, generated preview and scores to the style library.",
        "list_style_profiles" => "List exact IDs of reusable library styles.",
        "apply_style_profile" => "Apply only a library style's prompt when the user asks, by exact profile ID.",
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
            | "list_style_fits"
            | "get_style_fit"
            | "list_style_profiles"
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

fn illustration_plan(args: &Value) -> Result<EditorToolCall, String> {
    let review = args["review"].as_bool().unwrap_or(true);
    if !review && args.get("candidateId").is_some() {
        return Err(argument_error("$.review", "CANDIDATE_REQUIRES_REVIEW"));
    }
    if !review && args.get("autoRefine").is_some() {
        return Err(argument_error("$.review", "AUTO_REFINE_REQUIRES_REVIEW"));
    }
    let mut actions = Vec::new();
    let mut illustrate = json!({"type":"illustrate","pageId":args["pageId"],
        "instructions":args["instructions"].as_str().unwrap_or(""),"review":review});
    for key in ["regionId", "candidateId", "autoRefine"] {
        if let Some(value) = args.get(key) {
            illustrate[key] = value.clone();
        }
    }
    if let Some(scene) = args.get("scene") {
        if args.get("regionId").is_some() {
            illustrate["scene"] = scene.clone();
        } else {
            // The frontend pairs an ordinary page's scene edit with its candidate.
            actions.push(json!({"type":"edit","pageId":args["pageId"],"scene":scene}));
        }
    }
    actions.push(illustrate);
    Ok(plan_actions(actions))
}

pub(crate) fn restyle_attachment_filenames(selection: &Value) -> Result<&[Value], &'static str> {
    let schema = object(
        restyle_selection_properties(),
        &["styleSource", "maxAttempts"],
    );
    validate_schema(&schema, selection, "$.restyle").map_err(|_| "INVALID_RESTYLE")?;
    match (
        selection["styleSource"].as_str(),
        selection
            .get("styleAttachmentFilenames")
            .and_then(Value::as_array),
    ) {
        (Some("project"), None) => Ok(&[]),
        (Some("attachments"), Some(filenames)) => Ok(filenames),
        _ => Err("RESTYLE_STYLE_SOURCE_INVALID"),
    }
}

fn restyle_plan(args: &Value) -> Result<EditorToolCall, String> {
    let mut selection = json!({"styleSource":args["styleSource"],
        "maxAttempts":args["maxAttempts"].as_u64().unwrap_or(DEFAULT_RESTYLE_ATTEMPTS)});
    if let Some(filenames) = args.get("styleAttachmentFilenames") {
        selection["styleAttachmentFilenames"] = filenames.clone();
    }
    restyle_attachment_filenames(&selection).map_err(|reason| argument_error("$", reason))?;
    let mut action = json!({"type":"illustrate","pageId":args["pageId"],
        "instructions":args["instructions"].as_str().unwrap_or(""),"review":true,"restyle":selection});
    if let Some(region) = args.get("regionId") {
        action["regionId"] = region.clone();
    }
    Ok(plan_actions(vec![action]))
}

pub(crate) fn prepare_auto_refine_plan(actions: &mut Vec<Value>) -> Result<(), &'static str> {
    let illustrations = || {
        actions
            .iter()
            .filter(|action| action["type"] == "illustrate")
    };
    let Some(auto) = illustrations().find(|action| action.get("autoRefine").is_some()) else {
        return Ok(());
    };
    let valid = auto["autoRefine"].as_object().is_some_and(|value| {
        value.len() == 1
            && value
                .get("maxAttempts")
                .and_then(Value::as_u64)
                .is_some_and(|count| (1..=MAX_ILLUSTRATION_ATTEMPTS).contains(&count))
    });
    if !valid {
        return Err("INVALID_AUTO_REFINE");
    }
    if illustrations().count() != 1 {
        return Err("AUTO_REFINE_REQUIRES_SINGLE_TARGET");
    }
    if auto["review"] == false {
        return Err("AUTO_REFINE_REQUIRES_REVIEW");
    }
    if let (Some(page), Some(region)) = (auto["pageId"].as_str(), auto["regionId"].as_str()) {
        if actions.iter().any(|action| {
            action["pageId"] == page && action["type"] == "edit" && action.get("scene").is_some()
        }) {
            return Err("AUTO_REFINE_SCENE_MUST_BE_ON_GENERATE_REGION");
        }
        let (page, region) = (page.to_owned(), region.to_owned());
        let pending_scene = take_target_scene_edits(actions, &page, Some(&region));
        if let Some(scene) = pending_scene {
            let drawing = actions
                .iter_mut()
                .find(|action| action["type"] == "illustrate")
                .expect("one auto-refine illustration");
            if drawing.get("scene").is_none() {
                if scene.as_str().is_none_or(|text| text.trim().is_empty()) {
                    return Err("AUTO_REFINE_NEEDS_NONEMPTY_SCENE");
                }
                drawing["scene"] = scene;
            }
        }
    }
    Ok(())
}

/// Detach a candidate target's earlier scene edits. Exact image-region edits
/// keep their geometry and appearance fields, and other targets are untouched.
pub(crate) fn take_target_scene_edits(
    actions: &mut Vec<Value>,
    page_id: &str,
    region_id: Option<&str>,
) -> Option<Value> {
    let mut scene = None;
    actions.retain_mut(|action| {
        if action["pageId"] != page_id {
            return true;
        }
        if let Some(region_id) = region_id {
            if action["type"] != "regions"
                || action.as_object().is_none_or(|fields| fields.len() != 3)
            {
                return true;
            }
            let Some(edits) = action["edits"]
                .as_array_mut()
                .filter(|edits| !edits.is_empty() && edits.len() <= 64)
            else {
                return true;
            };
            edits.retain_mut(|edit| {
                if edit["id"] != region_id
                    || edit["kind"] != "image"
                    || edit.get("scene").is_none()
                    || !valid_region_edit(edit)
                {
                    return true;
                }
                let fields = edit.as_object_mut().expect("valid image edit");
                scene = fields.remove("scene");
                fields.len() > 3
            });
            return !edits.is_empty();
        }
        if action["type"] != "edit" || !action["scene"].is_string() {
            return true;
        }
        let fields = action.as_object_mut().expect("page edit");
        scene = fields.remove("scene");
        fields.keys().any(|key| {
            !matches!(
                key.as_str(),
                "type" | "pageId" | "textLayer" | "typographyScope"
            )
        })
    });
    scene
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
        "edit_script_structure" => {
            let operations = args["operations"].as_array().ok_or(INVALID)?;
            if operations.iter().any(|operation| {
                operation["text"]
                    .as_str()
                    .is_some_and(|text| !valid_script_page_text(text))
            }) {
                return Err(argument_error("$.operations", "INVALID_SCRIPT_PAGE_TEXT"));
            }
            plan_actions(vec![
                json!({"type":"scriptStructure","operations":operations}),
            ])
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
        "transfer_artwork" => plan_actions(vec![
            json!({"type":"transferArtwork","mode":args["mode"],"from":args["from"],"to":args["to"]}),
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
        "generate_page" | "generate_region" => illustration_plan(args)?,
        "restyle_illustration" => restyle_plan(args)?,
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
        "start_style_fit" => EditorToolCall::Style(StyleToolOperation::Start(args.clone())),
        "list_style_fits" => EditorToolCall::Style(StyleToolOperation::List),
        "get_style_fit" => EditorToolCall::Style(StyleToolOperation::Status {
            job_id: args["jobId"].as_str().ok_or(INVALID)?.to_owned(),
            round_id: args["roundId"].as_str().map(str::to_owned),
        }),
        "cancel_style_fit" => EditorToolCall::Style(StyleToolOperation::Cancel {
            job_id: args["jobId"].as_str().ok_or(INVALID)?.to_owned(),
        }),
        "continue_style_fit" => EditorToolCall::Style(StyleToolOperation::Continue {
            job_id: args["jobId"].as_str().ok_or(INVALID)?.to_owned(),
            additional_rounds: args["additionalRounds"].as_u64().map(|n| n as usize),
            feedback: args["feedback"].as_str().map(str::to_owned),
        }),
        "save_fitted_style" => EditorToolCall::Style(StyleToolOperation::Save {
            job_id: args["jobId"].as_str().ok_or(INVALID)?.to_owned(),
            round_id: args["roundId"].as_str().map(str::to_owned),
            name: args["name"].as_str().ok_or(INVALID)?.to_owned(),
        }),
        "list_style_profiles" => EditorToolCall::Style(StyleToolOperation::Profiles),
        "apply_style_profile" => EditorToolCall::Style(StyleToolOperation::Apply {
            profile_id: args["profileId"].as_str().ok_or(INVALID)?.to_owned(),
        }),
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
            Some("scriptStructure") => ("edit_script_structure", Value::Object(fields)),
            Some("style") => ("set_style", Value::Object(fields)),
            Some("layout") => ("set_page_layout", Value::Object(fields)),
            Some("regions") => ("edit_page_regions", Value::Object(fields)),
            Some("transferArtwork") => ("transfer_artwork", Value::Object(fields)),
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
    prepare_auto_refine_plan(&mut normalized)
        .map_err(|reason| argument_error("$.actions", reason))?;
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
    fn bounded_illustration_autorefine_is_opt_in_and_shared_with_legacy_actions() {
        for (tool, mut args) in [
            (
                "generate_page",
                json!({"pageId":"p1","scene":"A lantern at dawn."}),
            ),
            (
                "generate_region",
                json!({"pageId":"p1","regionId":"image-1","scene":"A lantern at dawn."}),
            ),
        ] {
            let ordinary = plan(tool, args.clone());
            assert!(ordinary["actions"]
                .as_array()
                .unwrap()
                .last()
                .unwrap()
                .get("autoRefine")
                .is_none());
            for count in [1, 3, 5] {
                args["autoRefine"] = json!({"maxAttempts":count});
                let canonical = plan(tool, args.clone());
                let drawing = canonical["actions"].as_array().unwrap().last().unwrap();
                assert_eq!(drawing["autoRefine"], args["autoRefine"]);
                assert_eq!(drawing["review"], true);
                let mut legacy = args.clone();
                legacy["type"] = json!("illustrate");
                assert_eq!(parse_legacy_batch(&[legacy]).unwrap(), canonical);
            }
            for invalid in [
                json!(null),
                json!({}),
                json!({"maxAttempts":0}),
                json!({"maxAttempts":6}),
                json!({"maxAttempts":1.5}),
                json!({"maxAttempts":"3"}),
                json!({"maxAttempts":3,"retryUntilPerfect":true}),
            ] {
                args["autoRefine"] = invalid;
                assert!(parse_tool_call(tool, &args).is_err(), "{args}");
            }
            args["autoRefine"] = json!({"maxAttempts":3});
            args["review"] = json!(false);
            assert!(parse_tool_call(tool, &args)
                .err()
                .unwrap()
                .contains("AUTO_REFINE_REQUIRES_REVIEW"));
        }

        let first = json!({"type":"illustrate","pageId":"p1","regionId":"image-1","autoRefine":{"maxAttempts":3}});
        let second = json!({"type":"illustrate","pageId":"p1","regionId":"image-2"});
        assert!(parse_legacy_batch(&[first.clone(), second])
            .unwrap_err()
            .contains("AUTO_REFINE_REQUIRES_SINGLE_TARGET"));
        let scene = json!({"type":"regions","pageId":"p1","edits":[{"id":"image-1","kind":"image","action":"update","scene":"New scene.","fit":"contain"}]});
        let normalized = parse_legacy_batch(&[scene, first]).unwrap();
        assert_eq!(normalized["actions"][0]["edits"][0]["fit"], "contain");
        assert!(normalized["actions"][0]["edits"][0].get("scene").is_none());
        assert_eq!(normalized["actions"][1]["scene"], "New scene.");
    }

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
    fn horizontal_text_placement_uses_the_same_tool_contract() {
        for x in [-0.12, 0.17] {
            let text = json!({
                "id":"text-1", "kind":"text","action":"update","rect":{"x":x,"width":0.9}
            });
            assert!(valid_region_edit(&text));
            let image = json!({
                "id":"image-1", "kind":"image","action":"update","rect":{"x":x,"width":0.9}
            });
            assert!(!valid_region_edit(&image));
        }
        assert!(!valid_region_edit(&json!({
            "id":"text-1", "kind":"text", "action":"update", "language_rect":{"x":-0.15,"width":0.1}
        })));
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
            let edit = json!({"id":"text-1","kind":"text","action":"update","auto_height":hidden,"language_rect":{"height":0.2},"rotation":-32.5});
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
            json!({"id":"image-1","kind":"image","action":"update","rotation":30}),
            json!({"id":"text-1","kind":"text","action":"update","rotation":181}),
            json!({"id":"text-1","kind":"text","action":"remove","rotation":0}),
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
    fn restyle_tool_normalizes_to_one_reviewed_illustration_with_exact_style_source() {
        assert_eq!(
            plan(
                "restyle_illustration",
                json!({"pageId":"p1","styleSource":"project"})
            ),
            json!({"actions":[{"type":"illustrate","pageId":"p1","instructions":"","review":true,
                "restyle":{"styleSource":"project","maxAttempts":2}}]})
        );
        let reference = format!("style-ref-{}.jpg", "a".repeat(64));
        for max_attempts in [1, 5] {
            assert_eq!(
                plan(
                    "restyle_illustration",
                    json!({"pageId":"p1","regionId":"image-2",
                    "styleSource":"attachments","styleAttachmentFilenames":[reference],
                    "maxAttempts":max_attempts,"instructions":"Keep both children walking."})
                ),
                json!({"actions":[{"type":"illustrate","pageId":"p1","regionId":"image-2",
                    "instructions":"Keep both children walking.","review":true,"restyle":{
                    "styleSource":"attachments","styleAttachmentFilenames":[reference],"maxAttempts":max_attempts}}]})
            );
        }
    }

    #[test]
    fn restyle_tool_rejects_unsafe_style_inputs_and_incompatible_illustration_options() {
        let reference = format!("style-ref-{}.png", "b".repeat(64));
        for fields in [
            json!({"styleSource":"project","styleAttachmentFilenames":[reference]}),
            json!({"styleSource":"attachments"}),
            json!({"styleSource":"attachments","styleAttachmentFilenames":[]}),
            json!({"styleSource":"attachments","styleAttachmentFilenames":[reference,reference]}),
            json!({"styleSource":"attachments","styleAttachmentFilenames":["../p1.png"]}),
            json!({"styleSource":"attachments","styleAttachmentFilenames":["p1.png"]}),
            json!({"styleSource":"otherPage"}),
            json!({"styleSource":"project","maxAttempts":0}),
            json!({"styleSource":"project","maxAttempts":6}),
            json!({"styleSource":"project","maxAttempts":2.5}),
            json!({"styleSource":"project","candidateId":"stale-candidate"}),
            json!({"styleSource":"project","review":false}),
            json!({"styleSource":"project","scene":"Apply before drawing"}),
            json!({"styleSource":"project","autoRefine":{"maxAttempts":2}}),
        ] {
            let mut arguments = fields;
            arguments["pageId"] = json!("p1");
            assert!(
                parse_tool_call("restyle_illustration", &arguments).is_err(),
                "{arguments}"
            );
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
                "edit_script_structure",
                "paginate",
                "set_page_layout",
                "edit_page_regions",
                "transfer_artwork",
                "generate_page",
                "generate_region",
                "restyle_illustration",
                "edit_character",
                "generate_character",
                "extract_characters",
                "set_style",
                "save_style_references",
                "generate_style",
                "start_style_fit",
                "list_style_fits",
                "get_style_fit",
                "cancel_style_fit",
                "continue_style_fit",
                "save_fitted_style",
                "list_style_profiles",
                "apply_style_profile",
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
