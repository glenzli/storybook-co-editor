---
name: storybook-co-edit
description: Read and edit the current picture book, inspect artwork and page layouts, or request page, character, and style illustrations with Storybook Co-Editor's tools.
---

Use the user's existing `storybook` MCP connection. Storybook Co-Editor must be running with a project open in the editor. If the tools are missing, direct the user to **Settings → AI support → Install to Codex** in Storybook Co-Editor, then have them start a fresh Codex session. The app handles the access token through that connection.

1. Call `get_editor_context({})` to read the live book, selected page, available fonts, character cards and pending illustration candidates. Address pages with `pages[].id` and candidates with the IDs from the context. Page numbers and indexes are for display. Use `workspaceId`, `lastModified`, and `language` from the context as `workspace_id`, `expected_last_modified`, and `language` for subsequent tools. If scope or revision changes, reread the context and verify the intended target before acting.
2. For visual review, call `get_page_images` with the needed `pageIds`. Use `rendered: true` to judge the composite illustration and text layout, or the default `false` to inspect the original artwork. Image results are labeled by page and source. When a request requires the original manuscript, use `get_manuscript`.
3. Use `edit_pages` for one or more reader captions, scene descriptions, typography and reversible image adjustments. Supply only the changed fields in each `changes` object. `edit_cover` changes the cover title and author byline independently. `edit_character` changes an existing reusable character description and `set_style` updates the reusable book-wide textual art direction.
4. Use `paginate` to propose new pages, which the editor reviews before adoption. Use `generate_page` for one book-page illustration. Supply `scene` when changing its visual description, `instructions` for the requested artwork, and an exact `candidateId` from current context when refining a pending candidate. Illustrations default to review. Choose `review: false` only for an initial missing illustration when the user requests immediate adoption.
5. Use `generate_character` or `generate_style` for independent reference image proposals. `save_style_references` stores selected existing body page artwork or explicit reference assets. `extract_characters` saves cards from one illustrated page. Read that page's artwork first if providing crop coordinates. Use `show_target` for navigation, and `ask_user` for a required clarification.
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

The legacy `preview_editor_page` and `edit_storybook` names remain available. Legacy flat editing actions use the shared editor operation validation, and pagination and illustration requests follow the review-first workflow. Illustration requests target one page at a time. If the queue is unavailable, direct the user to enable AI and choose a Codex model in the desktop editor. Importing new local manuscript or reference files and adopting candidates happen in the desktop editor.
