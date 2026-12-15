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
hdiutil create \
  -volname "Storybook Co-Editor" \
  -srcfolder "$DMG_STAGE" \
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

- 在对话中从选中的插画页提取人物。描述与原画裁图会直接存为角色卡，重复提取可复用已有卡片，整批可撤销。
- 配图和重绘可复用全书的角色卡和项目画风。画风参考图增至六张。
- 原稿面板支持自定义分页要求。配文默认沿用原稿语言，审阅时可以修改要求并重新分页。
- 新建绘本可选择内容语言和画布比例。已有项目可改语言标签、切换比例预设或输入精确宽高。
- 待配图页直接发送页面上下文。有插画的页面预览超时后，聊天也能继续。

- Ask Chat to extract characters from the selected illustration. Descriptions and crops go straight into reusable character cards. A single undo reverts the batch.
- Illustration and redraw reuse the book’s character cards and art direction. Each book can hold up to six style reference images.
- Add pagination instructions in the manuscript panel. Captions default to the manuscript’s language, and you can revise the instructions and paginate again during review.
- Set the content language and canvas ratio when creating a book. In an existing book, change an edition’s language tag, choose an aspect ratio, or enter exact dimensions.
- Pages awaiting art send their editing context directly. Chat continues if an illustrated page’s preview times out.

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
