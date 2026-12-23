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

- 新增可选的 Antigravity CLI（AGY/Gemini）。Codex 与 Gemini 共用绘本会话和编辑工具，可分别选择模型和推理强度，并指定默认润色模型。插画继续由 Codex 绘制。两个 CLI 都支持自动检测及手动配置，模型列表提前加载，界面显示可获得的额度状态与单轮 Token 用量。
- 会话按需读取绘本上下文、工具定义、原稿、历史和参考图，减少重复发送的数据。本地会话记录按绘本持久保存，支持恢复和切换历史会话、继续对话，已采用的角色和画风参考可跨会话复用。
- 可以同时打开多个绘本，每本书只允许一个可写实例。各窗口独立管理图片服务、会话和绘图任务；外部 MCP 可列出打开的绘本并显式选择项目，使用稳定 ID 与修订版本校验操作。配套 Codex 插件更新为 0.4.0。
- macOS 标题栏融入编辑器工具栏，支持查看和自定义快捷键。优化文字按词换行、文本区域高度自适应、隐藏本页配文、页面缩略图和菜单交互。多图页面可以恢复单图满版，并保留优先选择的插画、归并配文。
- 图片和页面操作各自独立。支持复制原图、粘贴到指定图像区域、粘贴为新页，以及清空单幅图或全页插画。插页、删页支持同时调整剧本或保留原剧本页号。图片回收站保留最近 30 张可恢复的图片，可复制原图并粘贴到需要的位置，常用编辑操作可撤销。
- 现有单图、多图绘本和各语言独立版式可继续使用，出版支持电子 PDF、印刷 PDF 和多语言网页出版包。

- Optional Antigravity CLI (AGY/Gemini) joins Codex in a shared conversation and editor toolset. Choose models and reasoning effort, set a preferred proofreading model, and use Codex for illustration. Both CLIs support automatic discovery and manual configuration, model lists load in advance, and available quota and per-turn token usage are displayed.
- Conversations retrieve book context, tool definitions, manuscripts, history, and reference images on demand to reduce repeated input. Local conversations persist per book, with history selection and continued editing. Approved character and style references remain available across conversations.
- Open multiple books at once, with one writable instance per book. Each window manages its image service, conversation, and illustration tasks independently. External MCP clients can list open books and select a project explicitly, with stable IDs and revision checks. The companion Codex plugin is now 0.4.0.
- The macOS title bar integrates with the editor toolbar. Keyboard shortcuts can be viewed and customized. Text wrapping, auto-height text regions, page caption visibility, thumbnails, and menu behavior have been improved. Return a multi-image page to a full-page layout while keeping the preferred illustration and merging captions.
- Image and page operations are now distinct. Copy original artwork, paste into a specific image region, paste as a new page, or clear one or all images on a page. Insert or remove pages with corresponding script changes or keep existing script numbering. Copy originals from the latest 30 eligible images in Trash and paste into the desired region. Common edits can be undone.
- Existing single- and multi-image books retain their editable layouts and per-language styles. Electronic PDF, imposed print PDF, and multilingual web publication exports remain available.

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
