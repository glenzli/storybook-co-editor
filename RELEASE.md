# Manual Release Guide

This project publishes releases on GitHub and mirrors the source branch to GitLab. macOS packaging stays local because Tauri desktop builds depend on the local macOS toolchain and signing/notarization choices.

## Release Checklist

1. Confirm the release checkout is clean. Run packaging from a separate clean checkout if the shared workspace has pending changes. The script recreates the release output directory in the checkout where it runs.

```bash
git status --short
```

2. Confirm all public versions match.

```bash
rg -n '^version =|^\s*"version":' \
  app/package.json \
  app/src-tauri/tauri.conf.json \
  app/src-tauri/Cargo.toml
```

3. Build release artifacts.

```bash
./release.sh
```

The script writes these artifacts to `release/` on Apple silicon Macs.

```text
storybook-co-editor_<version>_aarch64.dmg
storybook-co-editor.app
storybook-co-editor.app.zip
storybook-co-editor-licenses-v<version>.zip
SHA256SUMS.txt
RELEASE_NOTES_v<version>.md
```

4. Smoke test the build.

- Open the DMG and launch the app.
- Create a project, import a batch of local images, and paste a copied image into the canvas. Confirm the page thumbnails and canvas render the imported art.
- Save the project, reopen it, and confirm its artwork also appears in Prepress.
- Open the publication metadata dialog, save a title and identifier, then reopen it to confirm persistence.
- Select each copyright-page mode and confirm the electronic and print page counts update as expected.
- Clear publication metadata and confirm both PDF exports offer configure, continue, and cancel actions.
- Export an electronic PDF with the screen-publishing preset and confirm printing, copying, and modification are disallowed.
- Export an electronic PDF with an open password and confirm the correct password opens it.
- Export an unencrypted electronic PDF with the open-reading preset.
- Export a small print PDF from the print tab.
- Export a single rendered page and a page range in PNG, JPEG, and WebP. Verify page numbering in the ZIP and folder outputs.
- Use a locally configured Infer Runtime to export and read back a PixelSeal ID. Check that a rendered page copied with watermarking enabled matches its plain export.
- Check that watermark controls report an unavailable local service, and verify that plain export still works.

5. Push the release commit to both source remotes.

```bash
git push gitlab main
git push github main
```

6. Create the GitHub tag and Release with one CLI invocation. Set `RELEASE_COMMIT` to the exact commit SHA that was pushed to both remotes.

```bash
VERSION="$(node -p "require('./app/package.json').version")"
RELEASE_COMMIT="$(git rev-parse HEAD)"
gh release create "v${VERSION}" \
  "release/storybook-co-editor_${VERSION}_aarch64.dmg" \
  release/storybook-co-editor.app.zip \
  "release/storybook-co-editor-licenses-v${VERSION}.zip" \
  release/SHA256SUMS.txt \
  --repo glenzli/storybook-co-editor \
  --title "Storybook Co-Editor v${VERSION}" \
  --notes-file "release/RELEASE_NOTES_v${VERSION}.md" \
  --target "$RELEASE_COMMIT"
```

7. Review the GitHub release and confirm both remote `main` branches point to the release commit.

## Notes For Users

The current macOS build is not notarized. If macOS blocks the first launch, open the app from Finder with right-click > Open, or allow it in System Settings.
