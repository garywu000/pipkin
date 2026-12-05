#!/bin/sh
# Build a fresh app and distribution zip from this source checkout.
set -eu

if [ "${PIPKIN_NOTARIZE:-0}" = "1" ]; then
  : "${PIPKIN_SIGN_IDENTITY:?Set PIPKIN_SIGN_IDENTITY to a Developer ID Application signing identity.}"
  : "${PIPKIN_NOTARY_PROFILE:?Set PIPKIN_NOTARY_PROFILE to a notarytool keychain profile.}"
fi

sign_code() {
  if [ "${PIPKIN_NOTARIZE:-0}" = "1" ] && [ -n "${2:-}" ]; then
    /usr/bin/codesign --force --options runtime --timestamp --entitlements "$2" --sign "$PIPKIN_SIGN_IDENTITY" "$1"
  elif [ "${PIPKIN_NOTARIZE:-0}" = "1" ]; then
    /usr/bin/codesign --force --options runtime --timestamp --sign "$PIPKIN_SIGN_IDENTITY" "$1"
  else
    /usr/bin/codesign --force --sign - "$1"
  fi
}

if [ "$(uname -s)" != "Darwin" ]; then
  echo "Pipkin's app bundle builds on macOS." >&2
  exit 1
fi
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(dirname "$here")"
output="${1:-$repo/build}"
mkdir -p "$output"
output="$(cd "$output" && pwd -P)"
archive="Pipkin-macos-$(uname -m).zip"
if [ -e "$output/Pipkin.app" ] || [ -e "$output/$archive" ]; then
  echo "Choose an output folder without an existing Pipkin app or zip." >&2
  exit 1
fi

scratch="$(mktemp -d "$output/.pipkin.XXXXXX")"
trap 'rm -rf "$scratch"' EXIT
app="$scratch/Pipkin.app"
resources="$app/Contents/Resources"
picker="$resources/Folder Picker.app"
mkdir -p "$resources/shell" "$picker/Contents/MacOS"
cp "$here/Info.plist" "$app/Contents/Info.plist"
cp "$here/LocalModel.icns" "$resources/"
cp -R "$repo/dist" "$resources/"
cp "$repo/server.py" "$repo/agent.py" "$repo/artifacts.py" "$repo/platform_os.py" "$repo/skills.py" "$repo/scheduler.py" "$repo/quickask.py" "$repo/updater.py" "$repo/github_connector.py" "$repo/github_workflows.py" "$repo/drive_connector.py" "$repo/speech.py" "$repo/natural_voice.py" \
  "$repo/choose-folder.m" "$repo/read-pdf.m" "$resources/"
cp "$here"/Pipkin*.m "$here"/Pipkin*.h "$here/Sprig.png" "$here/build.sh" "$resources/shell/"
cp "$repo/Folder Picker.app/Contents/Info.plist" "$picker/Contents/Info.plist"

xcrun clang -fobjc-arc -O2 -mmacosx-version-min=12.0 -framework AppKit \
  "$repo/choose-folder.m" -o "$picker/Contents/MacOS/choose-folder"
xcrun clang -fobjc-arc -O2 -mmacosx-version-min=12.0 -framework AppKit -framework PDFKit -framework CoreText -framework CoreGraphics \
  "$repo/read-pdf.m" -o "$resources/read-pdf"
sh "$here/build.sh" "$app"
sh "$here/build-whisper.sh" "$resources/whisper-cli"
# Pipkin's own Google sign-in client: kept in the maintainer's Keychain (base64 of the Desktop client JSON), never in git.
if google_client="$(/usr/bin/security find-generic-password -s pipkin-google-client -w 2>/dev/null)"; then
  printf '%s' "$google_client" | /usr/bin/base64 -D > "$resources/google-client.json"
  /usr/bin/python3 -c "import json,sys; d=json.load(open(sys.argv[1]))['installed']; assert d['client_id'].endswith('.apps.googleusercontent.com') and d['client_secret']" "$resources/google-client.json"
  echo "Google sign-in: included"
else
  echo "Google sign-in: not configured (Advanced own-client only)"
fi
sign_code "$resources/whisper-cli"
sh "$here/build-tts.sh" "$resources"
for binary in "$resources/libonnxruntime.dylib" "$resources/libsherpa-onnx-c-api.dylib" "$resources/pipkin-tts"; do
  sign_code "$binary"
done
sign_code "$picker"
sign_code "$resources/read-pdf"
# The app itself needs the microphone entitlement under Hardened Runtime (dictation and Voice).
sign_code "$app" "$here/Pipkin.entitlements"
/usr/bin/codesign --verify --deep --strict "$app"
/usr/bin/ditto -c -k --norsrc --keepParent "$app" "$scratch/$archive"

if [ "${PIPKIN_NOTARIZE:-0}" = "1" ]; then
  xcrun notarytool submit "$scratch/$archive" --keychain-profile "$PIPKIN_NOTARY_PROFILE" --wait
  xcrun stapler staple "$app"
  rm "$scratch/$archive"
  /usr/bin/ditto -c -k --norsrc --keepParent "$app" "$scratch/$archive"
  spctl --assess --type execute -v "$app"
fi

mv "$app" "$scratch/$archive" "$output/"
echo "Built $output/Pipkin.app and $output/$archive"
