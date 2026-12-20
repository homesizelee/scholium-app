#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
BUILD_DIR="$ROOT_DIR/build"
APP_BUNDLE="$BUILD_DIR/SCHOLIUM.app"
CONTENTS="$APP_BUNDLE/Contents"
MACOS_DIR="$CONTENTS/MacOS"
RES_DIR="$CONTENTS/Resources"
WEB_DIR="$RES_DIR/web"

echo "==> Building native macOS app: $APP_BUNDLE"
rm -rf "$APP_BUNDLE"
mkdir -p "$MACOS_DIR" "$WEB_DIR"

# 1. Compile native Swift desktop binary
swiftc -O \
  -framework Cocoa \
  -framework WebKit \
  "$ROOT_DIR/desktop/ScholiumDesktop.swift" \
  -o "$MACOS_DIR/SCHOLIUM"

# 2. Bundle web assets inside Resources/web
cp "$ROOT_DIR/index.html" "$ROOT_DIR/styles.css" "$ROOT_DIR/manifest.json" "$ROOT_DIR/sw.js" "$WEB_DIR/"
cp -R "$ROOT_DIR/js" "$ROOT_DIR/data" "$ROOT_DIR/icons" "$ROOT_DIR/cloud" "$WEB_DIR/"

# 3. Generate macOS AppIcon.icns directly from icon-512.png (100% valid Apple ICNS container)
if [ -f "$ROOT_DIR/icons/icon-512.png" ]; then
  python3 - "$ROOT_DIR/icons/icon-512.png" "$RES_DIR/AppIcon.icns" <<'PY'
import struct, subprocess, sys, tempfile, pathlib

src = pathlib.Path(sys.argv[1])
out = pathlib.Path(sys.argv[2])
chunks = []
with tempfile.TemporaryDirectory() as td:
    for tag, sz in [(b'ic07', 128), (b'ic08', 256), (b'ic09', 512)]:
        tmp = pathlib.Path(td) / f"{sz}.png"
        if sz == 512:
            data = src.read_bytes()
        else:
            subprocess.run(["sips", "-z", str(sz), str(sz), str(src), "--out", str(tmp)], check=True, stdout=subprocess.DEVNULL)
            data = tmp.read_bytes()
        chunks.append(tag + struct.pack(">I", len(data) + 8) + data)

body = b"".join(chunks)
icns = b"icns" + struct.pack(">I", len(body) + 8) + body
out.write_bytes(icns)
PY
fi

# 4. Write Info.plist
cat > "$CONTENTS/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>ja</string>
  <key>CFBundleExecutable</key>
  <string>SCHOLIUM</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>jp.scholium.academic.reader</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>SCHOLIUM</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>5.5.0</string>
  <key>CFBundleVersion</key>
  <string>550</string>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
PLIST

# 5. Ad-hoc codesign so macOS launches cleanly without Gatekeeper quarantine issues locally
codesign --force --deep --sign - "$APP_BUNDLE" >/dev/null 2>&1 || true

echo "==> Done! App bundle created at: $APP_BUNDLE"
ls -lh "$MACOS_DIR/SCHOLIUM"
