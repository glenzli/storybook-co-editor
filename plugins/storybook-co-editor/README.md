# Storybook Co-Editor for Codex

Plugin version 0.5.0 supports the shared editing tools in Storybook Co-Editor 1.11.0, including scoped illustration revisions, iterative style fitting, and the local style library.

1. In Storybook Co-Editor 1.11.0 or later, open a project and choose **Settings → AI support → Install to Codex** to register the app's local `storybook` MCP connection.
2. From the Storybook Co-Editor repository, register this local plugin catalog.

   ```sh
   codex plugin marketplace add ./plugins/storybook-co-editor
   ```

3. Restart the desktop client. In the Plugins Directory, choose **Storybook Co-Editor Local** and install **Storybook Co-Editor**. Start a local Codex session and invoke the plugin or ask it to read the selected page. Keep the Storybook editor open. [Codex local plugin instructions](https://developers.openai.com/plugins/build/plugins#add-a-marketplace-from-the-cli)

The plugin provides the editor-tool skill for the app’s existing MCP registration. The app exposes the same canonical editor tool catalog to built-in Codex, optional AGY/Gemini, and MCP, including page and manuscript reads, sparse edits, navigation, clarification, pagination, and image or reference requests. To enable illustration requests from an external session, turn on AI in Storybook Co-Editor and configure a suitable Codex model for illustration requests in the Studio. The editor returns application, review, or queue receipts and handles image generation and candidate adoption.

For multiple open editor windows, the stable MCP endpoint remains `http://127.0.0.1:14320/mcp`. Call `list_open_projects` to discover each book and its `workspace_id`. Use `select_project({"workspace_id":"…"})` to bind the session for unscoped tools. `get_editor_context` also accepts `workspace_id` for a direct read of any open book. An initial unscoped read can bind the sole open book. If the bound book closes, select another explicitly. Pass the exact workspace ID, revision and language to canonical scoped tools, and reread the current context if an operation has no confirmed receipt. Each window uses a separate private editor service. When the public endpoint's owner closes, another running instance can take over the same endpoint with the existing external token.

The editor supports independent image and text regions on a single physical page. Use `get_editor_context` to identify the selected language, page, and region, `set_page_layout` to choose a layout, and `edit_page_regions` to create or update its contents. Review the complete page with `get_page_images` and `rendered: true`, or inspect a specific illustration with `get_region_image`. Use `generate_region` to create or refine that illustration with its exact page and region IDs. Several explicitly requested image regions on the same page can be generated and reviewed independently. For the original single-picture workflow, `generate_page` remains available.

The current context interface defaults to selected-page text and scene, a compact book index, and candidate IDs. Request needed data using `parts` and `pageIds`, or `scope: "book"`. For the complete editor context use `{"scope":"book","parts":["all"]}`. For a font search use `{"parts":["fonts"],"fontQuery":"Noto"}` and continue with `fontPagination.nextOffset`. `describe_editor_tools` returns the full definitions for named tools without requiring a project scope. `get_manuscript` reads the saved source in Unicode-character segments; continue using `nextOffset`. The native editor's private chat history and turn attachments are unavailable to external MCP clients.
