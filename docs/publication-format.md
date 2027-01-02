# Web publication format

Storybook Co-Editor exports a finished multilingual book as a `.scpub` ZIP archive:

```text
manifest.json
pages/
  0001.webp
  0002.webp
```

The exporter uses `20270101.01` when at least one language edition includes a text image overlay. Layouts with more than two story text layers or region clipping use `20261222.01` if they need no overlay. Other books use `20260908.02`. Format versions use `YYYYMMDD.NN`, starting with `01` for each date. An emitted version is never reassigned to a different schema. Readers accept explicitly supported versions instead of inferring compatibility from date order.

Page artwork is shared by every language. Text and publication metadata are stored separately for each language.

## Manifest

`manifest.json` is UTF-8 JSON with:

- `format`: `storybook-publication`
- `formatVersion`: `20260908.02`, `20261222.01`, or `20270101.01`
- `createdAt`: export time in ISO 8601 form
- `defaultLanguage`: the BCP 47 language shown first by readers
- `languages`: language-specific publication metadata, page roles, and frozen text layers
- `canvas`: page width and height in canvas pixels
- `fontPack`: shared webfont registry contract
- `pages`: ordered shared page artwork
- `resources`: packaged resource paths, media types, byte sizes, and SHA-256 digests
- `integrity`: manifest content digest

Each entry in `pages` contains a stable page ID, order, and text-free WebP image. All composed image regions are rendered together into this shared artwork. Image backgrounds, scale, crop, offset, and individual adjustments are baked into the WebP once.

Each entry in `languages` contains:

- `language`: BCP 47 language tag
- `publication`: title, contributors, description, keywords, publisher, date, copyright, license, identifiers, and reading direction for that language
- `pages`: an ordered, nonempty subset of the shared pages, linked by ID, containing its role and frozen `textLayers`. Every shared page is referenced by at least one language; duplicate, unknown, or out-of-order IDs are invalid. Earlier versions require a complete one-to-one list.

A language page uses the same ID as its shared artwork page. Each text layer records its source text, frozen line positions, maximum text width, anchor, font, size, color, outline or halo, and optional panel or wash backdrop. Both legacy painted washes and soft washes include a frozen path and feather radius. Version `20260908.01` added `style.backdropPigment`: `null` for untextured effects, or an ordered array of frozen paint passes. Each pass contains `path`, `opacity` (0–1), `blur` (canvas pixels), `clip` (boolean), and `strokeWidth` (positive canvas pixels or `null` for fill). Render passes in array order with the parent `backdropColor`; use `backdropPath` as a clip only when `clip` is true. Apply opacity to each pass, blur its fill/stroke, then clip the result. When pigment passes exist, they replace the single flat backdrop fill. Draw halo/outline/text afterward. No seed or procedural rerendering is required by readers. Text layout and readability treatment may differ between languages and pages.

Story text layers use `style.align: "center"` and freeze each line's measured center in its `x` coordinate. A left- or right-aligned paragraph in the editor therefore retains its visible alignment in existing readers, using the same `{text, x, y}` line schema. The paragraph-wide position and backdrop remain centered on its measured block bounds. The editable project retains the original alignment setting.

A soft wash freezes two unclipped fill passes sharing a rounded contour, with their separate blur and opacity values. The resolved tint and strength are included in the parent `backdropColor`. Readers use that color directly, including any tint obtained by local artwork sampling in the editor. The existing `backdropPigment` array carries the two passes without a publication schema change.

Pages marked as print-only in the source project are omitted from the shared page list and from every language. Remaining page resources are numbered contiguously.

## Fonts

Books refer to the shared versioned font registry:

```json
{
  "id": "glenzli-books-webfonts",
  "version": "2",
  "compatibility": "storybook-co-editor-fonts-v2"
}
```

`style.font` is the logical registry font ID and `style.fontWeight` is its numeric weight. Font files are not copied into a book. Pack 2 adds `Yozai` light/regular, `Xiaolai` regular, and the light weight of `LXGW WenKai`; readers must not silently substitute a different font because frozen line geometry depends on both family and weight metrics.

## Integrity and paths

All resource paths are relative, use `/`, and remain under `pages/`. Absolute paths, `..`, backslashes, duplicate entries, and undeclared files are rejected.

`resources[].sha256` covers the exact resource bytes. `integrity.publicationSha256` covers the manifest with `integrity` removed, encoded as compact UTF-8 JSON with object keys recursively sorted and array order preserved.

## Consumer update

Readers and importers need to support the version of each package, font pack 2, `style.fontWeight`, shared `pages`, language-specific `languages[].pages`, and the resolved text readability fields. Packages using `20270101.01` also need the text image rendering described below.

## Excluded state

The package does not contain source file paths, original images, trash, editing adjustment values, AI sessions or candidates, print settings, electronic PDF settings, or project history. Editable work remains in `.scproj`; PDF remains a separate single-language export.

The expanded example is in [`fixtures/publication-20260908.02`](../fixtures/publication-20260908.02).

Manifest integrity hashes the canonical JSON without the top-level `integrity`
field. Object keys use UTF-16 lexical order; arrays retain order. The exporter
writes numbers using JavaScript `JSON.stringify`. Native validation preserves
these numeric tokens when sorting and compacting the manifest, avoiding a lossy
floating-point parse/serialize round trip. SHA-256 verification remains mandatory.

Previously emitted `20260906.02` packages remain valid with their single-color washes. Their schema and fixtures are unchanged.


## Copyright pages (20260908.02)

The electronic copyright-page setting is honored per language: `none` omits it;
`electronic` and `all` include it when publication metadata exists. A shared
white copyright artwork page is inserted after the cover, or after the title
page when present. Languages which omit it skip its ID in their page sequence.
Page counts in readers use the selected language's sequence, not resource count.

Its role is `copyright`. Each localized label, value, and rights paragraph is a
frozen text layer produced by the same measured layout as the PDF copyright page.
No consumer-side metadata layout or translation is needed. Thin rules use the
existing panel-backdrop rectangles. Copyright text uses stable `copyright-N` IDs;
text layer IDs are now bounded safe strings, rather than only `main`/`author`.
`style.align` supports `left` and `center`. Required `style.baseline` is `top` or
`bottom`, rendered as SVG `text-before-edge` or `text-after-edge`; older packages
implicitly use `bottom`. Frozen line coordinates are authoritative; the legacy
`position.anchor` remains `center-bottom` for compatibility and is not used to
reflow text. Copyright typography uses 400, 500, and 600 weights; a missing bundled
weight is synthesized, as it is by the existing Canvas PDF renderer.

Previously emitted `20260908.01` pigment packages remain unchanged and supported.

## Multi-region captions (20261222.01)

Each non-copyright page may contain up to 16 independently positioned text
layers per edition. Copyright pages retain their existing 128-layer limit.
Layers use the same frozen text schema as `20260908.02`, in drawing order.
Layer IDs are unique within each edition page, between one and 64 characters,
and match `^[A-Za-z0-9][A-Za-z0-9_-]*$`. They identify independent text regions;
their positions, styles, line breaks, and readability effects can differ by
edition. The publisher renders every text region into its own frozen layer.
The optional `textLayers[].clip` object has `x`, `y`, `width`, and `height`
in absolute canvas pixels. Coordinates must be finite, dimensions must be
positive, and the entire rectangle must remain within the canvas. The reader
clips the entire layer to this rectangle, including its backdrop, outline,
halo, and text. A layer without the field uses the original unclipped rendering.
At soft line breaks, wrap-eligible whitespace may be omitted from the frozen
line text. The layer's source text preserves the caption.
The exporter must report any exceeded limit to the user. All text remains in
the editable project.
Shared artwork, page subsets, copyright pages, and integrity behavior follow
`20260908.02`.

## Rendered text overlays (20270101.01)

A story page in a language edition may supply an optional `textImage` for precise typography, including rotation, styled text ranges, and optical spacing. Its lossless transparent WebP uses the full canvas dimensions and is named `pages/text-<edition-number>-<page-number>.webp`. Both numbers start at 1. The image follows the same path, size, media type, and digest checks as shared artwork.

When present, place this image over the shared artwork and use it for the visible text rendering. Keep `textLayers` available for text access. The same shared base image serves all editions, and copyright pages continue to render from their text layers.
