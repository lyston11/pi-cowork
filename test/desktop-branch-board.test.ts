import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";
import { readBranchBoard } from "../desktop-branch-board.ts";

function fixture(t: TestContext) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "cowork-branch-board-")));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const repo = join(temp, "repo");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=Board", "-c", "user.email=board@example.invalid",
    "-c", "commit.gpgSign=false", ...args], { encoding: "utf8", stdio: "pipe" }).trim();
  execFileSync("git", ["init", "-b", "main", repo], { stdio: "pipe" });
  git("commit", "--allow-empty", "-m", "base");
  return { repo, temp, git, base: git("rev-parse", "HEAD") };
}

test("local worktrees, preservation refs and cached origin branches have distinct rows", t => {
  const { repo, temp, git, base } = fixture(t);
  git("branch", "task/merged");
  const tree = join(temp, process.platform === "win32" ? "linked tree" : "linked\ntree");
  git("worktree", "add", "-b", "task/active", tree);
  git("-C", tree, "commit", "--allow-empty", "-m", "side");
  const side = git("-C", tree, "rev-parse", "HEAD");
  git("commit", "--allow-empty", "-m", "main");
  const tip = git("rev-parse", "HEAD");
  const archiveNames = ["refs/pi-cowork/deliveries/id", "refs/pi-cowork/materials/id", "refs/pi-cowork/retired/branches/id"];
  for (const ref of [...archiveNames, "refs/pi-cowork/other/id", "refs/remotes/origin/feature", "refs/remotes/other/feature"]) git("update-ref", ref, side);
  git("update-ref", "refs/remotes/origin/main", tip);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const refs = git("show-ref", "--head");

  const { branches, closeout, truncated } = readBranchBoard(tree);
  assert.deepEqual(branches, [{ name: "main", current: false }, { name: "task/active", current: true }, { name: "task/merged", current: false }]);
  assert.deepEqual(closeout.main, { state: "current", tip, remoteTip: tip });
  assert.deepEqual(closeout.totals, { active: 2, archive: 3, remote: 1 });
  assert.deepEqual(closeout.active.map(({ name, current, state, worktree }) => [name, current, state, worktree]),
    [["task/active", true, "unmerged", tree], ["task/merged", false, "merged", undefined]]);
  assert.equal(closeout.active[1].tip, base);
  for (const row of closeout.active) {
    assert.match(row.reason!, /归属侧.*cowork_cleanup/);
    assert.equal("eligible" in row, false);
  }
  assert.deepEqual(closeout.archive, archiveNames.map(name => ({ name, tip: side })));
  assert.deepEqual(closeout.remote.map(({ name, tip, state }) => [name, tip, state]), [["origin/feature", side, "unmerged"]]);
  assert.equal(truncated, false);
  assert.equal(git("show-ref", "--head"), refs);

  for (const [target, expected] of [[base, "ahead"], [side, "diverged"]]) {
    git("update-ref", "refs/remotes/origin/main", target);
    assert.equal(readBranchBoard(repo).closeout.main.state, expected);
  }
  git("commit", "--allow-empty", "-m", "remote advance");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("reset", "--soft", tip);
  assert.equal(readBranchBoard(repo).closeout.main.state, "behind");
});

test("a configured origin with no cached main leaves ancestry unknown", t => {
  const { repo, temp, git, base } = fixture(t);
  git("remote", "add", "origin", repo); // The remote can answer, but a snapshot uses only local tracking refs.
  git("branch", "task");
  git("update-ref", "refs/remotes/origin/task", base);
  const stateDir = join(temp, "state");
  const previous = process.env.PI_COWORK_STATE_DIR;
  process.env.PI_COWORK_STATE_DIR = stateDir;
  t.after(() => { if (previous === undefined) delete process.env.PI_COWORK_STATE_DIR; else process.env.PI_COWORK_STATE_DIR = previous; });
  const { closeout } = readBranchBoard(repo);
  assert.equal(closeout.main.state, "unknown");
  assert.equal(closeout.main.remoteTip, undefined);
  assert.match(closeout.main.reason!, /尚无 origin\/main/);
  assert.equal(closeout.active[0].state, "unknown");
  assert.equal(closeout.remote[0].state, "unknown");
  assert.deepEqual(closeout.totals, { active: 1, archive: 0, remote: 1 });
  assert.equal(existsSync(stateDir), false);
  assert.equal(existsSync(join(repo, ".git", "FETCH_HEAD")), false);
});

test("all four arrays have independent limits and totals include undisplayed refs", t => {
  const { repo, git, base } = fixture(t);
  const refs = Array.from({ length: 115 }, (_, i) => {
    const name = `a${String(i).padStart(3, "0")}`;
    return ["refs/heads/", "refs/pi-cowork/materials/", "refs/remotes/origin/"].map(prefix => `create ${prefix}${name} ${base}\n`).join("");
  }).join("");
  execFileSync("git", ["-C", repo, "update-ref", "--stdin"], { input: refs });
  git("update-ref", "refs/remotes/origin/main", base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const { branches, closeout, truncated } = readBranchBoard(repo);
  for (const rows of [branches, closeout.active, closeout.archive, closeout.remote]) assert.equal(rows.length, 100);
  assert.deepEqual(closeout.totals, { active: 115, archive: 115, remote: 115 });
  assert.equal(closeout.main.state, "current");
  assert.equal(truncated, true);
});

test("a shallow boundary leaves an apparently unrelated tip unknown", t => {
  const { repo, temp, git } = fixture(t);
  git("branch", "previous");
  git("commit", "--allow-empty", "-m", "advance");
  const clone = join(temp, "shallow");
  execFileSync("git", ["clone", "--depth=1", "--no-single-branch", pathToFileURL(repo).href, clone], { stdio: "pipe" });
  git("-C", clone, "branch", "task", "origin/previous");
  git("-C", clone, "update-ref", "refs/heads/main", "refs/remotes/origin/previous");
  const { closeout } = readBranchBoard(clone);
  assert.equal(closeout.main.state, "unknown");
  assert.match(closeout.main.reason!, /浅克隆/);
  assert.equal(closeout.active[0].state, "unknown");
  assert.equal(closeout.remote[0].state, "unknown");
});
