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

- 每一页支持多幅插画与多段文字。新增满版、左右、上下、网格、两个方向的对角布局与自由布局，图文区域可直接在画布上移动、缩放并分别编辑。对角布局按行交替安排插画与对侧配文。
- 在「本页」分别编辑每个文字区域的内容、每幅插画的配图方向和候选版本。各幅插画可独立绘制、精修、审核与采用，生成时使用该区域的宽高比例、全书画风、角色参考及已有邻近插画。
- 可在现有绘本页之前或之后插入待配图故事页或普通空白页，也可以将未采用插画的草稿页转为普通空白页。剧本支持按指定范围和步长批量调整正文页号，同时处理同页的多个文字槽与页号冲突。
- 改进草稿、插画候选和队列的状态恢复。页面或区域变化后可基于当前目标重试，失效的单个任务不会阻塞队列中的其他区域。旧绘本继续保留原有单图页面、剧本、已采用插画和排版设置。
- 内置 Codex App Server 与本机 Storybook MCP 共用图文布局和区域编辑工具，可用自然语言直接设置布局、创建或修改区域、检查独立原画与整页预览，并在同一轮请求同页多幅插画。页面与区域均以稳定 ID 定位，审核及修订状态同步校验。Codex 插件升级为 0.3.0，与应用 1.9.0 配套。
- 同一套多区域排版可用于编辑画布、印刷 PDF、电子 PDF 和多语言网页出版包。各内容语言共享插画并独立保存文字、样式及文字区域布局。网页出版包支持新增 20261222.01 格式，符合旧格式的绘本仍可输出 20260908.02 版本。

- Each page can contain multiple illustrations and text areas. Choose full-page, side-by-side, top-and-bottom, grid, either diagonal direction, or a free layout. Move, resize, and edit each region on the canvas. The diagonal presets alternate rectangular illustrations and opposite captions down the page.
- Edit every caption, illustration direction, and candidate in This Page. Illustrations can be generated, refined, reviewed, and adopted independently, using the region's aspect ratio, the book's art direction and character references, and neighboring artwork.
- Insert planned story pages or ordinary blank pages before or after existing pages, and convert unillustrated draft pages to ordinary blanks. Shift a chosen range of script page numbers by a specified amount, including secondary text slots, with collision checks.
- Draft, illustration candidate, and queue recovery have been improved. Retry against the current page or region after changes, while an invalid individual request no longer blocks the remaining queue. Existing books retain their original single-picture pages, scripts, approved artwork, and layout settings.
- The built-in Codex App Server and local Storybook MCP share layout and region tools. Use natural language to set layouts, create or modify regions, inspect individual artwork or whole-page previews, and request several independent illustrations on the same page in one turn. Stable page and region IDs, revisions, and review status are checked. The Codex plugin advances to 0.3.0 for app version 1.9.0.
- Multi-region page layouts work across the editing canvas, print PDF, electronic PDF, and multilingual web publication packages. Editions share illustrations and retain their own text, styles, and text-region layouts. Web publication supports the new 20261222.01 format, while compatible legacy layouts continue to export as 20260908.02.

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
