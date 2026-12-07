import type { HandoffStore } from './store.ts';
import type { Side } from './types.ts';
import { WorkspaceLedger } from './workspaces.ts';

export async function readBoardBranchPlan(ledger: WorkspaceLedger, cwd: string, actor: string) {
  const report = await ledger.reconcile(cwd, actor);
  return { ...await ledger.cleanupPlan(cwd, actor, report), localMainStatus: report.localMainStatus };
}

type Target = { branch: string; expectedTip: string };
type BranchAction = { action: 'preview' | 'sync_main' } | { action: 'cleanup_branches'; targets: Target[] };
export const branchPreviewLifetime = 5 * 60_000;
const limit = 100;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const exact = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const isTarget = (value: unknown): value is Target => object(value) && exact(value, ['branch', 'expectedTip']) &&
  typeof value.branch === 'string' && /^refs\/heads\/[^\x00-\x20\x7f]+$/.test(value.branch) &&
  value.branch !== 'refs/heads/main' && value.branch.length <= 1024 &&
  typeof value.expectedTip === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.expectedTip);

export function parseDesktopBranchAction(value: unknown): BranchAction {
  if (object(value)) {
    const { action, targets } = value;
    if ((action === 'preview' || action === 'sync_main') && exact(value, ['action'])) return { action };
    if (action === 'cleanup_branches' && exact(value, ['action', 'targets']) && Array.isArray(targets) &&
        targets.length > 0 && targets.length <= 50 && targets.every(isTarget) &&
        new Set(targets.map(target => target.branch)).size === targets.length) return { action, targets };
  }
  throw new Error('无效的分支操作，请重新对账并核对分支提交');
}

function projectPlan(plan: Awaited<ReturnType<typeof readBoardBranchPlan>>, local: boolean) {
  const { localMainStatus: main, summary } = plan;
  const remote = plan.remoteBranches.filter(row => row.branch !== 'refs/heads/main');
  return {
    observedAt: Date.now(),
    main: { state: main.state, tip: main.head, remoteTip: main.remote, reason: main.reason },
    active: plan.branches.slice(0, limit).map(row => ({ name: row.branch.slice('refs/heads/'.length),
      tip: row.tip, state: row.state, ...(local && { worktree: row.worktree }),
      reason: row.reasons.join('；').slice(0, 512),
      ...(row.eligible && row.branch.length <= 1024 && { target: { branch: row.branch, expectedTip: row.tip } }) })),
    archive: plan.archives.slice(0, limit).map(row => ({ name: row.ref, tip: row.tip, state: row.disposition ?? row.kind })),
    remote: remote.slice(0, limit).map(row => ({ name: row.branch.slice('refs/heads/'.length), tip: row.tip,
      state: row.unintegrated ? row.unintegrated.length ? 'unmerged' : 'merged' : 'unknown' })),
    totals: { active: summary.active, archive: summary.archived, remote: summary.remote },
    errorCount: plan.errors.length,
  };
}

export type BoardBranchPreview = ReturnType<typeof projectPlan>;

export async function runDesktopBranchAction(store: HandoffStore, cwd: string, actor: Side, operation: BranchAction,
  validate: () => void, stillSelected?: () => Promise<boolean>) {
  const checkActor = () => {
    validate();
    const current = store.sessionSide(actor.sessionId);
    if (current?.id !== actor.id || current.removedAt || current.worktree !== actor.worktree || current.pid !== actor.pid) {
      throw new Error('当前侧已变化，请刷新看板后重试');
    }
  };
  const checkContext = async () => {
    if (stillSelected && !(await stillSelected())) throw new Error('当前项目或会话已切换，请刷新看板后重试');
    checkActor();
  };
  await checkContext();
  const ledger = new WorkspaceLedger(store, checkActor, checkContext);
  try {
    if (operation.action === 'preview') {
      const plan = await readBoardBranchPlan(ledger, cwd, actor.id);
      await checkContext();
      return { ok: true, preview: projectPlan(plan, !!stillSelected) };
    }
    if (operation.action === 'sync_main') return { ok: true, localMain: await ledger.syncMain(cwd) };
    if (operation.action === 'cleanup_branches') {
      const cleanup = await ledger.cleanup(cwd, actor.id, operation.targets, 'Confirmed local branch cleanup in PI-Desktop CoWork board');
      return { ok: true, cleanup };
    }
  } finally { ledger.close(); }
}
