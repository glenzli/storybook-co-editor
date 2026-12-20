#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RELEASE_DIR="$ROOT_DIR/release"
export CI="${CI:-true}"

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Missing required command: $1" >&2
    exit 1
  fi
}

json_version() {
  node -e "console.log(require(process.argv[1]).version)" "$1"
}

require_cmd node
require_cmd pnpm
require_cmd zip
require_cmd shasum
require_cmd hdiutil
require_cmd codesign

APP_VERSION="$(json_version "$ROOT_DIR/app/package.json")"
TAURI_VERSION="$(json_version "$ROOT_DIR/app/src-tauri/tauri.conf.json")"
CARGO_VERSION="$(awk -F'"' '/^version =/ { print $2; exit }' "$ROOT_DIR/app/src-tauri/Cargo.toml")"

if [[ "$APP_VERSION" != "$TAURI_VERSION" || "$APP_VERSION" != "$CARGO_VERSION" ]]; then
  echo "Version mismatch:" >&2
  echo "  app/package.json: $APP_VERSION" >&2
  echo "  app/src-tauri/tauri.conf.json: $TAURI_VERSION" >&2
  echo "  app/src-tauri/Cargo.toml: $CARGO_VERSION" >&2
  exit 1
fi

VERSION="$APP_VERSION"

echo "🧹 Cleaning up release directory..."
mkdir -p "$RELEASE_DIR"
find "$RELEASE_DIR" -mindepth 1 -maxdepth 1 -exec rm -rf {} +

echo "📄 Copying license notices..."
LICENSE_DIR="$RELEASE_DIR/licenses"
FONT_LICENSE_DIR="$LICENSE_DIR/fonts"
DEPENDENCY_LICENSE_DIR="$LICENSE_DIR/dependencies"
mkdir -p "$FONT_LICENSE_DIR"
mkdir -p "$DEPENDENCY_LICENSE_DIR"
cp "$ROOT_DIR/LICENSE" "$LICENSE_DIR/LICENSE"
cp "$ROOT_DIR/THIRD_PARTY_NOTICES.md" "$LICENSE_DIR/THIRD_PARTY_NOTICES.md"
find "$ROOT_DIR/app/src/assets/fonts" -name "OFL-*.txt" -exec cp {} "$FONT_LICENSE_DIR/" \;
find "$ROOT_DIR/app/src/assets/licenses" -name "*.txt" -exec cp {} "$DEPENDENCY_LICENSE_DIR/" \;

echo "🚀 Building Tauri App..."
cd "$ROOT_DIR/app"
pnpm install --frozen-lockfile --ignore-scripts=true
pnpm tauri build --bundles app

echo "🚚 Copying Tauri App artifacts..."
APP_BUNDLE="$ROOT_DIR/app/src-tauri/target/release/bundle/macos/storybook-co-editor.app"

if [[ ! -d "$APP_BUNDLE" ]]; then
  echo "Missing app bundle: $APP_BUNDLE" >&2
  exit 1
fi

echo "🔏 Applying an ad-hoc signature to the app bundle..."
codesign --force --deep --sign - "$APP_BUNDLE"
codesign --verify --deep --strict "$APP_BUNDLE"

cp -R "$APP_BUNDLE" "$RELEASE_DIR/"

APP_RELEASE_BUNDLE="$RELEASE_DIR/storybook-co-editor.app"
case "$(uname -m)" in
  arm64) TARGET_ARCH="aarch64" ;;
  x86_64) TARGET_ARCH="x64" ;;
  *) TARGET_ARCH="$(uname -m)" ;;
esac
DMG_NAME="storybook-co-editor_${VERSION}_${TARGET_ARCH}.dmg"

echo "💿 Creating simple DMG..."
DMG_STAGE=""
APP_ZIP_STAGE=""
cleanup() {
  if [[ -n "$DMG_STAGE" ]]; then
    rm -rf "$DMG_STAGE"
  fi
  if [[ -n "$APP_ZIP_STAGE" ]]; then
    rm -rf "$APP_ZIP_STAGE"
  fi
}
trap cleanup EXIT
DMG_STAGE="$(mktemp -d)"
cp -R "$APP_BUNDLE" "$DMG_STAGE/"
cp -R "$LICENSE_DIR" "$DMG_STAGE/licenses"
ln -s /Applications "$DMG_STAGE/Applications"
# Reserve space for filesystem metadata and allocation overhead.
DMG_SOURCE_KIB="$(du -Ask "$DMG_STAGE" | awk '{print $1}')"
DMG_SIZE_MIB=$(( (DMG_SOURCE_KIB + 1023) / 1024 + 64 ))
hdiutil create \
  -volname "Storybook Co-Editor" \
  -srcfolder "$DMG_STAGE" \
  -size "${DMG_SIZE_MIB}m" \
  -ov \
  -format UDZO \
  "$RELEASE_DIR/$DMG_NAME"

echo "🗜️  Creating app zip..."
APP_ZIP_STAGE="$(mktemp -d)"
cp -R "$APP_RELEASE_BUNDLE" "$APP_ZIP_STAGE/"
cp -R "$LICENSE_DIR" "$APP_ZIP_STAGE/licenses"
if command -v ditto >/dev/null 2>&1; then
  ditto -c -k --sequesterRsrc "$APP_ZIP_STAGE" "$RELEASE_DIR/storybook-co-editor.app.zip"
else
  cd "$APP_ZIP_STAGE"
  zip -qry "$RELEASE_DIR/storybook-co-editor.app.zip" "$(basename "$APP_RELEASE_BUNDLE")" "licenses" -x "*.DS_Store"
fi

echo "🗂️  Creating license notices zip..."
cd "$LICENSE_DIR"
zip -qry "$RELEASE_DIR/storybook-co-editor-licenses-v${VERSION}.zip" . -x "*.DS_Store"

echo "🧾 Writing checksums..."
cd "$RELEASE_DIR"
shasum -a 256 \
  "$DMG_NAME" \
  "storybook-co-editor.app.zip" \
  "storybook-co-editor-licenses-v${VERSION}.zip" \
  > SHA256SUMS.txt

cat > "RELEASE_NOTES_v${VERSION}.md" <<EOF
## Storybook Co-Editor v${VERSION}

### 本次更新 / What's New

- 右侧会话的「本页」「剧本」「画风」「角色」和「记录」共用一个输入框。通过 @ 指定页面、角色、剧本或画风，附加本轮素材，在同一 Codex 线程连续交流、回答澄清问题或开启新会话。
- 支持自然语言逐页精修、单独修改分镜文字及从已有候选继续重绘。候选插画与对应配图方向同步审阅、同步采用。可在会话中按需检查原画或合成页面预览。
- 支持独立设计单视图或正侧背三视图的角色参考图，以及全书画风参考候选。审核后保存到项目，可复用于后续页面。
- 画布上方的文字和图片工具在右侧临时打开，后台绘制与会话继续保留。封面书名与作者独立排版，正文支持默认设置、按页覆盖、对齐和行距。改进按词换行，描边、柔光晕和局部取色的渐隐底色可组合调整。
- 新建绘本默认预留可编辑的封面和扉页。封底和仅用于印刷的实际页面也能交由 AI 编辑和配图。可从页面菜单设置仅用于印刷，在项目配置中管理内容语言和画布比例。
- 内置 Codex App Server 与本机 Storybook MCP 共用编辑器工具，支持按页读取、精确编辑、分页、角色及画风设计和插画候选。修订版本、页 ID 和审核状态在工作台中统一校验，独立 Codex 插件升级为 0.2.0，与应用 1.8.0 的编辑工具配套。

- This page, Script, Style, Characters, and History share one Conversation input. Use @ to target a page, character, script, or book style, attach material for a request, answer clarification questions, and carry follow-up requests through the same Codex thread.
- Refine one page in natural language, edit its storyboard direction independently, or build on an existing illustration candidate. The editor stages and adopts artwork together with its matching direction. Codex can inspect original art or composed page previews when needed.
- Request standalone single-view or front/side/back character sheets and book-wide style reference candidates. Review and save them for reuse across the book.
- The Text and Image canvas tools open temporary inspectors while the conversation and background illustration work continue. Edit the cover title and author separately, configure body typography defaults and page overrides, and adjust alignment and line spacing. Word wrapping and readability have been improved, with composable outline, halo, and a soft backdrop sampled from nearby artwork.
- New books include editable cover and title-page placeholders. AI editing and illustration also work on configured back covers and print-only pages. Set a page’s Print only flag in its menu and manage content languages and canvas ratio in Project settings.
- The built-in Codex App Server and local Storybook MCP share the editor tool catalog for page inspection, precise edits, pagination, reference design, and illustration candidates. The editor checks revisions, stable page IDs, and review state. The separate Codex plugin advances to 0.2.0 for the editor tools in app version 1.8.0.

### 下载内容 / Downloads

- \`$DMG_NAME\`: macOS 安装镜像，推荐普通用户下载。
- \`storybook-co-editor.app.zip\`: macOS App Bundle 压缩包，适合直接解压测试。
- \`storybook-co-editor-licenses-v${VERSION}.zip\`: 应用和内置字体的许可证与第三方 notice。
- \`SHA256SUMS.txt\`: 发布产物校验和。

### 安装说明 / Installation

**中文**

1. 打开 DMG，将应用拖入「应用程序」，或解压应用压缩包后打开应用。
2. 新建或打开项目，选择图片文件、拖入图片或粘贴已复制的图片。

**English**

1. Open the DMG and drag the app into Applications, or unzip the app archive and open the app.
2. Create or open a project, then import image files, drop them into the editor, or paste a copied image.

### 注意事项 / Notes

- 当前构建未包含 Apple notarization。macOS 首次打开时如果出现安全提示，请在 Finder 中右键打开，或到系统设置中允许打开。
- This build is not Apple-notarized. If macOS blocks the first launch, right-click the app in Finder and choose **Open**, or allow it in System Settings.
EOF

find "$RELEASE_DIR" -name ".DS_Store" -delete

echo "✅ Release build complete! All artifacts are in the 'release' directory."
ls -la "$RELEASE_DIR"
