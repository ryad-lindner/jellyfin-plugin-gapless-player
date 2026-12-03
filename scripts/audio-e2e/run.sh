#!/usr/bin/env bash
# Plays a generated gapless album through the built client bundle in headless
# Firefox and checks the recorded output for gaps. Arguments go to
# audio_e2e.py (see --help); results land in scripts/audio-e2e/out/.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
image=gapless-audio-e2e
bundle="$repo/Jellyfin.Plugin.GaplessPlayer/Web/gaplessPlayer.js"

# A missing file would make docker create a root-owned directory in its place.
[[ -f "$bundle" ]] || { echo "no client bundle at $bundle: build the client first" >&2; exit 1; }
if [[ -n "$(find "$repo/client/src" -newer "$bundle" -name '*.ts' -print -quit)" ]]; then
    echo "warning: client/src is newer than the bundle; rebuild the client to test your changes" >&2
fi

docker build -q -t "$image" "$here" >/dev/null
mkdir -p "$here/out"
docker run --rm --init --shm-size=1g --network none --cap-drop ALL --security-opt no-new-privileges \
    -u "$(id -u):$(id -g)" -e HOME=/tmp -e XDG_RUNTIME_DIR=/tmp/xdg \
    -v "$bundle:/e2e/gaplessPlayer.js:ro" \
    -v "$here/out:/out" \
    "$image" --out /out "$@"
