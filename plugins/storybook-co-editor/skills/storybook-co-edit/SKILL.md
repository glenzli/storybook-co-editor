---
name: storybook-co-edit
description: Read and edit the current picture book, arrange and edit independent image and text regions, inspect artwork and page layouts, or request illustrations with Storybook Co-Editor's tools.
---

Use the user's existing `storybook` MCP connection. Storybook Co-Editor must be running with a project open in the editor. If the tools are missing, direct the user to **Settings → AI support → Install to Codex** in Storybook Co-Editor, then have them start a fresh Codex session. The app handles the access token through that connection.

1. Call `get_editor_context({})` to read the live book, selected page and region, available fonts, character cards and pending illustration candidates. Address a physical page with `pages[].id` and a region with that same page ID and `pages[].regions[].id`. Page numbers and indexes are for display. Use exact candidate IDs from the current context. Pass the context's `workspaceId`, `lastModified`, and `language` as `workspace_id`, `expected_last_modified`, and `language` for subsequent tools. If scope or revision changes, reread the context and verify the intended target before acting.
2. For visual review, use `get_page_images` with `rendered: true` and the needed `pageIds` to see all image and text regions in the page. Use `rendered: false` for original artwork on a legacy single-picture page. For a composed page, call `get_region_image` with the exact `pageId` and `regionId` to inspect one original illustration or with its current `candidateId` to inspect a pending result. When a request requires the original manuscript, use `get_manuscript`.
3. Use `edit_pages` for sparse page-level reader text, scene descriptions and legacy typography or image adjustments. Use `set_page_layout` to choose `single`, `columns`, `rows`, `grid`, `diagonal-down`, `diagonal-up`, or `free` on a physical page. The diagonal presets arrange rectangular illustrations and opposing captions from top to bottom, starting at the upper left for `diagonal-down` or upper right for `diagonal-up`. Existing regions and their content are preserved when changing presets. Use `edit_page_regions` to create, change, or remove exact image and text regions. Each edit supplies `id`, `kind` (`image` or `text`), and `action` (`create`, `update`, or `remove`). A creation supplies a new region ID, a name and a full page-relative `rect` with `x`, `y`, `width`, and `height`. The rectangle has a top-left origin, positive size, and stays within the normalized 0–1 page bounds. Updates are sparse. Image fields include `scene`, `fit`, and `adjustments`. Text fields include `text`, `style` (using keys such as `font_size` and `text_align`), and the optional edition-specific `language_rect`. Use `clear_language_rect: true` to restore shared geometry for that edition. Captions occupy separate script slots such as `[1]`, `[1.2]`, and `[Cover.2]`. Artwork and base geometry are shared by editions. Text and typography belong to the selected language. `edit_cover` still changes the cover title and author byline independently. `edit_character` changes an existing reusable character description and `set_style` updates the reusable book-wide textual art direction.
4. Use `paginate` to propose new pages for review. For a legacy single-picture page, request one illustration with `generate_page`. For a composed page, use `generate_region` with the exact page and image region IDs. A single request can explicitly create a layout, edit its regions, and request each needed independent illustration. Use the projected IDs from receipts and refresh the live context after an applied edit changes its revision. Supply `scene` for the proposed visual direction, `instructions` for artwork generation, and an exact current `candidateId` when refining a pending result. Each region's artwork and proposed scene are adopted together. Illustrations default to review. Choose `review: false` only for an initial missing illustration when the user requests immediate adoption.
5. Use `generate_character` or `generate_style` for independent reference image proposals. `save_style_references` stores selected existing body page artwork or explicit reference assets. `extract_characters` saves cards from one illustrated page. Read that page's artwork first if providing crop coordinates. Use `show_target` for navigation, including a region target with `kind: "region"`, `pageId`, and `id`. Use `ask_user` for a required clarification.
6. Check the returned tool receipt. `applied` reports an editor operation, `review` reports a pending proposal, `queued` reports an illustration request admitted to the queue, and `clarify` returns the actual question and options. Present the result to the user and keep the requested scope. The editor shows progress and allows adoption of candidates.

For example, use values from the latest editor context. This call applies a copy edit and a caption color together.

```json
{
  "workspace_id": "<workspaceId>",
  "expected_last_modified": "<lastModified>",
  "language": "<language>",
  "edits": [{ "pageId": "<pageId>", "changes": {"text":"At dusk, Mica found the lantern.","color":"#2C2020"} }]
}
```

Send the illustration as `generate_page` after rereading the editor context if the first edit changed it.

```json
{
  "workspace_id": "<workspaceId>",
  "expected_last_modified": "<new lastModified>",
  "language": "<language>",
  "pageId": "<pageId>",
  "scene": "Mica discovers a lantern at dusk beneath a cedar tree.",
  "instructions": "Use the established illustration style and warm lantern light."
}
```

For a multi-region page, call `set_page_layout` with the page ID and a preset such as `columns`. Read its returned region IDs, then edit the desired caption and image direction with `edit_page_regions` and request that illustration with `generate_region`. For example, the first split commonly creates `image-1`, `image-2`, `text-1`, and `text-2`. Confirm the actual IDs from the receipt or live context.

The legacy `preview_editor_page` and `edit_storybook` names remain available. Legacy flat editing actions use the shared editor operation validation, and pagination and illustration requests follow the review-first workflow. One illustration request targets one page or image region. Multiple explicitly requested regions on the same page each receive their own illustration request. If the queue is unavailable, direct the user to enable AI and choose a Codex model in the desktop editor. Importing new local manuscript or reference files and adopting candidates happen in the desktop editor. Older releases may expose only the original page-level tools. Check the live editor tool catalog.
