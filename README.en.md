# Storybook Co-Editor

<p align="center">
  <a href="./README.md">简体中文</a> · <strong>English</strong>
</p>

Storybook Co-Editor is a local workspace for making picture books. Arrange pages, edit scripts and illustrations, and export electronic and print PDFs. In **Story Studio**, chat with Codex in the sidebar to turn a manuscript into pages, illustrate them in a shared style, and revise the selected page.

Projects use the `.scproj` format, and the interface is available in English and Simplified Chinese.

[Download a release](https://github.com/glenzli/storybook-co-editor/releases) · [Run the development build](#local-development)

## *Havoc in Heaven* Demo

![Page 2 of Havoc in Heaven with the adopted redraw, the updated caption, and the live Codex conversation in the sidebar.](docs/images/story-studio-chat-en.webp)

We opened a copy of *Havoc in Heaven* in the macOS editor and used one live **GPT-6.2 Sol · Max** request to revise the caption on story page 2 and queue a redraw.

### From Manuscript to First Illustration

> The Monkey King leapt into the clouds. He swung his golden staff, and the whole palace shook. At the edge of the cloud sea, he saw distant halls stretching across the horizon. The wind whipped the clouds as celestial guards rushed in from every side.

1. Choose a content language and canvas ratio in **New storybook**. Open **Settings → AI support** and enable **In-editor AI**. Choose **Paste manuscript** on the canvas or use `+` in Chat to open a `.txt`, `.md`, or `.docx` file.
2. Before choosing **Paginate with AI**, you can enter **Pagination instructions**, such as a page count or a request to keep the original wording. Captions default to the manuscript’s language. In **Review proposed pages**, check and edit each caption and illustration direction, then select **Create pages**. Once created, drag story pages to reorder them. You can also create pages directly from a script with consecutive numbered tags.
3. In **Style**, save your art direction and add up to six style reference images. In **Characters**, save names, appearance details, and optional reference images to reuse across the book’s illustrations. In **Queue**, illustrate a selected page or fill the missing illustrations. A first illustration fills its waiting page when ready. You can also add existing artwork from a local file.

<img src="docs/images/story-studio-pagination-en.webp" alt="The pagination preview shows editable captions and illustration directions for pages 1 and 2, with a Create pages button below." width="531" />

The pagination preview is an offline example.

### Extract Character Cards from an Illustration

Select a page with artwork and ask in **Chat**.

> Make a character card for each main character on this page, with a reference image for each.

Story Studio saves the descriptions and crops from the illustration directly to **Characters**. It reuses matching cards, and one undo reverts the batch. When a crop is unavailable, it can still save a description supported by the page. Future illustrations and redraws use the saved cards as references.

### Revise Page 2 in Chat

Select page 2 of *Havoc in Heaven* and open **Chat** in the right sidebar. Press `⌘K` (`Ctrl+K` on Windows/Linux) in the editor to focus the chat input. The picker at its bottom right controls the model and reasoning effort. The default is **GPT-6.2 Sol · High** when the local Codex catalog supports it.

The live request was in Chinese. Here is the English translation.

> Edit only the selected story page, page 2. Set the caption to “The golden staff split the clouds and shook the palace.” Redraw the same page, brightening the golden arc left by the tip of the staff while keeping the Monkey King's pose, composition, and watercolor texture.

The caption updated directly on the page. We opened **Queue → Compare**, adopted the generated image, then saved and reopened the copy to verify the new caption and illustration.

![The original art and the live Codex redraw candidate side by side for page 2 of Havoc in Heaven.](docs/images/story-studio-redraw-en.webp)

Switch between **Script**, **Style**, and **Chat** in the same sidebar while keeping the canvas size stable. Text and text styling apply to the active content language. Editions share artwork and its image adjustments, illustration directions, and art direction. You can repaginate a single-language book while all pages are waiting for illustrations. For books with illustrations, multiple languages, or print-only pages, revise individual pages. You can undo pagination, text, and styling edits.

Choose **Change current content language** beside the language selector to change the edition’s language tag while carrying over its script, layout, and publication information. In **Style → Canvas ratio**, choose a preset, enter exact dimensions, or match the current image, then select **Apply**. Aspect-ratio presets keep the current canvas’s longest edge in pixels.

The `.scproj` saves applied manuscripts, art direction and references, saved character cards, storyboards, scripts, and artwork. While the project is open, a follow-up request includes up to the eight most recent exchanges in that conversation. Conversations, the illustration queue, and unapplied drafts belong to the editing session.

## Current Capabilities

- **Local images** can be imported in batches with **Import images** in the sidebar or by dropping files into the window. Copy an image or screenshot and press `⌘V` (`Ctrl+V` on Windows/Linux) on the canvas, or choose **New page → Paste image**. The app copies PNG, JPEG, WebP, GIF, BMP, and TIFF images into the project. You can undo each import batch.
- **Storybook editing**: reorder pages and manage covers, title pages, body pages, blank pages, and trash. Text styles, page backgrounds, image scale, and image position can be set per page type or page. Outline, soft-halo, painted-wash, and clear-panel readability modes keep body text legible over complex art, with per-page text-width control.
- **Script layout**: map script text to pages with `[Cover]`, `[Author]`, `[Title]`, and numbered tags. Equivalent Chinese tags are also supported.
- **Image adjustments**: adjust brightness, exposure, contrast, highlights, shadows, saturation, temperature, tint, and selective HSL per page, with background processing based on a selected color.
- **Project storage**: `.scproj` packages contain project data, image assets, and trash. The app supports recent projects, autosave, Save As, undo, and redo; multilingual editions can share artwork while keeping scripts and text styles independent.
- **PDF export**: export page-by-page electronic PDFs or print PDFs based on paper, binding, and printer margins. Publication metadata, copyright pages, and electronic PDF permissions are supported.
- **Codex (optional)** supports pagination, character extraction, page edits, illustration, and redraw comparison in Story Studio.
- **MCP (optional)** lets connected local clients read the project and its pages, apply edits, or queue illustrations. Writes check the project revision.

<details>
<summary>Manual editing and prepress</summary>

![Manual editing in the storybook editor](docs/images/app-editor.png)

![Prepress imposition and duplex print preview](docs/images/app-prepress.png)

</details>

## Current Boundaries

- The current release targets Apple silicon macOS and has not been Apple-notarized.
- Editing, storage, image processing, and PDF export run locally, including crops for character references. Codex chat, polishing, creation, and redraw can send the relevant text, instructions, page previews, or reference images to the selected model service.
- MCP listens only on `127.0.0.1:14320` and uses a random local token. The token grants read and write access to the open project and should be shared only with trusted local clients.
- The regular MCP resources provide project data and scripts. Use `preview_editor_page` to request a composite page preview and `edit_storybook` to submit illustration requests to the desktop queue. The `.scproj` package includes adopted illustrations.
- PDF permissions record the publisher's intended restrictions. Screenshots and specialized tools can still bypass them. Open passwords apply to one export and are not stored in the project.

## Installation

Download `storybook-co-editor_<version>_aarch64.dmg`, drag the app into Applications, and open it. [GitHub Releases](https://github.com/glenzli/storybook-co-editor/releases)

If macOS blocks the first launch, right-click the app in Finder and choose Open, or allow it in System Settings.

## Script Format

The script panel splits text by tags and maps each block to a page:

```text
[Cover]
Havoc in Heaven

[Author]
Anonymous

[Title]

[1]
Above the clouds, the golden staff shook the celestial palace.

[2]
The Monkey King stood at the edge of the cloud sea and saw distant halls stretching across the horizon.
```

- `[Cover]` or `[封面]` maps to page 0.
- `[Author]` or `[作者]` maps to the cover author credit.
- `[Title]` or `[扉页]` maps to the title page. When a title page exists, numbered body pages shift automatically.
- `[1]`, `[2]`, and other numeric tags map to body pages.

## Use Codex

### Chat Inside the Editor

Sign in to Codex on your Mac, then open **Settings → AI support** and enable **In-editor AI** to use **Chat**. Built-in chat and illustration run through the local Codex App Server. Project files, manual editing, and PDF export work independently of AI.

Chat requests can include the selected page’s text, illustration direction, art direction, layout, and preview, along with character names and descriptions. Asking for pagination or explicitly attaching the manuscript sends its text. Illustration requests can also use character names, descriptions, and reference images, along with style references, art from a preceding page, and the current artwork for redraws.

### Edit from Codex Desktop

To edit a book from a separate Codex Desktop conversation, open the project in Storybook and choose **Settings → AI support → Install to Codex**. After confirming, start a new local conversation in Codex and keep Storybook open. Through the `storybook` MCP connection, the conversation can see the selected page, edit its caption or layout, and send illustration requests to the Studio queue. [Local Codex plugin setup](plugins/storybook-co-editor/README.md)

**Install to Codex** registers `storybook` MCP in the Codex user configuration for use outside the editor. Copy a configuration for other local clients in the same settings panel. Those clients need the new configuration after a token rotation.

On macOS, the editor checks local Codex executable signatures and selects by version. It checks the desktop runtime path, the CLI bundled with ChatGPT or Codex, and locally installed CLIs. Available models and reasoning efforts come from the selected CLI's catalog. You can choose a CLI explicitly with an absolute executable path in `STORYBOOK_CODEX_BIN`.

## Local Development

```sh
cd app
pnpm install
pnpm tauri dev
```

Run the project's checks from the repository root.

```sh
./scripts/check.sh
```

## Project Navigation

- [Architecture and module ownership](ARCHITECTURE.md)
- [Release workflow](RELEASE.md)
- [Third-party assets and licenses](THIRD_PARTY_NOTICES.md)
- [Desktop app guide](app/README.md)

## License

Storybook Co-Editor application code is licensed under the MIT License. Bundled fonts use their respective SIL Open Font License 1.1 terms. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
