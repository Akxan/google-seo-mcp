// deploy/ci-trigger.sh decides whether a deploy job is green or red, so the real script runs here against a fake ssh.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../deploy/ci-trigger.sh");
const TIMED_OUT = "ssh: connect to host 203.0.113.7 port 22: Connection timed out";

/**
 * Runs the script with a fake `ssh` first on PATH. `plan` is one line per attempt: "<exit code> <what ssh prints>".
 * Returns the exit code, the output, how many times ssh ran, and what went to GITHUB_OUTPUT.
 */
function trigger(plan, env = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "ci-trigger-"));
  try {
    writeFileSync(path.join(dir, "plan"), plan.join("\n") + "\n");
    writeFileSync(path.join(dir, "ssh"), `#!/usr/bin/env bash
n=$(cat "${dir}/count" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "${dir}/count"
line=$(sed -n "\${n}p" "${dir}/plan")
echo "\${line#* }"
exit "\${line%% *}"
`);
    chmodSync(path.join(dir, "ssh"), 0o755);
    const r = spawnSync("bash", [SCRIPT], {
      encoding: "utf8",
      env: { PATH: `${dir}:${process.env.PATH}`, SSH_TARGET: "deploy@203.0.113.7", SSH_KEY: path.join(dir, "key"), WAITS: "0 0", GITHUB_OUTPUT: path.join(dir, "output"), ...env },
    });
    return {
      code: r.status,
      out: r.stdout + r.stderr,
      calls: Number(readFileSync(path.join(dir, "count"), "utf8")),
      output: existsSync(path.join(dir, "output")) ? readFileSync(path.join(dir, "output"), "utf8") : "",
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("ci-trigger: a deploy that works is one ssh call and exit 0", () => {
  const r = trigger(["0 == healthy after 3x2s"]);
  assert.equal(r.code, 0);
  assert.equal(r.calls, 1);
  assert.match(r.out, /healthy after/);
  assert.equal(r.output, "");
});

test("ci-trigger: the update script failing on the server fails the job with its code, without a retry", () => {
  const r = trigger(["1 !! container did not become healthy"], { SERVER_PULLS: "true" });
  assert.equal(r.code, 1);
  assert.equal(r.calls, 1);
  assert.equal(r.output, "");
});

test("ci-trigger: a server that cannot be reached is a hand-off, not a failure, when the server pulls for itself", () => {
  const r = trigger([`255 ${TIMED_OUT}`, `255 ${TIMED_OUT}`, `255 ${TIMED_OUT}`], { SERVER_PULLS: "true" });
  assert.equal(r.code, 0);
  assert.equal(r.calls, 3);
  assert.equal(r.output, "handoff=true\n");
  assert.match(r.out, /::warning::This runner could not open a connection to the server \(3 attempts\)\. Nothing was deployed from here/);
  assert.doesNotMatch(r.out, /::error::/);
});

test("ci-trigger: the same unreachable server is a failure when nothing else will deploy the commit", () => {
  for (const env of [{}, { SERVER_PULLS: "" }, { SERVER_PULLS: "false" }]) {
    const r = trigger([`255 ${TIMED_OUT}`, `255 ${TIMED_OUT}`, `255 ${TIMED_OUT}`], env);
    assert.equal(r.code, 255);
    assert.equal(r.output, "");
    assert.match(r.out, /::error::SSH never reached the server/);
    assert.match(r.out, /DEPLOY_SERVER_PULLS/);
  }
});

test("ci-trigger: a later attempt that gets through deploys normally", () => {
  const r = trigger([`255 ${TIMED_OUT}`, "0 == healthy after 2x2s"], { SERVER_PULLS: "true" });
  assert.equal(r.code, 0);
  assert.equal(r.calls, 2);
  assert.equal(r.output, "");
  assert.match(r.out, /::warning::SSH to the server failed \(attempt 1 of 3\); retrying in 0 s/);
});

test("ci-trigger: ssh failing after it connected is never a hand-off", () => {
  for (const said of [
    "deploy@203.0.113.7: Permission denied (publickey).",
    "Host key verification failed.",
    "ssh: connect to host 203.0.113.7 port 22: Connection refused",
    "Timeout, server 203.0.113.7 not responding.",
  ]) {
    const r = trigger([`255 ${said}`, `255 ${said}`, `255 ${said}`], { SERVER_PULLS: "true" });
    assert.equal(r.code, 255, said);
    assert.equal(r.output, "", said);
    assert.match(r.out, /::error::SSH got as far as the server and then failed/, said);
  }
  // One dropped session among the timeouts leaves the server in an unknown state: still a failure.
  const mixed = trigger(["255 client_loop: send disconnect: Broken pipe", `255 ${TIMED_OUT}`, `255 ${TIMED_OUT}`], { SERVER_PULLS: "true" });
  assert.equal(mixed.code, 255);
  assert.equal(mixed.output, "");
});

test("ci-trigger: other ways of not getting there count as unreachable too", () => {
  for (const reason of ["No route to host", "Network is unreachable", "Operation timed out"]) {
    const said = `ssh: connect to host 203.0.113.7 port 22: ${reason}`;
    const r = trigger([`255 ${said}`, `255 ${said}`, `255 ${said}`], { SERVER_PULLS: "true" });
    assert.equal(r.code, 0, reason);
    assert.equal(r.output, "handoff=true\n", reason);
  }
});

test("ci-trigger: WAITS sets how many attempts there are", () => {
  const one = trigger([`255 ${TIMED_OUT}`], { SERVER_PULLS: "true", WAITS: "" });
  assert.equal(one.calls, 1);
  assert.equal(one.code, 0);
  assert.match(one.out, /\(1 attempt\)/);
});
