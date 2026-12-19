import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// deploy/vps-auto-pull.sh decides, on the server, whether to deploy a commit nobody triggered. Each case
// builds a throwaway "GitHub" (a bare repository), a "server" checkout of it, and hands the script the
// test results from a file instead of the API.
const script = path.resolve("deploy/vps-auto-pull.sh");
const has = (cmd) => spawnSync(cmd, ["--version"], { stdio: "ignore" }).status === 0;
const missing = ["bash", "git", "python3"].filter((c) => !has(c));
// On a developer machine a missing tool skips the suite; in CI it must fail, or the check silently stops existing.
const skip = process.platform === "win32" || (missing.length > 0 && !process.env.CI) ? `needs ${missing.join(", ") || "a POSIX shell"}` : false;

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "auto-pull-"));
  const origin = path.join(root, "origin.git");
  const dev = path.join(root, "dev");
  const server = path.join(root, "server");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "clone", "-q", origin, dev);
  git(dev, "checkout", "-q", "-b", "main");
  const push = (file, body) => {
    fs.mkdirSync(path.dirname(path.join(dev, file)), { recursive: true });
    fs.writeFileSync(path.join(dev, file), body);
    git(dev, "add", "-A");
    git(dev, "commit", "-q", "-m", `change ${file}`);
    git(dev, "push", "-q", "origin", "main");
    return git(dev, "rev-parse", "HEAD");
  };
  // The stand-in for the real update script: records what it "brought up", or fails when told to.
  push("deploy/vps-self-update.sh", 'if [ -f deploy/fail ]; then echo "!! build failed"; exit 1; fi\ngit rev-parse HEAD > "$(git rev-parse --git-dir)/deployed-sha"\necho "== updated"\n');
  git(root, "clone", "-q", origin, server);
  const run = (checkRuns, env = {}) => {
    const file = path.join(root, "check-runs.json");
    fs.writeFileSync(file, typeof checkRuns === "string" ? checkRuns : JSON.stringify({ check_runs: checkRuns }));
    const r = spawnSync("bash", [script, server], { encoding: "utf8", env: { ...process.env, CHECK_RUNS_FILE: file, GRACE_SECONDS: "180", ...env } });
    return { out: r.stdout + r.stderr, status: r.status };
  };
  const gitdir = path.join(server, ".git");
  return { root, server, gitdir, push, run, head: () => git(server, "rev-parse", "HEAD") };
}

const ago = (seconds) => new Date(Date.now() - seconds * 1000).toISOString();
const job = (name, conclusion, finishedSecondsAgo = 600, status = "completed") => ({ name, status, conclusion, completed_at: status === "completed" ? ago(finishedSecondsAgo) : null });
const green = (finishedSecondsAgo = 600) => [job("Build & test (22.19.0)", "success", finishedSecondsAgo), job("Build & test (26)", "success", finishedSecondsAgo + 20), job("Deploy to VPS", "failure")];
const dry = { DRY_RUN: "1" };

test("auto-pull leaves an up-to-date server and a docs-only change alone", { skip }, () => {
  const s = sandbox();
  assert.match(s.run(green(), dry).out, /^up to date at [0-9a-f]{7}\n$/);
  s.push("README.md", "words\n");
  s.push("docs/index.html", "<p>page</p>\n");
  assert.match(s.run(green(), dry).out, /only in docs: nothing to deploy/);
  fs.rmSync(s.root, { recursive: true, force: true });
});

test("auto-pull deploys only a commit whose every test job passed, and not before the grace period", { skip }, () => {
  const s = sandbox();
  s.push("src/a.ts", "export {};\n");
  assert.match(s.run([], dry).out, /no test result on GitHub yet/);
  assert.match(s.run([job("Deploy to VPS", "success")], dry).out, /no test result/, "only jobs named like the test job count");
  assert.match(s.run([job("Build & test (22.19.0)", "success"), job("Build & test (26)", null, 0, "in_progress")], dry).out, /tests still running/);
  assert.match(s.run([job("Build & test (22.19.0)", "failure"), job("Build & test (26)", "success")], dry).out, /tests did not pass; not deploying/);
  assert.match(s.run([job("Build & test (26)", "cancelled")], dry).out, /tests did not pass/);
  assert.match(s.run(green(30), dry).out, /push-triggered deploy gets 180s to arrive first/);
  assert.match(s.run("not json", dry).out, /could not read the test results/);
  assert.match(s.run(green(), dry).out, /^would deploy [0-9a-f]{7} \(deployed: [0-9a-f]{7}\)\n$/);
  // A dry run changes nothing.
  assert.equal(fs.existsSync(path.join(s.gitdir, "auto-pull-state")), false);
  assert.equal(fs.existsSync(path.join(s.gitdir, "deployed-sha")), false);
  fs.rmSync(s.root, { recursive: true, force: true });
});

test("auto-pull updates the checkout, runs the update script, and then stays quiet", { skip }, () => {
  const s = sandbox();
  const sha = s.push("src/a.ts", "export {};\n");
  const first = s.run(green());
  assert.equal(first.status, 0, first.out);
  assert.match(first.out, /push-triggered deploy has not arrived; updating from/);
  assert.match(first.out, /== updated/);
  assert.match(first.out, /deployed by the fallback/);
  assert.equal(s.head(), sha);
  assert.equal(fs.readFileSync(path.join(s.gitdir, "deployed-sha"), "utf8").trim(), sha);
  assert.equal(s.run(green()).out, "", "nothing new: nothing printed");
  // While waiting, the same sentence is printed once however often cron fires.
  s.push("src/b.ts", "export {};\n");
  assert.match(s.run([job("Build & test (26)", null, 0, "in_progress")]).out, /tests still running/);
  assert.equal(s.run([job("Build & test (26)", null, 0, "in_progress")]).out, "");
  fs.rmSync(s.root, { recursive: true, force: true });
});

test("auto-pull goes by what came up healthy, not by where the checkout points", { skip }, () => {
  const s = sandbox();
  const before = s.head();
  const sha = s.push("src/a.ts", "export {};\n");
  // An update that moved the checkout and died before the rebuild finished: HEAD is new, the marker is old.
  git(s.server, "fetch", "-q", "origin", "main");
  git(s.server, "reset", "-q", "--hard", "origin/main");
  fs.writeFileSync(path.join(s.gitdir, "deployed-sha"), before + "\n");
  assert.equal(s.head(), sha);
  assert.match(s.run(green(), dry).out, /^would deploy/);
  fs.rmSync(s.root, { recursive: true, force: true });
});

test("auto-pull does not rebuild a commit whose update failed, until a newer one arrives", { skip }, () => {
  const s = sandbox();
  s.push("deploy/fail", "x\n");
  const failed = s.run(green());
  assert.equal(failed.status, 1);
  assert.match(failed.out, /!! build failed/);
  assert.match(failed.out, /FAILED \(output above\) and is not retried/);
  const again = s.run(green());
  assert.equal(again.status, 0);
  assert.doesNotMatch(again.out, /updating from/, "the same commit is not tried twice");
  // The fix arrives as a new commit: that one is tried.
  fs.rmSync(path.join(s.root, "dev", "deploy", "fail"));
  s.push("src/fix.ts", "export {};\n");
  const fixed = s.run(green());
  assert.equal(fixed.status, 0, fixed.out);
  assert.match(fixed.out, /deployed by the fallback/);
  assert.equal(fs.existsSync(path.join(s.gitdir, "auto-pull-tried")), false);
  fs.rmSync(s.root, { recursive: true, force: true });
});
