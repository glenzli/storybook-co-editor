# Storybook Co-Editor

<p align="center">
  <a href="./README.md">简体中文</a> · <strong>English</strong>
</p>

Storybook Co-Editor is a local workspace for making picture books. Arrange pages, edit scripts and illustrations, and export electronic PDFs, print PDFs, or web publication packages. **Story Studio** in the sidebar provides an optional shared Codex conversation for manuscript pagination, book-wide art direction and character design, and page-by-page text, storyboard, and illustration edits.

Projects use the `.scproj` format, and the interface is available in English and Simplified Chinese.

[Download a release](https://github.com/glenzli/storybook-co-editor/releases) · [Run the development build](#local-development)

## *Havoc in Heaven* Demo

![Story page 2 of Havoc in Heaven, its caption, and the Codex conversation in the sidebar.](docs/images/story-studio-chat-en.webp)

The 1.8.0 demo uses a copy of the Chinese edition of *Havoc in Heaven* in the macOS editor. One live **GPT-6.2 Sol · High** conversation revises the caption on story page 2 and produces an illustration candidate with a matching storyboard direction.

### From Manuscript to First Illustration

> The Monkey King leapt into the clouds. He swung his golden staff, and the whole palace shook. At the edge of the cloud sea, he saw distant halls stretching across the horizon. The wind whipped the clouds as celestial guards rushed in from every side.

1. Choose a content language and canvas ratio in **New storybook**. The new book includes editable cover and title-page placeholders, both included in electronic editions by default. Open **Settings → AI support** and enable **In-editor AI**. Paste the manuscript in **Conversation → Script → Original manuscript**, or use `+` in the **Conversation** input to open a `.txt`, `.md`, or `.docx` file.
2. In **Original manuscript**, choose **Paginate with AI**. The manuscript is attached to the conversation. Add any pagination requirements, such as a page count or a request to keep the original wording, to the shared input and send the request. Captions default to the manuscript’s language. In **Review proposed pages**, check and edit each caption and illustration direction, or ask Codex to revise the proposal again. Choose **Create pages** when ready, then drag story pages to reorder them. You can also create pages directly from a script with consecutive numbered tags.
3. In **Conversation → Style**, save the book’s art direction and add up to six style reference images. Choose **Generate with AI** to design a standalone style reference candidate, or **Use this page** on an existing illustrated body page to save its artwork as a reference. In **Conversation → Characters → Add character**, enter a name, appearance details, and an optional reference image. Choose **Design a character** or **Draw with AI** on an existing card to request standalone character art, including front, side, and back views. Adopt reviewed references for use across the book.
4. Select a page waiting for art and choose **Generate this page** under **This page**. Edit its illustration direction and choose **Generate this page** or **Generate another** on a page with existing art to stage your unsaved direction with the new illustration. Choose **Use this version** to save both together. To add a new illustrated page, choose **New page → Create with AI** in the pages sidebar. This inserts a waiting page and targets it in the conversation. You can also import existing artwork from local files.

### Extract Character Cards from an Illustration

Select a page with artwork or target it with `@` in **Conversation**, then ask Codex.

> Make a character card for each main character on this page, with a reference image for each.

Story Studio saves the descriptions and crops from the illustration directly to **Characters**. It reuses matching cards, and one undo reverts the batch. When a crop is unavailable, it can still save a description supported by the page. Future illustrations and redraws use the saved cards as references.

### Revise Page 2 in a Conversation

Select story page 2 of *Havoc in Heaven* and enter a request in **Conversation** in the right sidebar. Type `@Page 2` and select the result to target that page explicitly. The `@` picker also supports the cover, title page, configured back cover, character cards, book script, and book style. In **Auto**, Codex resolves the target from your request and the book’s context, including the selected page.

Press `⌘K` (`Ctrl+K` on Windows/Linux) in the editor to focus the input, or use **This page → Refine** or the canvas tool **Image → AI edit image** to target the current page and its artwork. The picker at the bottom right of the input controls the model and reasoning effort. The default is **GPT-6.2 Sol · High** when the local Codex catalog supports it.

The live request was in Chinese. Here is the English translation.

> Edit only the current story page, page 2. Set the caption to “The golden staff split the sea of clouds, and the celestial palace shook.” Intensify the golden arc of the swing, keeping the Monkey King’s pose, the scene composition, and the watercolor texture. Generate a new illustration and a matching storyboard direction for the same page as a candidate for review.

The caption is updated directly on the page. When the redraw is ready, choose **Compare** on the candidate under **This page** to view both images, and expand **Proposed illustration direction** to read the updated storyboard. Choose **Use this version** to save the illustration and its direction together, or **Refine** to continue editing the candidate.

![The original art and the live Codex redraw candidate side by side for page 2 of Havoc in Heaven.](docs/images/story-studio-redraw-en.webp)

In this demo, the candidate was adopted and saved. The saved project contains the updated caption, new artwork, and matching illustration direction for page 2.

For a storyboard-only edit, try “Update only this page’s illustration direction. Put the celestial guards in the distant clouds, without redrawing the artwork.” Codex calls editor tools using the request and project context. Story Studio validates and executes the compatible operations for the turn. When Codex needs clarification about the target or the request, its question opens in the sidebar. Click an option or select **Write an answer** to enter your own reply.

## Editing and Project Settings

The right-hand **Conversation** workspace shares one input across **This page**, **Script**, **Style**, **Characters**, and **History**. In **Script**, edit the complete tagged script manually or choose **Polish in conversation** to request AI edits. The **Text** and **Image** tools above the canvas open temporary tabs in the right sidebar for text styling and current-page image adjustments. Choose **Conversation** or close the tool tab to return to the ongoing conversation and its background tasks.

In the text tool, switch between **Book title** and **Author** on the cover to edit each layer’s content, font, weight, size, line spacing, alignment, color, and placement independently. Configure the font, weight, size, and line spacing under **Body default**, override them per page, or restore them with **Use body default**. Line wrapping prefers word and East Asian character boundaries and respects common punctuation constraints. Adjust the text width, outline, halo, and soft backdrop sampled from nearby artwork for better readability. Choose **AI layout** to request typography and readability changes in the conversation. The text tool can also preview layout on pages waiting for art.

Open **Settings → Project settings** to switch, add, or remove content languages. Choose **Change current content language** to change the edition’s language tag while carrying over its script, layout, and publication information. Under **Canvas ratio** in the same dialog, choose a preset, enter exact dimensions, or match the current image, then select **Apply**. Aspect-ratio presets keep the current canvas’s longest edge in pixels.

Text, text styling, and publication metadata are specific to each content language. Editions share artwork and its image adjustments, illustration directions, art direction, and character references. You can repaginate a single-language book while all pages are waiting for art and its page structure permits replacement. For books with illustrations, multiple languages, or print inserts that need to be kept, revise individual pages. Pagination, text, and styling edits are undoable.

Every actual page, including the cover, title page, body, back cover, and print-only pages, can be edited and illustrated through Conversation. In the pages sidebar, select **Print only** from the page’s menu to exclude it from electronic PDFs and web publication packages. In Prepress, enable **Use the final image as the back cover** to designate the last page as the back cover.

The `.scproj` saves applied manuscripts, art direction and references, saved character cards, storyboards, scripts, and artwork. While the project is open, follow-up requests use the same native Codex App Server conversation thread. After resolving the current requests and candidates, choose **New conversation** in **History** and confirm clearing the previous history to start a new thread. Saved style and character references remain available to the new conversation. Conversation history, background illustration tasks, and unapplied drafts belong to the editing session.

## Current Capabilities

- **Local images** can be imported in batches with **Import images** in the sidebar or by dropping files into the window. Copy an image or screenshot and press `⌘V` (`Ctrl+V` on Windows/Linux) on the canvas, or choose **New page → Paste image**. The app copies PNG, JPEG, WebP, GIF, BMP, and TIFF images into the project. You can undo each import batch.
- **Storybook editing** includes reordering pages, managing covers, title pages, body pages, blank pages, and trash, and setting page backgrounds, image scale and position, and left, center, or right text alignment. Readability effects also include a clear panel. Existing books retain their legacy painted washes.
- **Image adjustments** include reversible per-page composition, brightness, exposure, contrast, highlights, shadows, saturation, temperature, tint, and selective HSL, with background processing based on a selected color. Common image adjustments are also available through the conversation.
- **Project storage** uses `.scproj` packages for project data, image assets, and trash. The app supports recent projects, autosave, Save As, undo, and redo.
- **Publication export** includes page-by-page electronic PDFs, print PDFs imposed for the paper and binding, and multilingual `.scpub` packages for web readers. Publication metadata, copyright pages, and electronic PDF permissions are supported.
- **Codex (optional)** provides the shared editing conversation, storyboard pagination, character extraction and design, art direction, page edits, and illustration review. **MCP (optional)** exposes the same editor tools to trusted local clients.

<details>
<summary>Manual editing and prepress</summary>

![Manual editing in the storybook editor](docs/images/app-editor.png)

![Prepress imposition and duplex print preview](docs/images/app-prepress.png)

</details>

## Current Boundaries

- The current release targets Apple silicon macOS and has not been Apple-notarized.
- Editing, storage, image processing, and publication export run locally, including crops for character references. Codex conversation, polishing, creation, and redraw can send relevant text (including attached manuscripts or saved manuscripts requested by the model), instructions, requested composite previews or original-artwork thumbnails, designated unadopted candidates, or reference images to the selected model service.
- MCP listens only on `127.0.0.1:14320` and uses a random local token. The token grants read and write access to the open project and should be shared only with trusted local clients.
- MCP validates edit requests against the project revision, content language, and stable page IDs. Pagination, illustration, and reference candidates become part of the `.scproj` when adopted. The desktop editor displays the progress and review status of external requests.
- PDF permissions record the publisher's intended restrictions. Screenshots and specialized tools can still bypass them. Open passwords apply to one export and are not stored in the project.

## Installation

Download `storybook-co-editor_<version>_aarch64.dmg`, drag the app into Applications, and open it. [GitHub Releases](https://github.com/glenzli/storybook-co-editor/releases)

If macOS blocks the first launch, right-click the app in Finder and choose Open, or allow it in System Settings.

## Script Format

In **Conversation → Script**, tags map blocks of text to their corresponding pages.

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

Sign in to Codex on your Mac, then open **Settings → AI support** and enable **In-editor AI** to use **Conversation**. Built-in chat and illustration run through the local Codex App Server. The app registers dynamic editor tools with Codex. The external `storybook` MCP exposes the same tool catalog. Project files, manual editing, and publication export work independently of AI.

Chat requests can include the project pages’ text, illustration directions and layouts, the book’s art direction, character names and descriptions, and a designated unadopted candidate. A newly attached manuscript is sent with the request, and Codex can call `get_manuscript` to read the saved manuscript when needed. To inspect artwork or page layout, Codex can call `get_page_images` with specific page IDs. Story Studio checks the project revision and these IDs, then supplies up to six requested original-artwork thumbnails or composite previews per user turn as labeled multimodal input in the same Codex thread. Illustration requests can also use character names, descriptions, and reference images, along with style references, art from a preceding page, and the current artwork for redraws.

Use `+` in the input to attach or paste images for a single turn, or attach artwork from the selected body page. Once sent, those images move from the input into the turn’s history, where they can be enlarged or explicitly attached again. Save reusable style and character reference images in their respective panels for use in future conversations.

### Edit from Codex Desktop

To edit a book from a separate Codex Desktop conversation, open the project in Storybook and choose **Settings → AI support → Install to Codex**. After confirming, start a new local conversation in Codex and keep Storybook open. Through the `storybook` MCP connection, Codex can use `get_editor_context` to inspect the project, `edit_pages` to edit captions and layout, `paginate` to propose pages, and `generate_page` to request a single-page illustration for review. It can also design character and style references. Tool receipts report actual application, review, queue, or clarification status. Illustration progress appears in Story Studio. The separate Codex plugin 0.2.0 uses the editor tools in app version 1.8.0. [Local Codex plugin setup](plugins/storybook-co-editor/README.md)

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
