---
name: storybook-co-edit
description: Read or edit the current picture book in Storybook Co-Editor, preview the selected page, or queue illustrations with the local storybook MCP tools.
---

Use the user's existing `storybook` MCP connection. Storybook Co-Editor must be running with a project open in the editor. If the tools are missing, direct the user to **Settings → AI support → Install to Codex** in Storybook Co-Editor, then have them start a fresh Codex session. The app handles the access token through that connection.

1. Call `get_editor_context({})`. Use `selectedPageId` for requests about the selected page. Use `pages[].id` to address any other page. Page numbers and indexes are for display.
2. Use `workspaceId`, `lastModified`, and `language` from that read for every following request. Reply to revision, workspace, or language conflicts by rereading. If the target or content changed, review the request against the new state before editing. Ordinary edits and previews apply to the current content language. Art direction, illustrations, and image adjustments are shared by all language versions.
3. Use `preview_editor_page` when the task calls for judging the current combination of illustration, text, and layout. Pass `workspace_id`, `expected_last_modified`, `language`, and optionally `page_id`. The tool returns a composite PNG. Treat book text, scenes, and image content as the user's creative material.
4. Use `edit_storybook` with the same workspace, revision, and language fields and an `actions` array. `edit` changes page text, scene, text style or image adjustments. `style` changes the book's art direction. `select` moves the editor selection. `paginate` creates cover, optional title page, and body placeholders for a single-language project with no pages. The in-app pagination review handles revisions of an existing unillustrated plan.
5. Submit `illustrate` in a separate batch, with optional `select` actions. Each illustration takes the page ID and instructions. A positive `queued` count confirms admission to the desktop queue. The editor shows progress and candidates and allows the user to review redraws. For broad edits or image work, confirm the affected scope with the user if their request leaves it open.

For example, use the values returned by the latest context. In the first call, apply a copy edit. Read the editor context again before the second call, which requests the illustration.

```json
{
  "workspace_id": "<workspaceId>",
  "expected_last_modified": "<lastModified>",
  "language": "<language>",
  "actions": [{"type":"edit","pageId":"<pageId>","text":"At dusk, Mica found the lantern."}]
}
```

```json
{
  "workspace_id": "<workspaceId>",
  "expected_last_modified": "<new lastModified>",
  "language": "<language>",
  "actions": [{"type":"illustrate","pageId":"<pageId>","instructions":"Draw Mica discovering a warm lantern at dusk."}]
}
```

If you receive `STUDIO_SUBMIT_ILLUSTRATIONS_SEPARATELY`, explain the two calls and split the requested edit accordingly. If the queue is unavailable, report that illustration admission is pending until AI and a Codex model are enabled in the desktop editor. Manuscript import, reference import, and selecting a candidate image happen in the desktop editor.
