# Architecture

The code tree is the project index. New behavior belongs to the narrowest stable
owner below; application roots compose owners and do not absorb their policies.

## Owners

- `app/src/project/`: TypeScript project data contract, migration, recent-project
  persistence, history, stable page IDs, and reconciliation of pending edits with
  revision-checked native updates.
- `app/src/text-design/`: Reproducible composite text treatments, legacy pigment
  contours, soft backdrop paint, and bounded local tint sampling around measured text.
- `app/src/story/`: Story script language and its parsing and validation policy.
- `app/src/storyboard/`: Action validation, batched project edits, and live
  editor context and composite previews for Story Studio and MCP.
- `app/src/publication/`: Versioned web publication schema, frozen text layout,
  shared copyright-page layout, and `.scpub` export lifecycle.
- `app/src/editor/`: Editor page collections and ordered local image insertion
  from native file selection, drop, and clipboard import.
  `imagePreview.ts` owns cancellable preview image loads, bounded thumbnail rasterization,
  and the byte-limited thumbnail cache shared by the sidebar lifecycle.
- `app/src/components/right-sidebar/`: Cohesive right-sidebar interaction
  regions, including script editing and Codex proposal review.
- `app/src/components/ai/`: Editor AI preference, client connection controls,
  shared Codex model selection, and review-first proposal dialogs.
- `app/src/components/studio/`: Manuscript and reference input, chat, pagination
  review, active-session illustration queue, and the shared executor for accepted
  editor tool operations. Explicit editor targets and UI modes are supplied as context.
- `app/src/print/`: Print imposition, print-specific layout policy, and streaming
  sheet captures with logical pages composed inside each capture's DOM clone.
- `app/src/utils/`: Legacy owner location. It is ratcheted and cannot accept new
  production files. Move a complete responsibility out when changing it.
- `app/src-tauri/src/project_model.rs`: Native project serialization contract.
- `app/src-tauri/src/project_storage.rs`: The only owner of `project.json`.
- `app/src-tauri/src/project_archive.rs`: `.scproj` extraction and atomic writing.
- `app/src-tauri/src/publication_archive.rs`: `.scpub` validation, digest checks,
  safe archive paths, and atomic writing.
- `app/src-tauri/src/project_manager.rs`: Active project session commands.
- `app/src-tauri/src/project_operations.rs`: Serialized project reads and
  revision-checked external mutations shared by MCP and the frontend.
- `app/src-tauri/src/local_server.rs`: Loopback serving for project images, style
  references, and illustration candidates, with the authenticated MCP router.
- `app/src-tauri/src/local_image_import.rs`: Session-bound local file and clipboard
  image validation, bounded decoding, content-addressed copying, and per-file results.
- `app/src-tauri/src/mcp_server.rs`: Authenticated loopback MCP transport,
  access-token generation and rotation lifecycle, resources, and shared editor
  tool registration with a revision-bound transport scope. Legacy batch edits
  adapt to the same tool parser and executor.
- `app/src-tauri/src/storybook_editor_bridge.rs`: Active-editor MCP request and
  reply lifecycle with workspace binding and deadlines. Approved external tool
  plans are dispatched to the Studio executor, which returns an actual receipt.
- `app/src-tauri/src/editor_tools.rs`: Canonical sparse tool catalog and argument
  parser for Codex App Server dynamic tools and MCP, producing typed editor operations.
- `app/src-tauri/src/storyboard_assets.rs`: Bounded manuscript extraction,
  style reference ingestion, PNG preview validation, and revision-checked original
  artwork lookup by normalized project page ID.
- `app/src-tauri/src/storyboard_chat.rs` and `storyboard_jobs.rs`: Workspace-bound
  Codex App Server conversation threads, request cancellation and job lifecycles.
  Codex calls the registered editor tools directly. The app validates compatible
  operations and stages them for the shared Studio executor when the turn completes.
  Requested saved manuscripts are returned through the read tool. Requested original
  artwork or rendered previews are labeled and supplied via bounded multimodal
  continuation input in the same native thread, preserving source and revision.
- `app/src-tauri/src/storyboard_page_feedback.rs`: The model-selected page feedback
  operation contract and its payload validation, shared by chat and the standalone
  page planner.
- `app/src-tauri/src/codex_mcp_config.rs`: Confirmed installation of the local
  Storybook MCP registration into the user's Codex configuration.
- `app/src-tauri/src/codex_binary.rs`: Codex executable discovery and explicit
  path override. macOS discovery verifies signed candidates and compares their
  versions with bounded, cached probes, including desktop-embedded executables.
- `app/src-tauri/src/codex_app_server.rs`: Codex App Server process and JSON-RPC
  session lifecycle shared by local Codex features. Story Studio sessions apply
  operation-specific restrictions to local tools, project instructions, and MCP
  servers while using the normal Codex account for model requests.
- `app/src-tauri/src/codex_polish.rs`: Structured story-polish and translation
  proposals, including publication-field localization policy.
- `app/src-tauri/src/codex_image_edit.rs`: Isolated source-image preparation,
  Codex image-generation lifecycle, labeled artwork and candidate context,
  candidate validation, and confirmation-only page creation or image replacement.
- `app/src-tauri/src/lib.rs`: Tauri composition and command registration only.
- `plugins/storybook-co-editor/`: Local Codex plugin and skill for the app's
  existing authenticated `storybook` connection.

`fixtures/project-v2.json` is the legacy project compatibility contract. Current
project schemas use dated `YYYYMMDD.NN` strings; format changes must update the
TypeScript migration test and Rust serialization test. Schema `20261215.01`
stores Story Studio materials and a page ID aligned with each visible page.
Story Studio applies a reviewed pagination or page edit batch as one history step.
Pending illustration files are kept outside `.scproj` until adopted.

`fixtures/publication-20260908.02/` is the current cross-language web publication
contract; earlier versioned fixtures remain compatibility evidence. Its manifest digest and packaged WebP digest are checked by TypeScript
and Rust.

## Growth Rules

Before adding substantial behavior, describe the current owner in one sentence.
Keep closely related behavior with that owner. Give a new lifecycle, policy, protocol,
or independently changing UI region its own responsibility-named owner.

Do not split by line count. Keep tightly coupled render stages and native protocol
lifecycles together. Avoid forwarding-only files and generic names such as
`helpers`, `common`, `misc`, or new `utils`.

When moving a responsibility, move its state, invariants, failure policy, and
focused tests together. Preserve project JSON, Tauri command names, supported local HTTP
routes, event payloads, page ordering, and PDF behavior.

## Automated Checks

Run all maintained checks:

```sh
./scripts/check.sh
```

`node scripts/check-architecture.mjs` enforces semantic ownership and the exact
legacy `utils/` baseline. When a legacy utility is moved, remove its old path from
`architecture-baseline.json`; never replace it with a new allowance.
