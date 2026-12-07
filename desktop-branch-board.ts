import { execFileSync } from "node:child_process";

export interface BranchRow {
  name: string;
  tip: string;
  current?: boolean;
  worktree?: string;
  state?: string;
  reason?: string;
}

type Main = { state: string; tip?: string; remoteTip?: string; reason?: string };
const limit = 100;
const heads = "refs/heads/";
const origin = "refs/remotes/origin/";
// The same preservation namespaces as WorkspaceLedger.cleanupPlan.
const archives = ["refs/pi-cowork/deliveries/", "refs/pi-cowork/materials/", "refs/pi-cowork/retired/"];
const review = "清理前由归属侧运行 cowork_cleanup 预览，核对关联任务、交付记录和工作树。";
const noCache = "本地尚无 origin/main 跟踪引用。";

export function readBranchBoard(cwd: string) {
  const deadline = Date.now() + 2000;
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0" };
  function git(args: string[], input?: string) {
    const timeout = deadline - Date.now();
    if (timeout <= 0) throw new Error("Branch snapshot timed out");
    return execFileSync("git", args, { cwd, env, encoding: "utf8", timeout, maxBuffer: 2 * 1024 * 1024,
      windowsHide: true, input, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
  }

  function page(patterns: string[], local = false) {
    // Allow for main, origin/HEAD and an overflow sentinel. Worktree paths may contain newlines.
    const count = limit + 3;
    const fields = "%(refname)%00%(objectname)" + (local ? "%00%(HEAD)%00%(worktreepath)" : "");
    const output = git(["for-each-ref", `--count=${count}`, "--sort=refname", `--format=${fields}%00`, ...patterns]);
    const rows = output.split(/\0\r?\n/).filter(Boolean).map(record => {
      const [ref, tip, head, worktree] = record.split("\0");
      return { ref, tip, current: head === "*", worktree };
    });
    // An overflow tally costs one byte per ref and never requests worktree paths or commit history.
    const total = rows.length < count ? rows.length : git(["for-each-ref", "--format=", ...patterns]).replace(/\r/g, "").length;
    return { rows, total };
  }

  const local = page([heads], true);
  const preserved = page(archives);
  const cached = page([origin]);
  // Bracket patterns match the exact ref even when only a similarly named subtree exists.
  const special = page([heads + "mai[n]", origin + "mai[n]", origin + "HEA[D]"]).rows;
  const tip = special.find(r => r.ref === heads + "main")?.tip;
  const remoteTip = special.find(r => r.ref === origin + "main")?.tip;
  const branches = local.rows.slice(0, limit).map(r => ({ name: r.ref.slice(heads.length), current: r.current }));
  const activeRefs = local.rows.filter(r => r.ref !== heads + "main").slice(0, limit);
  const remoteRefs = cached.rows.filter(r => r.ref !== origin + "HEAD" && r.ref !== origin + "main").slice(0, limit);
  const totals = { active: Math.max(0, local.total - Number(!!tip)), archive: preserved.total,
    remote: Math.max(0, cached.total - special.filter(r => r.ref.startsWith(origin)).length) };

  // Probe only the displayed tips. Match results by object ID so a concurrent ref move cannot
  // turn missing ancestry evidence into an unmerged verdict. Both queries walk history in bulk.
  const states = new Map<string, string>();
  const compare = [...activeRefs, ...remoteRefs].filter(r => r.tip !== remoteTip).map(r => r.ref);
  let main: Main = { state: "unknown", tip, remoteTip,
    reason: !remoteTip ? noCache : !tip ? "缺少本地 main 分支。" : "现有提交历史不足以确认合并关系。" };
  if (remoteTip) states.set(remoteTip, "merged");
  if (remoteTip && tip === remoteTip) main = { state: "current", tip, remoteTip };
  if (remoteTip && (compare.length || (tip && tip !== remoteTip))) {
    const shallow = git(["rev-parse", "--is-shallow-repository"]).trim() === "true";
    if (tip && tip !== remoteTip) {
      try {
        const [ahead, behind] = git(["rev-list", "--left-right", "--count", `${tip}...${remoteTip}`]).trim().split(/\s+/).map(Number);
        if (!ahead) main = { state: "behind", tip, remoteTip };
        else if (!behind) main = { state: "ahead", tip, remoteTip };
        else if (!shallow) main = { state: "diverged", tip, remoteTip };
        else main.reason = "浅克隆的提交历史不足以确认合并关系。";
      } catch { /* Keep the refs even when history is unavailable. */ }
    }
    if (compare.length) {
      for (const [filter, state] of [["--merged", "merged"], ["--no-merged", "unmerged"]]) {
        if (shallow && state === "unmerged") continue;
        try {
          const output = git(["for-each-ref", `${filter}=${remoteTip}`, "--format=%(objectname)", "--stdin"], compare.join("\n") + "\n");
          for (const oid of output.trim().split(/\s+/)) if (oid) states.set(oid, state);
        } catch { /* Keep the rows with unverified ancestry unknown. */ }
      }
    }
  }

  function ancestry(oid: string) {
    const state = states.get(oid) ?? "unknown";
    const reason = !remoteTip ? noCache : state === "unknown" ? "无法根据本地缓存的 origin/main 确认合并关系。" : undefined;
    return { state, reason };
  }
  const active: BranchRow[] = activeRefs.map(r => {
    const { state, reason } = ancestry(r.tip);
    return { name: r.ref.slice(heads.length), tip: r.tip, current: r.current, ...(r.worktree && { worktree: r.worktree }),
      state, reason: reason ? `${reason} ${review}` : review };
  });
  const archive: BranchRow[] = preserved.rows.slice(0, limit).map(r => ({ name: r.ref, tip: r.tip }));
  const remote: BranchRow[] = remoteRefs.map(r => ({ name: r.ref.slice("refs/remotes/".length), tip: r.tip, ...ancestry(r.tip) }));
  return { branches, closeout: { main, active, archive, remote, totals },
    truncated: local.total > limit || totals.archive > limit || totals.remote > limit };
}
