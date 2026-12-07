# Pi CoWork for PI-Desktop

Pi CoWork 通过 Desktop 可信扩展提供会话工具，并通过右侧工作面板提供项目看板。

## 构建与安装

需要 Node.js 24+、Git，以及支持 `contributes.agentExtensions` 的 PI-Desktop。
本次接口核对基于 **PI-Desktop 0.24.0-beta.7**，源码提交
`62532ce130a3b03329965ad72e01064b00031062`：

- [官方扩展契约](https://github.com/vastsa/PI-Desktop/blob/62532ce130a3b03329965ad72e01064b00031062/docs/spec/07-plugins/16-trusted-extensions.md)
- [官方插件开发指南](https://github.com/vastsa/PI-Desktop/blob/62532ce130a3b03329965ad72e01064b00031062/docs/plugin-development.md)

在 pi-cowork 源码根目录执行：

```bash
npm ci
npm run build:desktop
```

在 **PI-Desktop → 插件市场 → 更多操作 → 加载本地插件** 中选择本目录 `desktop/`，确认
`agent.extension`、`ui.view` 和 `fs.read` 权限。文件读取范围仅为项目根目录下的 `.pi-cowork-board.json`。

Windows 上的 Desktop 可以通过文件选择器访问 WSL 中的构建目录。在 WSL 仓库根目录运行
`wslpath -w "$PWD/desktop"` 即可取得供文件选择器使用的路径。

仅在用户明确授权的**本地 Git 项目**中启用：

```bash
git -C /path/to/project config --local pi-cowork.enabled true
```

仓库开关控制协作工具和项目数据。看板入口随 Desktop 插件启用。
加载/启用后在目标项目发送一条消息，使 Desktop 在下一个回合边界建立或重载扩展。
工具通过 `ToolSearch` 按需激活；例如让 Agent 查找 `cowork_identity`、`cowork_list`。

源码更新后重新执行 `npm run build:desktop`。如果 WSL 目录监听不可用，请在 Desktop 中手动重载插件。
在 Windows Desktop 0.23 中，已经打开的看板会缓存页面。如果重载后仍看到旧页签，到插件市场把 Pi CoWork 的启用范围临时设为「关闭」，然后恢复原来的启用范围，回到项目会话打开看板。
升级远程看板时，在宿主权限审核页确认新增的文件读取权限。

可用 `PluginCheck` 校验本目录，用 `PluginPack` 生成 `.piplug`。不要用 zip/tar
自行打包。当前远程工作区中内置开发工具可能错误解析路径；构建目录仍可复制到运行
Desktop 的机器，再从本地加载和校验。

## 打开右侧看板

进入项目会话，展开右侧工作面板，在 **＋** 菜单中选择 **CoWork 看板**。也可在全局搜索里运行 **打开 CoWork 看板**。
看板跟随 Desktop 当前项目和会话切换。任务看板可切换全项目或本侧视图，按待处理、已验收或编号查看已载入任务，卡片显示承接侧、验收清单进度与阻塞原因。
在当前会话执行 `/cowork name 视频转译侧` 可以设置侧名。`/cowork` 后面跟未识别的文字时，正文会作为用户消息送入当前 Agent。例如 `/cowork 绑定本会话为 视频转译侧` 会发送「绑定本会话为 视频转译侧」。新会话首次发消息可直接发送正文，待宿主加载扩展后再使用斜杠命令。
项目侧分为当前绑定和历史登记，可查看接单、续跑与归档状态。分支收口分为活动、归档和远端，默认基于本地 Git 引用与缓存的 `origin/main` 展示合并情况。
在「项目侧」可以将其他侧设为任务筛选视角，也可以随时恢复跟随当前会话。绑定当前会话后，可以重命名、暂停或恢复接单、归档及取消归档。支持勾选后批量归档，也支持从未搜索的历史登记视图归档所有未绑定的历史侧。对支持自动续跑的侧，可以恢复其续跑状态。归档保留原有任务和提交历史。
绑定当前会话后，在「分支」点击「对账并预览清理」，获取远端状态与清理资格。勾选可清理项，核对确认框里的分支名后提交。清理时会复查提交、任务与工作树，先保全原提交，再清理符合条件的本地分支及工作树。远端分支会保留，预览有效期为 5 分钟。「同步本地 main」单独执行，仅在满足安全快进条件时更新本地主线。
每类最多载入 100 条，快照达到条数或体积上限时会提示。回合结束、切换项目和手动刷新都会重读快照。

### SSH 项目

在远端构建一次插件，然后以使用 CoWork 数据库的同一用户为目标仓库启动快照发布器：

```bash
node /path/to/pi-cowork/desktop-remote-board.mjs --watch /absolute/repo
```

发布器要求仓库已启用 `pi-cowork.enabled`，通过 Git 排除规则保护生成的 `.pi-cowork-board.json`。快照保留任务正文、清单、项目侧和三个分支分组，省略会话 ID 和结构化工作树路径。Desktop 使用配对 SSH 主机的文件预览接口读取，页脚显示快照生成时间。超过两分钟的快照会提示过期。
要让 Desktop 与远端 Pi 互派任务，在远端安装提交客户端，并用下面的命令替换该仓库的发布器启动命令：

```bash
install -Dm755 /path/to/pi-cowork/desktop-ssh-call.cjs "$HOME/.local/bin/pi-cowork-ssh"
node /path/to/pi-cowork/desktop-remote-board.mjs --interact --watch /absolute/repo
```

在 SSH 聊天输入 `/cowork name 设计侧` 即可绑定并命名当前会话。也可以直接说「列出本侧任务」。远端 Pi 用 `cowork_sides` 查找该侧并派单。Desktop 在同一聊天里可以派单、回复、勾选清单、提交、退回和验收。刷新看板后选择「本侧任务」即可查看已载入的交接；完整列表可用 `cowork_list` 分页。`/cowork resume` 在 SSH 聊天里读取当前活动任务。
侧管理与分支收口需要新版 Desktop 插件和新版远端发布器。打开操作对话框生成一次性签名命令，在同一 SSH 项目终端执行。核对终端结果后，等待约十秒再刷新看板。分支对账预览只在发起对账的会话里显示，可在该页勾选目标并生成清理命令。只用 `--watch` 的项目继续提供只读快照。

Desktop 的 `cowork_*` 工具为宿主当前会话和项目签发一次性命令，由内置 Bash 在配对主机上执行。收到 `ok: true` 后操作才完成。签名密钥保存在 Desktop 的插件私有目录。每个会话有独立身份，同一会话重载后可恢复。远端服务持有收件侧，仓库禁用后拒绝任务操作。操作超时后先读任务状态再决定是否重试。

#### 同步升级 Desktop 与发布器

在远端源码目录执行 `npm run build:desktop`：

- 构建脚本会自动重新打包 `desktop/runtime/`；
- 如果已安装 `$HOME/.local/bin/pi-cowork-ssh`，会自动同步更新；
- 自动向所有运行中的 `pi-cowork-board-*.service` 发送 `SIGHUP` 做**保活热重载**并立即拉起新版进程（新进程自动接管原 Desktop SSH 会话绑定，**不再丢「本侧」也无需逐个手敲 `systemctl --user restart`**）。如仅构建不重载服务，可传 `node ./desktop/build.mjs --no-reload`。
- 此外，由 systemd 托管的发布器在检测到 `desktop-remote-board.mjs` / `desktop/runtime/board.cjs` / `desktop-ssh-service.ts` 等代码文件变化时，也会在下一轮刷新自动触发保活重载。

最后在 PI-Desktop 重载插件并刷新看板即可。若某个远端主机未使用 systemd 托管发布器，看板显示「发布器需要更新」时仍可查看项目总览，手动重启对应发布进程后刷新即可。

## 本地会话支持的能力

- 共用全部 `cowork_*` 任务工具及原有权限、验收、交付和集成逻辑。
- 身份来自真实 Desktop session ID，命名空间为 `desktop:`；同会话重载后归属不变。
- 使用 `ctx.cwd` 绑定项目，不使用侧车进程的全局工作目录。
- 每轮通过返回 `systemPrompt` 注入规则，保留已有提示词。
- 复用隔离 Git 集成执行器；退出时停止执行器、等待对账、释放会话绑定和 SQLite。
- 会话可留在主项目目录。对侧关单后，仍运行的本侧会话每分钟在空闲时检查一次：仅当本侧有已登记且关联任务均已结束的工作树，才启动后台对账。工作树干净、提交已合并或保全、无人占用等原有条件均满足时才会清理；仓库禁用、本侧暂停或归档时不清理。这不会发送消息、启动模型或消耗交接事件。
- `/cowork` 使用原生选择对话框显示本侧任务并分页；`read <id>` 查看详情。
- `/cowork status`、`name <名称>`、`auto [on|off]`、`init`、`audit`；其余操作使用
  对应 `cowork_*` 工具。`init` 会修改项目的 `AGENTS.md`，仍需用户授权。
- 在接收交接的会话执行 `/cowork resume`，将一批待处理事件加入该会话的消息队列。
  命令只传事件类型和编号。Agent 再用 `cowork_read` 或 `cowork_action` 读取授权内容。
  暂停、归档或没有待处理事件时，命令会在界面提示原因。

## 明确限制

1. **空闲自动唤醒暂不支持。** Desktop 尚未实现 `sendMessage`/transcript 读取，且
   事件回调结束后 SDK 操作信号失效。这里不使用失效上下文定时调度、不伪造投递回执。
   需要继续时可在本侧执行 `/cowork resume`。宿主确认入队后，插件才推进事件游标。
   确认失败时可重试。如果入队后进程在保存游标前退出，重试可能再次提示同一交接。
   `cowork_auto` 始终返回 `supported=false`、`enabled=false`；
   `participationEnabled` 表示共享数据库中的参与状态（关闭后对侧看到 paused），
   不是自动唤醒已可用。`/cowork auto on` 只恢复参与状态并提示此限制。
   需要完整自动续跑时继续使用 CLI/RPC 入口。
2. SSH 看板读取需要配对主机支持 `workspacePluginFiles`。只启动 `--watch` 时提供项目总览，启用 `--interact` 后支持本侧任务交接。
3. SSH 聊天支持任务操作。看板的 SSH 写操作通过一次性终端命令执行。Git 合并和推送继续使用拥有相应权限的远端 Pi。Antigravity 的「跳转会话」仍需在对应客户端手动操作。
4. CLI、Desktop、Antigravity 要互通，必须在同一机器、同一用户和同一状态目录下。
   Windows Desktop 与 WSL CLI 不会因为 origin 相同就自动共享数据库。
   默认仍为 `~/.pi/agent/state/pi-handoff`；不要让两端分别创建不同的历史库。
5. 安装版 `TrustedExtensionRunner` 的冒烟测试覆盖了插件注册和工具执行。测试使用隔离的
   Git 仓库、SQLite 数据库以及测试用界面和消息队列。

## 验证

```bash
npm test
npm run build:desktop
```

仓库还保留了可复用的真实 Runner 冒烟脚本（不在默认测试中启动外部宿主）：

```bash
node test/desktop-host.mjs /absolute/path/to/bundled/runner.mjs
```

也可直接传入对应 PI-Desktop 安装目录中的 `resources/agent-runtime/chunks/runner-*.js`。
模块需要导出 `TrustedExtensionRunner`，并保留它依赖的其他 chunks。脚本使用临时 Git
仓库和状态目录，检查命令发布、工具目录、会话隔离、跨侧交接、定向续跑入队、重复调用、
提示词链、原生对话框调用、关闭释放、SSH 任务签名和仓库开关。

源码校验器会提示 `agent.extension` 需要显式授权。它只扫描主入口，还可能提示 `fs.read` 未使用。SSH 看板的 `fs.readPreview` 调用位于 `remote-board.cjs`。
内置 `PluginCheck`/`PluginPack` 在远程路径映射问题修复前不能用于此远程目录；
本次使用公开源码中同源的 `check` 校验器通过校验，未生成 `.piplug`。
