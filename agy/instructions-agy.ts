import { buildCoworkRuntimeRules, buildCoworkUnboundNotice, COWORK_HOST_ADAPTERS } from "../instructions.ts";
import type { Side } from "../types.ts";
import type { ChannelInfo } from "../channel.ts";

export const COWORK_AGY_SUPPLEMENT = COWORK_HOST_ADAPTERS.antigravity;

export const COWORK_AGY_RUNTIME_RULES = buildCoworkRuntimeRules("antigravity");

export function buildAgyUnboundStartupMessage(): string {
  return buildCoworkUnboundNotice("antigravity");
}

export function buildAgySessionStartupMessage(
  side: Side,
  channel: ChannelInfo,
  pendingNotice?: string,
  options?: { hasAgentsRules?: boolean },
): string {
  const header = `[Pi CoWork · Antigravity 侧已就绪] sideId=${side.id} | name=${side.name} | channel=${channel.id} | worktree=${side.worktree}`;
  const rules = buildCoworkRuntimeRules("antigravity", { hasAgentsRules: options?.hasAgentsRules });
  return [header, pendingNotice, rules].filter(Boolean).join("\n\n");
}

export function buildAgyAnchorMessage(
  side: Side,
  channel: ChannelInfo,
  counts: { activeTasks: number; actions: number; pendingEvents: number },
): string {
  return `[Pi CoWork · 规则锚点] sideId=${side.id} | name=${side.name} | channel=${channel.id} | 未关闭任务 ${counts.activeTasks}、前置动作 ${counts.actions}、未消费事件 ${counts.pendingEvents}。开工与结束前查 cowork_list(activeOnly=true)；等待对侧时直接结束回合由后台 Sidecar 唤醒，勿轮询。`;
}
