# Storybook Co-Editor for Codex

1. In a development build of Storybook Co-Editor, open a project and choose **Settings → AI support → Install to Codex** to register the app's local `storybook` MCP connection.
2. From the Storybook Co-Editor repository, register this local plugin catalog.

   ```sh
   codex plugin marketplace add ./plugins/storybook-co-editor
   ```

3. Restart the desktop client. In the Plugins Directory, choose **Storybook Co-Editor Local** and install **Storybook Co-Editor**. Start a local Codex session and invoke the plugin or ask it to read the selected page. Keep the Storybook editor open. [Codex local plugin instructions](https://developers.openai.com/plugins/build/plugins#add-a-marketplace-from-the-cli)

The plugin contains the page-editing skill and uses the app's existing MCP registration. To enable illustration requests from that session, turn on AI in Storybook Co-Editor and choose a Codex model in the Studio. The editor handles image generation and review.
