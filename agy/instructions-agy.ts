import { COWORK_RUNTIME_RULES } from "../instructions.ts";
import type { Side } from "../types.ts";
import type { ChannelInfo } from "../channel.ts";

export const COWORK_AGY_SUPPLEMENT = `
## Antigravity 宿主适配补充约定

- **工具调用与身份绑定：** 当前会话已通过 \`pi-cowork\` MCP Server 接入与其他 Pi 相同的 SQLite 项目频道。本会话的侧身份由宿主 \`PreToolUse\` 钩子通过隐藏字段 \`__agySession\` 强制注入，调用 \`cowork_*\` 工具时省略 \`__agySession\`，不得伪造他侧身份。需要初始化或更新仓库 \`AGENTS.md\` 协作标记块时调用 \`cowork_init_rules\`；需要向用户打开可视化任务/侧/分支看板时调用 \`cowork_board\`（自动在右侧辅助面板渲染）。
- **用户配合通知：** 当 \`cowork_block\` 返回 \`agyUserAttention\`（仅限真实本人操作或缺失输入，严禁用于索取实施/合并审批）时，必须在面向用户的回复顶部醒目列出任务编号、具体操作步骤与回报条件。
- **跨回合空闲等待唤醒（Reactive Wakeup）：** 当本轮所有授权内可执行任务、待核查交付与前置动作均已处理完毕，而仍有需要等待其他侧交付、前置动作结果、\`cowork_wait_result\` 后台文件或 \`cowork_integrate\` 异步集成完成（且 \`cowork_auto\` 未暂停）时：在结束本轮回复前，用 \`run_command\` 异步启动单次事件监听任务（命令：\`wsl.exe -d Ubuntu --exec /home/edy/projects/pi-cowork/agy/run-node.sh /home/edy/projects/pi-cowork/agy/wait-resume.ts --cwd "<当前WSL工作区路径>" --session "<当前ConversationId>"\`，设置 \`WaitMsBeforeAsync: 500\`、\`NotificationTimeoutSeconds: 3600\`、\`IsDaemon: false\`），然后直接结束回合停止调用工具（严禁循环轮询）。对侧事件到达时该后台任务会自动输出定向续跑计划并退出，由宿主 Reactive Wakeup 自动唤醒本会话继续处理。`;

export const COWORK_AGY_RUNTIME_RULES = `${COWORK_RUNTIME_RULES}\n${COWORK_AGY_SUPPLEMENT}`;

export function buildAgySessionStartupMessage(side: Side, channel: ChannelInfo, pendingNotice?: string): string {
  const header = `[Pi CoWork · Antigravity 侧已就绪] sideId=${side.id} | name=${side.name} | channel=${channel.id} | worktree=${side.worktree}`;
  return [header, pendingNotice, COWORK_AGY_RUNTIME_RULES].filter(Boolean).join("\n\n");
}
