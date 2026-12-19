#!/usr/bin/env bash
# Runs in the GitHub workflow's deploy job: ask the server over SSH to update itself (the deploy key's forced
# command is deploy/vps-self-update.sh), and decide what a failure means.
#
#   exit 0     the server updated itself;
#   exit 0     SSH never opened a connection and SERVER_PULLS=true: this runner cannot reach the server, which is
#              not a failed deploy when the server pulls for itself (deploy/vps-auto-pull.sh from cron). A warning
#              says so and handoff=true goes to $GITHUB_OUTPUT. Nothing was deployed from here;
#   non-zero   everything else: the update script failed (its own exit code), SSH connected and then failed
#              (wrong key, changed host key, a session that dropped half way), or SSH never connected and
#              nothing else is going to deploy this commit.
#
# Why the second case exists: the route from GitHub's runners to a server is sometimes down for minutes to an
# hour and a half while the server is fine for everyone else (8 times in 9 days in 2026-12; port 443 was
# unreachable from the same runner too, and nothing arrived in the server's sshd or firewall logs). Retrying
# longer rarely helped: of 100 runs, no deploy succeeded after more than two attempts. The server-side pull
# does not depend on that route at all.
#
# Env: SSH_TARGET (user@host), SSH_KEY (private key file), SERVER_PULLS ("true" when the server runs
#      vps-auto-pull.sh from cron), WAITS (seconds between attempts, default "20 40"), PROBE_HOST (also try
#      port 443 there after a failure, to tell a filtered SSH port from a route that is down; empty skips it).
set -uo pipefail
: "${SSH_TARGET:?}" "${SSH_KEY:?}"
waits=(${WAITS-20 40})
attempts=$(( ${#waits[@]} + 1 ))
tries="$attempts attempts"; [ "$attempts" -eq 1 ] && tries="1 attempt"
out=$(mktemp)
trap 'rm -f "$out"' EXIT
# What ssh prints when the connection itself never opens. Only this counts as "could not reach the server".
unreachable='^ssh: connect to host .* port [0-9]+: (Connection timed out|Operation timed out|No route to host|Network is unreachable)'
never_connected=true
web=""
for attempt in $(seq 1 "$attempts"); do
  ssh -i "$SSH_KEY" -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=30 -o ServerAliveInterval=15 "$SSH_TARGET" deploy 2>&1 | tee "$out"
  status=${PIPESTATUS[0]}
  [ "$status" -eq 0 ] && exit 0
  # 255 is ssh's own failure and worth another try; any other code is the update script failing on the server.
  [ "$status" -ne 255 ] && exit "$status"
  grep -qE "$unreachable" "$out" || never_connected=false
  if [ -n "${PROBE_HOST-}" ]; then
    if timeout 10 bash -c 'exec 3<>"/dev/tcp/$0/443"' "$PROBE_HOST" 2>/dev/null; then web="; port 443 answers"; else web="; port 443 does not answer either"; fi
  fi
  [ "$attempt" -eq "$attempts" ] && break
  wait="${waits[$((attempt - 1))]}"
  echo "::warning::SSH to the server failed (attempt $attempt of $attempts$web); retrying in $wait s"
  sleep "$wait"
done

if [ "$never_connected" != true ]; then
  echo "::error::SSH got as far as the server and then failed (the lines above say how). This is not the runner-to-server route: check the deploy key, the known_hosts secret and the server."
  exit 255
fi
if [ "${SERVER_PULLS-}" = true ]; then
  echo "::warning::This runner could not open a connection to the server ($tries$web). Nothing was deployed from here: the server's own cron job (deploy/vps-auto-pull.sh) deploys this commit a few minutes after the tests pass."
  [ -n "${GITHUB_OUTPUT-}" ] && echo "handoff=true" >> "$GITHUB_OUTPUT"
  exit 0
fi
echo "::error::SSH never reached the server ($tries$web). Re-run this job; or let the server pull for itself: run deploy/vps-auto-pull.sh from its cron and set the repository variable DEPLOY_SERVER_PULLS to true."
exit 255
