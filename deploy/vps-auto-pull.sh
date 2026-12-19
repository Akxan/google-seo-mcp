#!/usr/bin/env bash
# Runs ON the server from cron: the fallback for the push-triggered deploy.
#
#   */5 * * * * /path/to/google-seo-mcp/deploy/vps-auto-pull.sh >> /var/log/google-seo-mcp-auto-pull.log 2>&1
#
# The workflow deploys by opening an SSH connection from a GitHub runner to the server. Some days that
# connection never arrives (connect timeouts for minutes on end, nothing in the server's sshd or firewall
# logs), and a commit that passed its tests waits until somebody re-runs the job. This closes the gap from
# the other side: the server asks GitHub whether main has a newer commit whose tests passed, and updates
# itself. It needs no inbound connection and, for a public repository, no credentials (set GITHUB_TOKEN
# for a private one, or for a higher API rate limit).
#
# A commit is deployed only when all of this holds:
#   - main on GitHub differs from what is deployed, by more than docs (the workflow's own rule);
#   - every "Build & test" job of that commit has finished with success;
#   - the last of them finished at least GRACE_SECONDS ago, so the push-triggered deploy goes first
#     whenever it can;
#   - this script has not already tried that commit and failed: a broken build is not rebuilt every
#     five minutes (fix it, or run deploy/vps-self-update.sh by hand).
# A line is printed only when the situation changes, so the cron log stays short.
#
#   vps-auto-pull.sh [repo-dir]        DRY_RUN=1 says what it would do and changes nothing
set -euo pipefail

# Everything lives in a function: `git reset` below replaces this very file, and bash reads a script as it
# goes, so the whole body has to be parsed before any of it runs.
main() {
  cd "${1:-$(dirname "$0")/..}"
  local grace=${GRACE_SECONDS:-180}
  local prefix=${TEST_JOB_PREFIX:-Build & test}
  local docs_only='(\.md$|^docs/|^\.env\.example$|^LICENSE$)' # keep in step with .github/workflows/deploy.yml
  local gitdir; gitdir=$(git rev-parse --git-dir)
  local state="$gitdir/auto-pull-state"

  ts() { date -u +%Y-%m-%dT%H:%M:%SZ; }
  # Say it once: the same sentence is not repeated until something else has been said in between.
  note() {
    if [ -n "${DRY_RUN:-}" ]; then echo "$1"; return 0; fi
    [ "$(cat "$state" 2>/dev/null || true)" = "$1" ] && return 0
    printf '%s\n' "$1" > "$state"
    echo "[$(ts)] $1"
  }

  # An update already under way (push-triggered, or an earlier run of this script) holds the lock.
  if command -v flock >/dev/null; then flock -n "$gitdir/deploy.lock" true || exit 0; fi

  git fetch -q origin main 2>/dev/null || exit 0 # GitHub unreachable: the next run tries again
  local new deployed changed
  new=$(git rev-parse origin/main)
  # What vps-self-update.sh last brought up healthy. The checkout's HEAD alone would not do: it moves
  # before the rebuild, so an update that died halfway would look finished.
  deployed=$(cat "$gitdir/deployed-sha" 2>/dev/null || git rev-parse HEAD)
  if [ "$deployed" = "$new" ]; then note "up to date at ${new:0:7}"; exit 0; fi

  changed=$(git diff --name-only "$deployed" "$new" 2>/dev/null) || changed="(unknown: ${deployed:0:7} is not in this checkout)"
  if [ -z "$changed" ] || ! grep -vqE "$docs_only" <<<"$changed"; then
    note "${new:0:7} differs from the deployed ${deployed:0:7} only in docs: nothing to deploy"; exit 0
  fi

  if [ "$(cat "$gitdir/auto-pull-tried" 2>/dev/null || true)" = "$new" ]; then
    note "${new:0:7}: the update tried here failed and is not retried; run deploy/vps-self-update.sh by hand"; exit 0
  fi

  local json verdict
  if [ -n "${CHECK_RUNS_FILE:-}" ]; then
    json=$(cat "$CHECK_RUNS_FILE") # tests feed the answer from a file
  else
    local slug; slug=$(git remote get-url origin | sed -E 's#^(https://([^@/]*@)?github\.com/|git@github\.com:)##; s#\.git$##')
    local auth=(); [ -n "${GITHUB_TOKEN:-}" ] && auth=(-H "Authorization: Bearer $GITHUB_TOKEN")
    json=$(curl -fsS -m 20 -H 'Accept: application/vnd.github+json' ${auth[@]+"${auth[@]}"} \
      "https://api.github.com/repos/$slug/commits/$new/check-runs?per_page=100" 2>/dev/null) \
      || { note "${new:0:7}: GitHub did not give the test results (network or rate limit); asking again next time"; exit 0; }
  fi
  verdict=$(PREFIX="$prefix" GRACE="$grace" python3 -c '
import datetime, json, os, sys
runs = [r for r in json.load(sys.stdin).get("check_runs", []) if str(r.get("name", "")).startswith(os.environ["PREFIX"])]
if not runs:
    print("none")
elif any(r.get("status") != "completed" for r in runs):
    print("running")
elif any(r.get("conclusion") != "success" for r in runs):
    print("failed")
else:
    done = max(datetime.datetime.fromisoformat(r["completed_at"].replace("Z", "+00:00")) for r in runs)
    age = (datetime.datetime.now(datetime.timezone.utc) - done).total_seconds()
    print("ready" if age >= float(os.environ["GRACE"]) else "fresh")
' <<<"$json" 2>/dev/null) || verdict=unreadable

  case "$verdict" in
    ready) ;;
    none) note "${new:0:7}: no test result on GitHub yet"; exit 0 ;;
    running) note "${new:0:7}: tests still running"; exit 0 ;;
    failed) note "${new:0:7}: tests did not pass; not deploying"; exit 0 ;;
    fresh) note "${new:0:7}: tests passed; the push-triggered deploy gets ${grace}s to arrive first"; exit 0 ;;
    *) note "${new:0:7}: could not read the test results GitHub returned; asking again next time"; exit 0 ;;
  esac

  if [ -n "${DRY_RUN:-}" ]; then echo "would deploy ${new:0:7} (deployed: ${deployed:0:7})"; exit 0; fi
  echo "[$(ts)] ${new:0:7}: tests passed and the push-triggered deploy has not arrived; updating from ${deployed:0:7}"
  printf '%s\n' "$new" > "$gitdir/auto-pull-tried"
  git reset -q --hard origin/main # the update script must be the new commit's own, as with the deploy key's forced command
  if bash deploy/vps-self-update.sh; then
    rm -f "$gitdir/auto-pull-tried"
    echo "[$(ts)] ${new:0:7}: deployed by the fallback"
    note "up to date at ${new:0:7}"
  else
    note "${new:0:7}: the update tried here FAILED (output above) and is not retried; run deploy/vps-self-update.sh by hand"
    exit 1
  fi
}
main "$@"
