#!/usr/bin/env bash
# deploy-fly.sh — push-triggered Fly rollout WITHOUT the CI race.
#
# The race: pushing to main starts a GHCR image build (~2-3 min). Deploying
# before it finishes serves the OLD image. This script pushes, waits for the
# fresh image, deploys, and verifies the served bytes.
#
# Usage:
#   ./scripts/deploy-fly.sh                    # push (if dirty) + wait + deploy
#   ./scripts/deploy-fly.sh --skip-push        # image should already be built
#   ./scripts/deploy-fly.sh --verify "SYMBOL"  # also grep served bytes after
set -euo pipefail
cd "$(dirname "$0")/.."

APP=frehold
IMAGE=ghcr.io/wolfethyst/frehold:latest
MAX_WAIT=900   # seconds to wait for CI
POLL=15

SKIP_PUSH=0
VERIFY_SYMBOL=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-push) SKIP_PUSH=1 ;;
    --verify)    VERIFY_SYMBOL="$2"; shift ;;
    *) echo "unknown arg: $1"; exit 1 ;;
  esac
  shift
done

[[ -x "$HOME/.fly/bin/fly" ]] && export PATH="$HOME/.fly/bin:$PATH"
command -v fly >/dev/null || { echo "flyctl not found"; exit 1; }

if [[ $SKIP_PUSH -eq 0 ]]; then
  if [[ -n "$(git status --porcelain)" ]]; then
    echo "» committing uncommitted changes…"
    git add -A && git commit -m "deploy: $(date -u +%FT%TZ)" --quiet
  fi
  PREV_RUN=$(gh run list --branch main --limit 1 --json databaseId --jq '.[0].databaseId' 2>/dev/null || echo 0)
  echo "» pushing to main…"
  REMOTE_HEAD_BEFORE=$(git ls-remote origin main 2>/dev/null | cut -f1)
  git push origin main --quiet
  REMOTE_HEAD_AFTER=$(git ls-remote origin main 2>/dev/null | cut -f1)
  if [[ "$REMOTE_HEAD_BEFORE" == "$REMOTE_HEAD_AFTER" ]]; then
    echo "  (remote already at HEAD — no new CI run will appear; skipping new-run gate)"
    PREV_RUN=0
  fi
else
  # --skip-push: still gate on CI for THIS commit (headSha must match HEAD).
  PREV_RUN=-1
fi

echo "» waiting for CI to finish building the image (up to ${MAX_WAIT}s)…"
# Poll GitHub Actions: wait until the latest main run is completed and green.
start=$(date +%s)
status="waiting"
while :; do
  if command -v gh >/dev/null 2>&1; then
    status=$(gh run list --branch main --limit 1 --json status,conclusion,databaseId --jq '.[0] | "\(.status) \(.conclusion) \(.databaseId)"' 2>/dev/null || echo "unknown")
    set -- $status
    RUN_ID="${3:-0}"
    if [[ "$PREV_RUN" == "-1" ]]; then
      # skip-push mode: latest run must be completed+green AND built from HEAD.
      HEAD_SHA=$(git rev-parse HEAD)
      RUN_SHA=$(gh run list --branch main --limit 1 --json headSha --jq '.[0].headSha' 2>/dev/null || echo "")
      if [[ "${1:-}" == "completed" && "${2:-}" == "success" && "$RUN_SHA" == "$HEAD_SHA" ]]; then
        echo "✓ CI green for current HEAD ($HEAD_SHA)."
        break
      fi
      status="waiting for CI run for HEAD ${HEAD_SHA:0:7} (latest run is ${RUN_SHA:0:7})"
    elif [[ "$PREV_RUN" != "0" && "$RUN_ID" == "$PREV_RUN" ]]; then
      status="waiting for new CI run to appear (latest is still #$RUN_ID)"
    elif [[ "${1:-}" == "completed" ]]; then
      if [[ "${2:-}" != "success" ]]; then
        echo "✘ CI run concluded: ${2:-unknown}. Aborting deploy — fix the build first."
        exit 1
      fi
      echo "✓ CI green."
      break
    fi
  else
    echo "  (gh CLI not found — cannot poll CI. Install gh, or run with --skip-push once you've confirmed the build is green.)"
    exit 1
  fi
  if (( $(date +%s) - start > MAX_WAIT )); then
    echo "✘ timed out waiting for CI. Deploying nothing. Retry with --skip-push once CI is green."
    exit 1
  fi
  printf '  …(%ss) %s\n' "$(( $(date +%s) - start ))" "${status%% *}"
  sleep $POLL
done

echo "» deploying image to Fly ($APP)…"
fly deploy -a "$APP" --image "$IMAGE" --strategy immediate

if [[ -n "$VERIFY_SYMBOL" ]]; then
  echo "» verifying served bytes contain: $VERIFY_SYMBOL"
  ok=0
  for _ in {1..10}; do
    hit=$(curl -s --max-time 15 "https://frehold.fly.dev/" | grep -c "$VERIFY_SYMBOL" || true)
    hs=$(curl -s --max-time 15 "https://frehold.fly.dev/modules/views.js" | grep -c "$VERIFY_SYMBOL" || true)
    if (( hit + hs > 0 )); then ok=1; break; fi
    sleep 10
  done
  if (( ok )); then echo "✓ '$VERIFY_SYMBOL' found in served bytes."
  else echo "✘ '$VERIFY_SYMBOL' NOT in served bytes after 10 tries — investigate before telling anyone it shipped."; exit 1; fi
fi

echo "✓ Fly deploy complete: https://frehold.fly.dev"
