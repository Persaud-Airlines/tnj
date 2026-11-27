#!/usr/bin/env bash
# Android ↔ NVR integration check without a phone:
# starts the NVR test harness with HTTPS, creates an admin + Android camera,
# issues a pairing code, then runs the Android app's JVM integration test
# (real pairing, certificate pinning and WebSocket streaming code) against it,
# and finally verifies that the NVR recorded the stream.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
HTTP=7581; HTTPS=7582
export FT_DATA_DIR="$WORK/data" FT_HTTP_PORT=$HTTP FT_HTTPS_PORT=$HTTPS FT_HARNESS_LAN=1 FT_LOG_LEVEL=warn
( cd "$ROOT/packages/nvr-service" && npx tsx test/harness.ts > "$WORK/harness.log" 2>&1 ) &
HPID=$!
trap 'kill $HPID 2>/dev/null || true; pkill -f "FT_HTTP_PORT=$HTTP" 2>/dev/null || true' EXIT
for _ in $(seq 1 60); do grep -q HARNESS_LAN "$WORK/harness.log" 2>/dev/null && break; sleep 0.5; done
TOKEN=$(grep -o 'SETUP_TOKEN=[^ ]*' "$WORK/harness.log" | cut -d= -f2)
node "$ROOT/scripts/e2e-setup.mjs" "http://127.0.0.1:$HTTP" "$TOKEN" "$WORK" > "$WORK/pairing.json"
"$ROOT/packages/nvr-service/node_modules/.bin/tsx" -e "require('$ROOT/packages/nvr-service/test/helpers.ts').ensureFixtures()" >/dev/null 2>&1 || true
export FT_E2E_PAIRING="$(cat "$WORK/pairing.json")"
export FT_E2E_H264="${TMPDIR:-/tmp}/ft-test-fixtures/fixture.h264"
test -f "$FT_E2E_H264" || ffmpeg -hide_banner -v error -f lavfi -i testsrc2=size=640x360:rate=15:duration=20 -c:v libx264 -g 15 -sc_threshold 0 -pix_fmt yuv420p -x264-params sliced-threads=0 -bsf:v h264_mp4toannexb -f h264 -y "$FT_E2E_H264"
( cd "$ROOT/android" && ./gradlew testDebugUnitTest --tests '*NvrIntegrationTest*' --no-daemon -q --rerun-tasks )
node "$ROOT/scripts/e2e-verify.mjs" "http://127.0.0.1:$HTTP" "$WORK"
