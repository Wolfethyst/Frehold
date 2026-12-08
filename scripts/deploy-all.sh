#!/usr/bin/env bash
# deploy-all.sh — ATOMIC dual-surface deploy: Fly + Arweave, feature parity enforced.
#
# Why this exists: two consecutive drift incidents where Fly got a feature
# and Arweave didn't until someone noticed the missing UX later (banner fix,
# ops tabs). Root cause: three separate motions (push/CI/Fly, then a manual
# Arweave storefront run "later"). Now there is ONE command and BOTH surfaces
# must verify before this script reports success. Either surface failing =
# nonzero exit + loud failure message. No partial success.
#
# Sequence:
#   1. Tests must be green (no deploy on red).
#   2. Commit + push if dirty.
#   3. Wait for CI image; deploy Fly; verify served bytes.
#   4. Run the Arweave storefront deploy (server with FREHOLD_DEPLOY_STOREFRONT=1).
#   5. Verify BOTH surfaces serve the SAME build (matching fingerprint bytes).
#
# Usage:
#   ./scripts/deploy-all.sh [--verify "SYMBOL"]     # full: test, push, fly, arweave, parity
#   ./scripts/deploy-all.sh --skip-push              # repo already pushed
#   ./scripts/deploy-all.sh --verify "SYMBOL" --skip-push
set -euo pipefail
cd "$(dirname "$0")/.."

VERIFY_SYMBOL=""
SKIP_PUSH=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --verify)    VERIFY_SYMBOL="$2"; shift ;;
    --skip-push) SKIP_PUSH=1 ;;
    *) echo "unknown arg: $1"; exit 1 ;;
  esac
  shift
done

FAIL () { echo ""; echo "❌ DEPLOY INCOMPLETE: $1"; echo "   The other surface may be stale — check parity before continuing work."; exit 1; }

echo "═══ [0/5] Tests first — no deploy on red ═══"
# Exit-code truth, not text-scraping: vitest exits nonzero iff tests failed.
# (Grepping the reporter text broke when mid-run stdout output interleaved
# with the summary line — a false red that blocked a good deploy.)
( cd services/identity && npx vitest run >/dev/null 2>&1 ) \
  || FAIL "tests are not green — run npx vitest run in services/identity for details"

echo "═══ [1/5] Commit + push (if dirty) ═══"
if [[ $SKIP_PUSH -eq 0 ]]; then
  if [[ -n "$(git status --porcelain)" ]]; then
    git add -A
    git commit -m "Automated deploy: $(git log -1 --format=%h) working-tree state (deploy-all)" \
      || FAIL "commit failed"
  fi
  git push || FAIL "push failed"
fi

echo "═══ [2/5] Fly (image wait + deploy + byte verify) ═══"
./scripts/deploy-fly.sh ${SKIP_PUSH:+--skip-push} ${VERIFY_SYMBOL:+--verify "$VERIFY_SYMBOL"} \
  || FAIL "Fly deploy failed"

echo "═══ [3/5] Arweave storefront (x402 upload + manifest + ArNS Set-Record) ═══"
cd services/identity
AR_OUT="$(timeout 240 env FREHOLD_DEPLOY_STOREFRONT=1 npx tsx --env-file=.env src/server.ts 2>&1)" \
  || FAIL "Arweave storefront run failed. Output tail: $(echo "$AR_OUT" | tail -5)"
MANIFEST_TXID="$(echo "$AR_OUT" | grep -oE 'MANIFEST TXID: [A-Za-z0-9_-]+' | head -1 | cut -d' ' -f3)"
[[ -n "$MANIFEST_TXID" ]] || FAIL "no MANIFEST TXID in Arweave deploy output — run likely truncated. Tail: $(echo "$AR_OUT" | tail -5)"
echo "    manifest: $MANIFEST_TXID"
echo "    Set-Record: $(echo "$AR_OUT" | grep -c 'Set-Record sent')"

echo "═══ [4/5] ArNS propagation wait (record must resolve to the new manifest) ═══"
RESOLVED=""
for i in $(seq 1 12); do
  sleep 20
  RID="$(curl -sI --max-time 15 https://frehold.ar.io/ | grep -i 'x-arns-resolved-id' | head -1 | tr -d '\r' | awk '{print $2}')"
  echo "    poll $i: resolved -> ${RID:-none}"
  if [[ "$RID" == "$MANIFEST_TXID" ]]; then RESOLVED="$RID"; break; fi
done
[[ -n "$RESOLVED" ]] || FAIL "ArNS did not resolve to the new manifest within 4 minutes. Manifest $MANIFEST_TXID may still propagate — check https://frehold.ar.io/ manually before retrying."

echo "═══ [5/5] Parity check: both surfaces must serve identical bytes ═══"
# Fingerprint a content file that changes per deploy: index.html build stamp
FLY_FP="$(curl -s --max-time 15 "https://frehold.fly.dev/index.html" | md5sum | cut -d' ' -f1)"
ARW_FP="$(curl -s --max-time 15 "https://frehold.ar.io/index.html?cb=$(date +%s)" | md5sum | cut -d' ' -f1)"
echo "    Fly index.html  md5: $FLY_FP"
echo "    Arweave index.html md5: $ARW_FP"
if [[ "$FLY_FP" != "$ARW_FP" ]]; then
  FAIL "PARITY BROKEN: Fly and Arweave serve different index.html bytes. Diff and re-run."
fi

echo ""
echo "✅ DEPLOY COMPLETE — feature parity verified:"
echo "   Fly:     https://frehold.fly.dev  (md5 $FLY_FP)"
echo "   Arweave: https://frehold.ar.io   (manifest $MANIFEST_TXID)"
echo "   Both surfaces serving identical storefront bytes."
