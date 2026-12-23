# Storybook Co-Editor

<p align="center">
  <a href="./README.md">简体中文</a> · <strong>English</strong>
</p>

Storybook Co-Editor 1.10.0 is a local workspace for making picture books. Arrange pages, edit scripts and illustrations, compose multiple image and text regions on a page, and export electronic PDFs, print PDFs, or web publication packages. **Story Studio** in the sidebar provides a shared AI conversation through local Codex and optional Antigravity (AGY/Gemini) for pagination, text polishing, layout, storyboards, character design, and art direction. Codex generates the artwork.

Today's generative AI can already produce complete picture books for many straightforward projects. Storybook Co-Editor is designed for books that need repeated refinement. Starting with a manuscript or an existing illustrated draft, creators can work with AI in the same editable project, refining storyboards, captions, illustrations, and layouts page by page while maintaining consistent characters and visual style across successive revisions until the work is ready for publication.

Projects use the `.scproj` format, and the interface is available in English and Simplified Chinese.

[Download v1.10.0](https://github.com/glenzli/storybook-co-editor/releases/tag/v1.10.0) · [Run the development build](#local-development)

## Persistent Editing with Multiple AI Models in 1.10.0

![Storybook Co-Editor 1.10.0 showing page 2 of Havoc in Heaven, illustrated thumbnails, the integrated title bar, and shared conversation.](docs/images/workspace-v110-en.webp)

The macOS release workspace displaying the English edition of the *Havoc in Heaven* demonstration copy.

- **Two CLIs, one conversation and toolset.** Polish text with Gemini, then have Codex redraw the page using its revised storyboard. Switch models within a conversation or choose a preferred polishing model. Model lists load in advance. View reported quota near the model picker and expand individual turns to see available token usage.
- **On-demand context and persistent conversations.** AI retrieves scripts, regions, page previews, tool parameters, and history as needed. Local conversations are saved per book, so you can continue or switch between past conversations when reopening a saved project.
- **Multiple open books.** Work on different books in independent windows, with separate conversations, illustration tasks, and saves. Each book has one writable instance. External MCP clients can explicitly select a book.
- **Refinement workflow.** Copy original artwork to an exact region, clear illustrations, restore a full-page layout, or insert and delete pages while preserving script numbering. Text regions can fit their height to the content, captions can be hidden, and thumbnails show actual text layout. The macOS title bar integrates with the toolbar, and keyboard shortcuts are customizable.

## Multi-Region Pages

![The macOS Storybook editor showing a diagonal layout with two illustrations on the same page of a copy of Havoc in Heaven.](docs/images/multi-region-layout-en.webp)

This example arranges two existing illustrations from a copy of *Havoc in Heaven* in a diagonal layout with separate caption regions on one page.

1. Select a page and open **Layout** above the canvas. Choose Full page, Left / right, Top / bottom, Grid, Diagonal ↘, Diagonal ↙, or Free. **Diagonal ↘** places the first illustration at the upper left and the second at the lower right. **Diagonal ↙** mirrors the arrangement. Each caption occupies the opposite side of its illustration. Add, select, rename, or remove regions, drag regions and their corners, or set their position and size using percentages. Choose Full page to restore a single-picture layout. The editor keeps the selected populated image region when possible, otherwise the first with artwork. Artwork no longer in use can be recovered from Trash, and captions in each edition merge in reading order.
2. Select an image region and open **Image** to import or paste local artwork, choose a fit mode, and adjust crop and color. Select a text region and open **Text** to edit its caption, font, color, alignment, and readability effects. Additional caption regions use tags such as `[n.2]` and `[n.3]` in the script, where `n` is the story page number. Existing storybooks open with their original single-picture layouts, captions, and adjustments.
3. Describe page layouts and specific illustration directions in **Conversation**. The following example sets the layout and requests candidates for a page waiting for art.

   > Set the current page to the diagonal ↘ layout, with two illustrations and their corresponding captions. Use the book's existing art direction and generate a separate candidate for each of the upper-left and lower-right image regions.

4. Under **This page**, review candidates and proposed illustration directions by image region. Type `@` and select a particular image region to generate, redraw, or refine it independently. Choose **Use this version** to adopt that region's artwork and direction together, or **Refine** to continue editing its candidate.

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

Select story page 2 of *Havoc in Heaven* and enter a request in **Conversation** in the right sidebar. Type `@Page 2` and select the result to target that page explicitly. The `@` picker also supports the cover, title page, configured back cover, character cards, book script, and book style. In **Auto**, the current AI model resolves the target from your request and the book’s context, including the selected page.

Use the default shortcut `⌘K` (`Ctrl+K` on Windows/Linux) in the editor to focus the input, or use **This page → Refine** or the canvas tool **Image → AI edit image** to target the current page and its artwork. The picker at the bottom right of the input controls the model and available reasoning effort. The Codex default is **GPT-6.2 Sol · High** when the local catalog supports it.

The live request was in Chinese. Here is the English translation.

> Edit only the current story page, page 2. Set the caption to “The golden staff split the sea of clouds, and the celestial palace shook.” Intensify the golden arc of the swing, keeping the Monkey King’s pose, the scene composition, and the watercolor texture. Generate a new illustration and a matching storyboard direction for the same page as a candidate for review.

The caption is updated directly on the page. When the redraw is ready, choose **Compare** on the candidate under **This page** to view both images, and expand **Proposed illustration direction** to read the updated storyboard. Choose **Use this version** to save the illustration and its direction together, or **Refine** to continue editing the candidate.

![The original art and the live Codex redraw candidate side by side for page 2 of Havoc in Heaven.](docs/images/story-studio-redraw-en.webp)

In this demo, the candidate was adopted and saved. The saved project contains the updated caption, new artwork, and matching illustration direction for page 2.

For a storyboard-only edit, try “Update only this page’s illustration direction. Put the celestial guards in the distant clouds, without redrawing the artwork.” Codex calls editor tools using the request and project context. Story Studio validates and executes the compatible operations for the turn. When Codex needs clarification about the target or the request, its question opens in the sidebar. Click an option or select **Write an answer** to enter your own reply.

## Editing and Project Settings

The right-hand **Conversation** workspace shares one input across **This page**, **Script**, **Style**, **Characters**, and **History**. In **Script**, edit the complete tagged script manually or choose **Polish in conversation** to request AI edits. The **Text**, **Image**, and **Layout** tools above the canvas open temporary tabs in the right sidebar for text, image, and region layout editing. Choose **Conversation** or close the tool tab to return to the ongoing conversation and its background tasks.

Use the page menu in the left sidebar to insert a page waiting for art or a blank page before or after a selected page, shifting the script with the page order. You can also insert a page while keeping the numbered script unchanged. Deletion offers a corresponding pair of choices. Newly inserted blank pages default to **Print only**, which can be changed in the page menu. **Clear page artwork** preserves layout, captions, and illustration directions. **Set as blank page** clears the page's content and layout after confirmation. These editing operations support undo.

Open **Settings → Keyboard shortcuts** to view, customize, or reset bindings. On macOS, the default `⌘N` opens another editor window for working on a different book.

In the text tool, switch between **Book title** and **Author** on the cover to edit each layer’s content, font, weight, size, line spacing, alignment, color, and placement independently. Configure the font, weight, size, and line spacing under **Body default**, override them per page, or restore them with **Use body default**. Line wrapping prefers word and East Asian character boundaries and respects common punctuation constraints. New text regions fit their height to the content by default, and existing fixed-height regions can enable **Auto height** in the layout tool. You can hide a page’s captions while preserving its text. Adjust the text width, outline, halo, and soft backdrop sampled from nearby artwork for better readability. Choose **AI layout** to request typography and readability changes in the conversation. The text tool can also preview layout on pages waiting for art.

Open **Settings → Project settings** to switch, add, or remove content languages. Choose **Change current content language** to change the edition’s language tag while carrying over its script, layout, and publication information. Under **Canvas ratio** in the same dialog, choose a preset, enter exact dimensions, or match the current image, then select **Apply**. Aspect-ratio presets keep the current canvas’s longest edge in pixels.

Text, text styling, and publication metadata are specific to each content language. Editions share artwork and its image adjustments, illustration directions, base region geometry, art direction, and character references. Text regions can override their placement and size per edition. You can repaginate a single-language book while its pages are replaceable placeholders and a back cover has not been designated. For books with illustrations, custom regions, multiple languages, a designated back cover, or print inserts that need to be kept, revise individual pages. Pagination, layout, text, and styling edits are undoable.

Every actual page, including the cover, title page, body, back cover, and print-only pages, can be edited and illustrated through Conversation. In the pages sidebar, select **Print only** from the page’s menu to exclude it from electronic PDFs and web publication packages. In Prepress, enable **Use the final image as the back cover** to designate the last page as the back cover.

The `.scproj` saves applied manuscripts, art direction and references, character cards, storyboards, scripts, artwork, and independent region layouts. Each saved book also has a separate local conversation archive containing retained exchanges and archived attachments. Reopen the same project to restore the conversation, switch past conversations under **History**, or choose **New conversation** while retaining the earlier history. Continue editing with Codex or Gemini in the same workspace. Saved character and style references remain available across conversations. Background illustration tasks and unadopted illustration candidates run within the current editor instance.

When a page or region changes during editing, choose **Retry using current page** to retry an outdated illustration request using the latest artwork and direction while retaining the original feedback and attachments. If a script, caption, or storyboard direction changes externally during editing, the workspace retains the draft and prompts you to review the current version or apply your draft.

## Current Capabilities

- **Local images** can be imported in batches or dropped into the pages sidebar. Select an image region, copy the original artwork, and use `⌘V` (`Ctrl+V` on Windows/Linux) to paste it into another page or region. Choose **New page → Paste as new page** to insert a page. You can copy a complete rendered page preview separately, or drop a picture onto the canvas to replace the target artwork. The app copies PNG, JPEG, WebP, GIF, BMP, and TIFF images into the project. Common import and replacement operations can be undone.
- **Storybook editing** includes reordering and inserting pages, managing covers, title pages, body pages, blank pages, and trash, and composing multiple independent image and text regions on a page. Adjust image scale and position, and choose left, center, or right text alignment. Readability effects also include a clear panel. Existing books retain their legacy painted washes.
- **Image adjustments** include reversible per-page or per-region composition, brightness, exposure, contrast, highlights, shadows, saturation, temperature, tint, and selective HSL, with background processing based on a selected color. Common image adjustments are also available through the conversation.
- **Project storage** uses `.scproj` packages for project data, image assets, and trash. The app supports recent projects, autosave, Save As, undo, and redo. The trash retains the latest 30 eligible images. Copy an original from it and paste into any target region.
- **Publication export** includes page-by-page electronic PDFs, print PDFs imposed for the paper and binding, and multilingual `.scpub` packages for web readers. Publication metadata, copyright pages, and electronic PDF permissions are supported. In web publication packages, multiple image regions are composited into one page artwork while each edition retains its own readable, positioned text layers. The exporter uses format `20261222.01` when any edition of a non-copyright page has clipping on a text layer or more than two text layers. Compatible layouts continue to use `20260908.02`. [Web publication format](docs/publication-format.md)
- **AI (optional)** provides shared editing tools through Codex and Antigravity (AGY/Gemini), including pagination, polishing, character and art direction, page refinement, and illustration candidates and review. Codex draws the artwork. **MCP (optional)** exposes the same editor tools to trusted local clients.

<details>
<summary>Manual editing and prepress</summary>

![Manual editing in the storybook editor](docs/images/app-editor.png)

![Prepress imposition and duplex print preview](docs/images/app-prepress.png)

</details>

## Current Boundaries

- The current release targets Apple silicon macOS and has not been Apple-notarized.
- Editing, storage, image processing, and publication export run locally, including crops for character references. Codex or Gemini conversations, and illustration creation or redraw with Codex, can send relevant text (including attached manuscripts or saved manuscripts requested by the model), instructions, requested composite previews or original-artwork thumbnails, designated unadopted candidates, or reference images to the selected model service.
- The fixed external MCP endpoint is `http://127.0.0.1:14320/mcp` and uses a shared random local token. Each book window runs independently with its own private, loopback-only service and token. The external token grants read and write access to open books and should be shared only with trusted local clients.
- MCP validates edit requests against the project revision, content language, and stable page and region IDs. Pagination, illustration, and reference candidates become part of the `.scproj` when adopted. The desktop editor displays the progress and review status of external requests.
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

[1.2]
The celestial guards rushed in from every side.

[2]
The Monkey King stood at the edge of the cloud sea and saw distant halls stretching across the horizon.
```

- `[Cover]` or `[封面]` maps to page 0.
- `[Author]` or `[作者]` maps to the cover author credit.
- `[Title]` or `[扉页]` maps to the title page. When a title page exists, numbered body pages shift automatically.
- `[1]`, `[2]`, and other numeric tags map to body pages.
- `[1.2]` and `[1.3]` map to the second and third caption regions on body page 1. Cover and title page regions also support `[Cover.2]`, `[Title.2]`, `[封面.2]`, and `[扉页.2]`. The author credit retains its independent `[Author]` or `[作者]` tag.

Use **Script → Shift page numbers** to select a range and step in the current language's script, then shift the numbered story pages earlier or later. All caption-region tags for a page shift together. The editor checks the resulting range and duplicate page numbers before applying the change.

## AI Conversations and Codex MCP

### Chat Inside the Editor

Sign in to Codex on your Mac, then open **Settings → AI support** and enable **In-editor AI** to use **Conversation**. Under **Local CLI services**, review detection results for Codex and Antigravity (AGY), or manually select either CLI executable. Once you enable an installed, signed-in AGY, its available Gemini models appear in the model picker. Choose a preferred model under **Default polishing model** or follow the current conversation model.

Codex conversations use the local Codex App Server. AGY supports conversation and text editing, and Codex handles illustrations and redraws. Both providers and the external `storybook` MCP share the editor toolset. Project files, manual editing, and publication export work independently of AI.

The conversation can retrieve page and region text, illustration directions and layouts, book-wide art direction, character cards, and selected unadopted candidates as needed. `get_editor_context` defaults to selected-page text and scene with a compact book index. Choose the required `pageIds`, `parts`, and `scope`, or use `{"scope":"book","parts":["all"]}` for the complete context. `describe_editor_tools` returns complete parameter definitions for named tools. `get_manuscript` reads character-based segments of a manuscript attached to the current editor turn (`source: "attached"`) or saved in the project (`source: "stored"`), with `nextOffset` for continuation. The built-in conversation can also retrieve retained exchanges by sequence number. To inspect a complete page, use `get_page_images` with its page ID and `rendered: true`. Use `get_region_image` to inspect the original artwork or candidate of one image region. On a legacy single-picture page, `get_page_images` can also read the original artwork. Story Studio checks the project revision and these IDs, then supplies up to six requested artwork thumbnails or composite previews per user turn as labeled multimodal input in the same conversation. Illustration requests can also use character names, descriptions, and reference images, along with style references, art from a preceding page, and the current artwork for redraws.

Use `+` in the input to attach or paste images for a single turn, or attach artwork from the selected body page. Once sent, those images move from the input into the turn’s history, where they can be enlarged or explicitly attached again. Save reusable style and character reference images in their respective panels for use in future conversations.

### Edit from Codex Desktop

To edit a book from a separate Codex Desktop conversation, open the project in Storybook and choose **Settings → AI support → Install to Codex**. After confirming, start a new local conversation in Codex and keep Storybook open. Through the `storybook` MCP connection, Codex can use `get_editor_context` to inspect the project, active content language, and stable page and region IDs, `edit_pages` to edit captions and layout, `paginate` to propose pages, and `generate_page` to request an illustration for a legacy single-picture page. It can also design character and style references. Additional tools include `set_page_layout` for layout presets, `edit_page_regions` to create and modify independent regions, and `generate_region` to create or refine artwork using exact page and region IDs. A conversation can arrange a page, edit its regions, and request separate illustrations for the regions chosen by the user. Tool receipts report actual application, review, queue, or clarification status. Illustration progress appears in Story Studio. The separate Codex plugin 0.4.0 supports the editor tools in app version 1.10.0. [Local Codex plugin setup](plugins/storybook-co-editor/README.md)

**Install to Codex** registers `storybook` MCP in the Codex user configuration for use outside the editor. Copy a configuration for other local clients in the same settings panel. Editor windows share the fixed endpoint and its external token. A surviving instance can take over the endpoint when its current owner closes. If an older version or another local application occupies the port, settings reports MCP as unavailable while in-editor AI remains usable. External clients need the new configuration after a token rotation.

External MCP clients can call `list_open_projects` to discover open books and their `workspace_id`, and `select_project` to bind a default book for the MCP session. Pass `workspace_id` to `get_editor_context` for a direct read, or omit it to read the bound book. A first unscoped read can bind the sole open book. Closing the bound book requires an explicit new selection. Pass the current `workspaceId`, `lastModified`, and `language` as `workspace_id`, `expected_last_modified`, and `language` to scoped editor tools. Legacy unscoped tools and the `storybook://project/active` and `storybook://project/story` resources use the session binding. Explicit resources are available at `storybook://project/<workspace_id>/active` and `storybook://project/<workspace_id>/story`. `describe_editor_tools` is independent of project scope. Query available fonts with `parts: ["fonts"]` and `fontQuery`, and continue with `fontPagination.nextOffset`. Native editor conversation history and current-turn manuscript attachments are available within the built-in conversation only.

On macOS, the editor checks local Codex executable signatures and selects by version. It checks the desktop runtime path, the CLI bundled with ChatGPT or Codex, and locally installed CLIs. Available models and reasoning efforts come from the selected CLI's catalog. You can also set an absolute executable path with `STORYBOOK_CODEX_BIN` or `STORYBOOK_AGY_BIN`, respectively.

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
