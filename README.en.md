# Storybook Co-Editor

<p align="center">
  <a href="./README.md">简体中文</a> · <strong>English</strong>
</p>

Storybook Co-Editor is a local workspace for making picture books. Arrange pages, edit scripts and illustrations, compose multiple image and text regions on a page, and export rendered page images, electronic PDFs, print PDFs, or web publication packages. **Story Studio** in the sidebar provides book-wide and per-page conversations through local Codex and optional Antigravity (AGY/Gemini) for pagination, text polishing, layout, storyboards, character design, and art direction. Codex generates the artwork.

Today's generative AI can already produce complete picture books for many straightforward projects. Storybook Co-Editor is designed for books that need repeated refinement. Starting with a manuscript or an existing illustrated draft, creators can work with AI in the same editable project, refining storyboards, captions, illustrations, and layouts page by page while maintaining consistent characters and visual style across successive revisions until the work is ready for publication.

Projects use the `.scproj` format, and the interface is available in English and Simplified Chinese.

[Download v1.17.0](https://github.com/glenzli/storybook-co-editor/releases/tag/v1.17.0) · [Run the development build](#local-development)

## Typography, Decorations, and Image Publishing in 1.17.0

- **Refine text and placement.** Rotate text boxes and change the font, size, color, or baseline of selected text. Use simulated bold, compact punctuation, and optical quote alignment. Canvas guides help align objects as you drag.
- **Add separate decorations.** Add editable vectors or transparent layers. Stroke variation and dry-brush texture have separate controls. Send a decoration or the artwork for an entire page to a compatible local Paint app and bring the result back as a layer. Captions stay editable in Storybook.
- **Export rendered page images with captions.** Right-click a thumbnail for a single PNG, JPEG, or WebP. Open **Publish → Export images** to export the original page order, a range, or digital publication order to a ZIP or folder. Clipboard copies use the original rendering.
- **Add a locally readable publication watermark.** PixelSeal IDs are available for images, electronic PDFs, and web publications. Watermarking is off by default and requires a configured local Infer Runtime with embed and decode access for Storybook. The dedicated credential is read from `~/.config/storybook-co-editor/pixelseal-credential` or the file set by `STORYBOOK_PIXELSEAL_CREDENTIAL_FILE`. It may slightly affect local texture. If a page lacks sufficient texture or its export cannot be read back, Storybook stops the marked export and identifies the page.

## Per-Page Conversations, Follow-up Instructions, and Dictation in 1.16.0

- **Switch between Book and By page.** Choose a mode next to the conversation heading. By page opens the corresponding conversation as you turn pages and supports work on several pages at once. The sidebar lists queued or running tasks and questions awaiting an answer. Once those tasks finish, you can return to Book with your history, drafts, and illustration candidates intact.
- **Set an existing page as blank.** Right-click the page thumbnail and choose **Set as blank page**. You can clear a draft or an illustrated page, keep its page number, and undo the change.
- **Add instructions while the AI is working.** While Codex or Agy is editing, add a correction or extra detail in the same composer and choose **Add instructions**. Codex accepts follow-ups during the active turn. Agy handles queued follow-ups before saving its edits.
- **Dictate a conversation draft.** On macOS, click the microphone next to the composer, then choose **Finish dictation**. The transcript appears in the composer, where you can edit it before sending it as a new message or a follow-up. Allow microphone access when prompted.
- **Transcribe with the active provider.** Codex uses your existing sign-in for transcription, and Agy sends the recording to the selected model. If Agy transcription is unavailable, a local infer-runtime instance configured and authorized for offline transcription can take over.

## Move and Swap Illustrations in 1.15.0

- **Move an illustration to another page or swap two image frames.** Choose **Move or swap illustration** from the context menu, or specify the frames in chat. The direction, pinned reference, and locked details travel with the artwork. Captions and frame positions stay with their pages. Undo the whole operation in one step or review it in either page’s history.
- **Return to a page after its layout changes.** Illustration tasks distinguish a deleted page, a removed frame, and a changed layout. When the page is still available, choose **View this page** to select a frame. Late results from before a move or swap cannot replace the artwork in its new position.
- **Place captions close to the page edge.** A halo or soft wash follows the existing placement, line breaks, and font size. The wash fades over a smaller area, and the editor and publication use the same text coordinates.

## Version History and Keyboard Shortcuts in 1.14.0

- **Compare versions side by side.** Browse page and book history in the same window. Restore one image region with its illustration direction, restore a whole page, or choose where to reinsert a deleted page. Each recovery can be undone.
- **Keep milestones with the book.** Automatic history stays on your Mac for up to 30 days, with an adjustable per-book limit that defaults to 512 MB. Pinned page and book versions travel with the `.scproj` file.
- **Search shortcuts by command or key.** New shortcuts switch between the editor and prepress, jump to the first or last page, zoom, and fit the canvas to the window.

## Parallel Page and Image-Region Editing in 1.13.0

- **Refine several pages in the same book.** Independent page conversations can run at the same time. Multiple image regions on one page can also generate artwork concurrently.
- **Follow thumbnail progress and adopt each candidate separately.** Page thumbnails show activity while the AI works, draws, and reviews, and flag results ready to inspect. Adopt candidates from different pages or image regions independently. Work can resume automatically after another page saves when the original target is still current.

## Full-Image Redraw and Local Protection in 1.12.1

- **Redraw the full image by default.** When revising an illustration, the first candidate and later attempts use the source artwork as a reference and redraw the entire frame. This works for changes to composition, gestures, perspective, or elements that need to fit together.
- **Enable local protection for an image region.** Under **This page**, turn on **Protect unchanged areas** to keep pixels outside the edit identical to the source. If the edit cannot be located with protection enabled, clarify the request or select **Try full-frame preview** and review the result before adopting it.

## Pinned References and Prepress in 1.12.0

- **Pin a reference for revisions.** Set the current illustration or a candidate as the reference in the page panel. It is saved with the book and stays available for checking composition, expressions, gestures, and style after adoption or a new conversation. With local protection enabled, suitable edits can patch distant areas separately and then review the combined result.
- **Recover an illustration candidate.** Use **Reload preview** to retrieve the same image without a new generation request. If the candidate file is missing, **Redraw from current page** starts with the current approved artwork.
- **Choose a trim direction in Prepress.** Two-up perfect binding supports trimming at the spine to preserve the paper’s outer edges. Batch export captures each sheet side’s artwork, captions, and crop marks while reducing repeated document cloning.

## Style Fitting and Page-by-Page Refinement

- **Fit and reuse an art style.** In **Style → Fit style**, iterate through sample illustrations and reviews using your references. Save the prompt and a generated sample from any round you like to your local style library. Applying a preset provides its sample and prompt to subsequent illustration requests. Exchange presets as `.scstyle` packages or import and export Markdown style descriptions.
- **Inspect and choose individual attempts.** Restyle a page while preserving its composition and action, or make a local correction. Review runs within a configurable render limit. Click a thumbnail to zoom in, or open the process to compare rounds and read their reviews. Regular adoption can also save a reviewed standalone storyboard. Choose **Use anyway** on a returned attempt to replace the image and keep the existing storyboard direction.
- **Organize pages through the script.** Open numbered manuscripts as script drafts, then choose **Apply script** to update page count and sequence. Background illustration notifications open the result at the right book, page, and image region.

## Editing Workspace

![Storybook Co-Editor 1.10.0 showing page 2 of Havoc in Heaven, illustrated thumbnails, the integrated title bar, and shared conversation.](docs/images/workspace-v110-en.webp)

The macOS release workspace displaying the English edition of the *Havoc in Heaven* demonstration copy.

- **Two CLIs, one conversation and toolset.** Polish text with Gemini, then have Codex redraw the page using its revised storyboard. Switch models within a conversation or choose a preferred polishing model. Model lists load in advance. View reported quota near the model picker and expand individual turns to see available token usage.
- **On-demand context and persistent conversations.** AI retrieves scripts, regions, page previews, tool parameters, and history as needed. Local conversations are saved per book, so you can continue or switch between past conversations when reopening a saved project.
- **Multiple open books.** Work on different books in independent windows, with separate conversations, illustration tasks, and saves. Each book has one writable instance. External MCP clients can explicitly select a book.
- **Refinement workflow.** Copy original artwork to a specific region, clear illustrations, or restore a full-page layout. Text regions can fit their height to the content, captions can be hidden, and thumbnails show actual text layout. The macOS title bar integrates with the toolbar, and keyboard shortcuts are customizable.

## Multi-Region Pages

![The macOS Storybook editor showing a diagonal layout with two illustrations on the same page of a copy of Havoc in Heaven.](docs/images/multi-region-layout-en.webp)

This example arranges two existing illustrations from a copy of *Havoc in Heaven* in a diagonal layout with separate caption regions on one page.

1. Select a page and open **Layout** above the canvas. Choose Full page, Left / right, Top / bottom, Grid, Diagonal ↘, Diagonal ↙, or Free. **Diagonal ↘** places the first illustration at the upper left and the second at the lower right. **Diagonal ↙** mirrors the arrangement. Each caption occupies the opposite side of its illustration. Add, select, rename, or remove regions, drag regions and their corners, or set their position and size using percentages. Choose Full page to restore a single-picture layout. The editor keeps the selected populated image region when possible, otherwise the first with artwork. Captions in each edition merge in reading order. You can recover unused artwork under **Version history → Discarded images**.
2. Select an image region and open **Image** to import or paste local artwork, choose a fit mode, and adjust crop and color. Select a text region and open **Text** to edit its caption, font, color, alignment, and readability effects. Additional caption regions use tags such as `[n.2]` and `[n.3]` in the script, where `n` is the story page number. Existing storybooks open with their original single-picture layouts, captions, and adjustments.
3. Describe page layouts and specific illustration directions in **Conversation**. The following example sets the layout and requests candidates for a page waiting for art.

   > Set the current page to the diagonal ↘ layout, with two illustrations and their corresponding captions. Use the book's existing art direction and generate a separate candidate for each of the upper-left and lower-right image regions.

4. Under **This page**, review candidates and illustration directions by image region. Type `@` and select a particular image region to generate, redraw, or refine it independently. Choose **Use this version** to adopt the region’s artwork and any reviewed standalone direction, or **Continue editing** to refine its candidate.

## *Havoc in Heaven* Demo

![Story page 2 of Havoc in Heaven, its caption, and the Codex conversation in the sidebar.](docs/images/story-studio-chat-en.webp)

The 1.8.0 demo uses a copy of the Chinese edition of *Havoc in Heaven* in the macOS editor. One live **GPT-6.2 Sol · High** conversation revises the caption on story page 2 and produces an illustration candidate with a matching storyboard direction.

### From Manuscript to First Illustration

> The Monkey King leapt into the clouds. He swung his golden staff, and the whole palace shook. At the edge of the cloud sea, he saw distant halls stretching across the horizon. The wind whipped the clouds as celestial guards rushed in from every side.

1. Choose a content language and canvas ratio in **New storybook**. The new book includes editable cover and title-page placeholders, both included in electronic editions by default. Open **App settings → AI support** and enable **In-editor AI**. Paste the manuscript in **Conversation → Script → Original manuscript**, or use `+` in the **Conversation** input to open a `.txt`, `.md`, or `.docx` file.
2. In **Original manuscript**, choose **Paginate with AI**. The manuscript is attached to the conversation. Add any pagination requirements, such as a page count or a request to keep the original wording, to the shared input and send the request. Captions default to the manuscript’s language. In **Review proposed pages**, check and edit each caption and illustration direction, or ask Codex to revise the proposal again. Choose **Create pages** when ready. For a manuscript with numbered page tags, choose **Open as a script draft**, review it in **Script**, and select **Apply script**.
3. In **Conversation → Style**, save the book’s art direction and add up to six style reference images. Choose **Generate with AI** to design a standalone style reference candidate, or **Use this page** on an existing illustrated body page to save its artwork as a reference. In **Conversation → Characters → Add character**, enter a name, appearance details, and an optional reference image. Choose **Design a character** or **Draw with AI** on an existing card to request standalone character art, including front, side, and back views. Adopt reviewed references for use across the book.
4. Select a page waiting for art and choose **Generate this page** under **This page**. You can expand and edit its illustration direction before generating, or choose **Generate another** on a page with existing art. Adoption saves any available standalone direction with the artwork. To insert a page, choose `+` on the relevant row in **Script → Pages**, then select the new page to generate or import artwork.

### Extract Character Cards from an Illustration

Select a page with artwork or target it with `@` in **Conversation**, then ask Codex.

> Make a character card for each main character on this page, with a reference image for each.

Story Studio saves the descriptions and crops from the illustration directly to **Characters**. It reuses matching cards, and one undo reverts the batch. When a crop is unavailable, it can still save a description supported by the page. Future illustrations and redraws use the saved cards as references.

### Revise Page 2 in a Conversation

Select story page 2 of *Havoc in Heaven* and enter a request in **Conversation** in the right sidebar. Type `@Page 2` and select the result to target that page explicitly. The `@` picker also supports the cover, title page, configured back cover, character cards, book script, and book style. In **Auto**, the current AI model resolves the target from your request and the book’s context, including the selected page.

Use the default shortcut `⌘K` (`Ctrl+K` on Windows/Linux) in the editor to focus the input, or use **This page → Refine** or the canvas tool **Image → AI edit image** to target the current page and its artwork. The picker at the bottom right of the input controls the model and available reasoning effort. The Codex default is **GPT-6.2 Sol · High** when the local catalog supports it.

The live request was in Chinese. Here is the English translation.

> Edit only the current story page, page 2. Set the caption to “The golden staff split the sea of clouds, and the celestial palace shook.” Intensify the golden arc of the swing, keeping the Monkey King’s pose, the scene composition, and the watercolor texture. Generate a new illustration and a matching storyboard direction for the same page as a candidate for review.

The caption is updated directly on the page. When the redraw is ready, click the candidate thumbnail under **This page** to open a large preview, or use the **View illustration process** icon to compare it with the original and select a round. Adopt the candidate you like or continue editing it. Enable **Background illustration notifications** under **App settings → AI support** to jump to the result from a notification.

![The original art and the live Codex redraw candidate side by side for page 2 of Havoc in Heaven.](docs/images/story-studio-redraw-en.webp)

In this demo, the candidate was adopted and saved. The saved project contains the updated caption, new artwork, and matching illustration direction for page 2.

For a storyboard-only edit, try “Update only this page’s illustration direction. Put the celestial guards in the distant clouds, without redrawing the artwork.” Codex calls editor tools using the request and project context. Story Studio validates and executes the compatible operations for the turn. When Codex needs clarification about the target or the request, its question opens in the sidebar. Click an option or select **Write an answer** to enter your own reply.

## Editing and Project Settings

The right-hand **Conversation** workspace shares one input across **This page**, **Script**, **Style**, **Characters**, and **History**. In **Script**, edit captions by page, switch to **Raw** for the complete tagged text, or choose **Polish in conversation** to request AI edits. The **Text**, **Image**, and **Layout** tools above the canvas open temporary tabs in the right sidebar for text, image, and region layout editing. Choose **Conversation** or close the tool tab to return to the ongoing conversation and its background tasks.

Use **Script → Pages** to insert, drag to reorder, or delete body pages. Page numbers update automatically. Artwork, illustration directions, layouts, captions in every edition, and independent conversations follow the page. You can also request these changes in the book conversation. **Clear page artwork** preserves layout, captions, and illustration directions. The canvas context menu includes **Print only**.

Use the clock in the page sidebar to open **Version history**, or right-click a thumbnail to open that page’s history. History follows the page when it moves. The timeline records previous versions when you delete or move pages or apply a Raw script. You can save an earlier book as a separate editable copy. Open **Discarded images** to copy an older original into the image region you choose.

Use the gear in the toolbar to open app settings. Choose Appearance, AI support, Keyboard shortcuts, or About on the left. Under **Appearance**, you can pick a color palette, set light or dark mode, or change the interface language.

Open **App settings → Keyboard shortcuts** to search, customize, or reset bindings. On macOS, `⌘/` opens the shortcut list, `⌘1` and `⌘2` switch between the editor and prepress, `⌘0` fits the canvas to the window, and `⌘N` opens another editor window.

In the text tool, switch between **Book title** and **Author** on the cover to edit each layer’s content, font, weight, size, line spacing, alignment, color, and placement independently. Configure the font, weight, size, and line spacing under **Body default**, override them per page, or restore them with **Use body default**. Line wrapping prefers word and East Asian character boundaries and respects common punctuation constraints. New text regions fit their height to the content by default, and existing fixed-height regions can enable **Auto height** in the layout tool. You can hide a page’s captions while preserving its text. Adjust the text width, outline, halo, and soft backdrop sampled from nearby artwork for better readability. Choose **AI layout** to request typography and readability changes in the conversation. The text tool can also preview layout on pages waiting for art.

Choose the language code in the bottom status bar to switch content editions in the editor or prepress view. Use the **Project settings** icon in the top toolbar to add, rename, or remove editions. When adding a language, you can choose a local Codex or AGY model to retell the book in natural target-language prose while keeping its pages and caption slots. Choose **Change current content language** to change the edition’s language tag while carrying over its script, layout, and publication information. Under **Canvas ratio** in the same dialog, choose a preset, enter exact dimensions, or match the current image, then select **Apply**. Aspect-ratio presets keep the current canvas’s longest edge in pixels.

Text, text styling, and publication metadata are specific to each content language. Editions share artwork and its image adjustments, illustration directions, base region geometry, art direction, and character references. Text regions can override their placement and size per edition. The primary script can update the pages of an existing book. The editor asks for confirmation before applying changes that remove pages with artwork or captions in other editions. Pagination, layout, text, and styling edits are undoable.

Every actual page, including the cover, title page, body, back cover, and print-only pages, can be edited and illustrated through Conversation. In the canvas context menu, select **Print only** to exclude it from electronic PDFs and web publication packages. In Prepress, enable **Use the final image as the back cover** to designate the last page as the back cover.

The `.scproj` saves applied manuscripts, art direction and references, character cards, storyboards, scripts, artwork, and independent region layouts. Each saved book also has a separate local conversation archive containing retained exchanges and archived attachments. Reopen the same project to restore the conversation, switch past conversations under **History**, or choose **New conversation** while retaining the earlier history. Continue editing with Codex or Gemini in the same workspace. Saved character and style references remain available across conversations. Background illustration tasks and unadopted illustration candidates run within the current editor instance.

When a page or region changes during editing, choose **Retry using current page** to retry an outdated illustration request using the latest artwork and direction while retaining the original feedback and attachments. If a script, caption, or storyboard direction changes externally during editing, the workspace retains the draft and prompts you to review the current version or apply your draft.

## Current Capabilities

- **Local images** can be imported through the artwork controls or dropped onto an existing page thumbnail or image region. Copy the original artwork and use `⌘V` (`Ctrl+V` on Windows/Linux) to paste it into the selected page or region. A complete rendered page preview can be copied separately. The app copies PNG, JPEG, WebP, GIF, BMP, and TIFF images into the project. Common import and replacement operations can be undone.
- **Storybook editing** uses the primary script for page count and order. It supports covers, title pages, body pages, and composition with multiple independent image and text regions on a page. Adjust image scale and position, and choose left, center, or right text alignment. Readability effects also include a clear panel. Existing books retain their legacy painted washes.
- **Image adjustments** include reversible per-page or per-region composition, brightness, exposure, contrast, highlights, shadows, saturation, temperature, tint, and selective HSL, with background processing based on a selected color. Common image adjustments are also available through the conversation.
- **Project storage** uses `.scproj` packages for project data, image assets, and pinned versions. The app supports recent projects, autosave, Save As, undo, and redo.
- **Publication export** includes individual and batched page images with captions, page-by-page electronic PDFs, print PDFs imposed for the paper and binding, and multilingual `.scpub` packages for web readers. Publication metadata, copyright pages, and electronic PDF permissions are supported. In web publication packages, multiple image regions are composited into one page artwork while each edition retains its own readable, positioned text layers. Rich typography uses `20270101.01` when it needs a text overlay. Multi-region layouts and clipping use `20261222.01` when no overlay is needed. Basic compatible layouts use `20260908.02`. [Web publication format](docs/publication-format.md)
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

In **Conversation → Script → Raw**, tags map blocks of text to their corresponding pages. Pages and Raw share the same tagged script and `.scproj` format.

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

Use **Script → Pages** to insert, delete or drag pages into a new order. Page numbers update automatically. Use **Raw** to edit, paste and apply a tagged script.

## AI Conversations and Codex MCP

### Chat Inside the Editor

Sign in to Codex on your Mac, then open **App settings → AI support** and enable **In-editor AI** to use **Conversation**. Under **Local CLI services**, review detection results for Codex and Antigravity (AGY), or manually select either CLI executable. Once you enable an installed, signed-in AGY, its available Gemini models appear in the model picker. Choose a preferred model under **Default polishing model** or follow the current conversation model.

Codex conversations use the local Codex App Server. AGY supports conversation and text editing, and Codex handles illustrations and redraws. Both providers and the external `storybook` MCP share the editor toolset. Project files, manual editing, and publication export work independently of AI.

The conversation can retrieve page and region text, illustration directions and layouts, book-wide art direction, character cards, and selected unadopted candidates as needed. `get_editor_context` defaults to selected-page text and scene with a compact book index. Choose the required `pageIds`, `parts`, and `scope`, or use `{"scope":"book","parts":["all"]}` for the complete context. `describe_editor_tools` returns complete parameter definitions for named tools. `get_manuscript` reads character-based segments of a manuscript attached to the current editor turn (`source: "attached"`) or saved in the project (`source: "stored"`), with `nextOffset` for continuation. The built-in conversation can also retrieve retained exchanges by sequence number. To inspect a complete page, use `get_page_images` with its page ID and `rendered: true`. Use `get_region_image` to inspect the original artwork or candidate of one image region. On a legacy single-picture page, `get_page_images` can also read the original artwork. The built-in conversation checks the requested pages and image regions and receives up to six labeled images per turn. External MCP reads use the project revision supplied by the caller. Illustration requests can also use character names, descriptions, and reference images, along with style references, art from a preceding page, and the current artwork for redraws.

Use `+` in the input to attach or paste images for a single turn, or attach artwork from the selected body page. Once sent, those images move from the input into the turn’s history, where they can be enlarged or explicitly attached again. Save reusable style and character reference images in their respective panels for use in future conversations.

### Edit from Codex Desktop

To edit a book from a separate Codex Desktop conversation, open the project in Storybook and choose **App settings → AI support → Install to Codex**. After confirming, start a new local conversation in Codex and keep Storybook open. Through the `storybook` MCP connection, Codex can use `get_editor_context` to inspect the project, active content language, and stable page and region IDs, `edit_pages` to edit captions and layout, `paginate` to propose pages, and `generate_page` to request an illustration for a legacy single-picture page. It can also design character and style references. Additional tools include `set_page_layout` for layout presets, `edit_page_regions` to create and modify independent regions, and `generate_region` to create or refine artwork using exact page and region IDs. A conversation can arrange a page, edit its regions, and request separate illustrations for the regions chosen by the user. Tool receipts report actual application, review, queue, or clarification status. Illustration progress appears in Story Studio. The separate Codex plugin 0.5.0 supports the editor tools in app version 1.11.0 or later. [Local Codex plugin setup](plugins/storybook-co-editor/README.md)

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
