# Storybook Co-Editor for Codex

Plugin version 0.3.0 supports the page layout and region tools in Storybook Co-Editor 1.9.0.

1. In Storybook Co-Editor 1.9.0 or later, open a project and choose **Settings → AI support → Install to Codex** to register the app's local `storybook` MCP connection.
2. From the Storybook Co-Editor repository, register this local plugin catalog.

   ```sh
   codex plugin marketplace add ./plugins/storybook-co-editor
   ```

3. Restart the desktop client. In the Plugins Directory, choose **Storybook Co-Editor Local** and install **Storybook Co-Editor**. Start a local Codex session and invoke the plugin or ask it to read the selected page. Keep the Storybook editor open. [Codex local plugin instructions](https://developers.openai.com/plugins/build/plugins#add-a-marketplace-from-the-cli)

The plugin provides the editor-tool skill for the app’s existing MCP registration. The app exposes the same canonical editor tool catalog to built-in Codex and MCP, including page and manuscript reads, sparse edits, navigation, clarification, pagination, and image or reference requests. To enable illustration requests from an external session, turn on AI in Storybook Co-Editor and choose a Codex model in the Studio. The editor returns application, review, or queue receipts and handles image generation and candidate adoption.

The editor supports independent image and text regions on a single physical page. Use `get_editor_context` to identify the selected language, page, and region, `set_page_layout` to choose a layout, and `edit_page_regions` to create or update its contents. Review the complete page with `get_page_images` and `rendered: true`, or inspect a specific illustration with `get_region_image`. Use `generate_region` to create or refine that illustration with its exact page and region IDs. Several explicitly requested image regions on the same page can be generated and reviewed independently. For the original single-picture workflow, `generate_page` remains available.
