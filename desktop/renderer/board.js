'use strict';

(() => {
  const byId = id => document.getElementById(id);
  const tabs = [...document.querySelectorAll('[data-tab]')];
  const branchTabs = [...document.querySelectorAll('[data-branch-tab]')];
  const scopes = [...document.querySelectorAll('[data-scope]')];
  const panel = byId('panel');
  const content = byId('content');
  const viewport = byId('viewport');
  const search = byId('search');
  const refreshButton = byId('refresh');
  const bridge = window.pluginBridge;
  const hasBridge = typeof bridge?.invoke === 'function';
  const unsubscriptions = [];

  const priorities = { urgent: ['P0 紧急', 'red'], high: ['P1 高', 'warm'], normal: ['P2 普通', 'blue'], low: ['P3 低', ''] };
  const taskStates = { open: ['进行中', 'blue'], completed: ['待验收', 'warm'], closed: ['已关闭', 'green'], cancelled: ['已取消', ''] };
  const kinds = { local: ['本侧任务', ''], handoff: ['跨侧交接', ''] };
  const sideStates = { available: ['可接单', 'green'], paused: ['已暂停', 'warm'], offline: ['离线', ''], archived: ['已归档', ''] };
  const tabNames = { tasks: '任务', sides: '项目侧', branches: '分支', memory: '本机模型' };
  const clients = { pi: ['Pi', ''], desktop: ['PI-Desktop', ''], antigravity: ['Antigravity', ''] };
  const integrationStates = { queued: ['排队中', 'warm'], running: ['进行中', 'blue'], blocked: ['受阻', 'red'], pushed: ['已推送', 'green'] };
  const branchNames = { active: '活动', archive: '归档', remote: '远端' };
  const refStates = { current: ['一致', 'green'], 'fast-forward-available': ['可快进', 'blue'], ahead: ['本地领先', 'warm'], behind: ['本地落后', 'warm'], diverged: ['已分叉', 'red'], missing: ['缺少引用', 'warm'], unknown: ['未知', ''], merged: ['已合入', 'green'], unmerged: ['未合入', 'warm'] };
  Object.assign(refStates, { blocked: ['受阻', 'red'], unaccounted: ['有未保全提交', 'warm'], 'patches-present': ['补丁已合入', 'green'],
    'materials-preserved': ['材料已保全', 'green'], 'superseded-delivery': ['交付已替代', 'green'],
    material: ['材料', ''], retired: ['已归档', ''], delivery: ['交付', ''] });
  const refReasons = new Map([
    ['No cached origin/main tracking ref.', '没有缓存的 origin/main 引用。'],
    ['Local main is missing.', '本地没有 main 分支。'],
    ['Could not verify ancestry from the local commit history.', '本地提交历史不足以确定合入状态。'],
    ['Shallow history limits the ancestry comparison.', '浅克隆的提交历史不足以确定合入状态。'],
    ['Cached origin/main ancestry could not be verified.', '无法根据缓存的 origin/main 确定合入状态。'],
    ["Cleanup eligibility requires the owning actor's cowork_cleanup preview to check tasks, deliveries and worktree safety.", '清理条件还取决于相关任务、交付记录和工作树状态。'],
  ]);
  const unavailable = {
    loading: ['…', '正在读取看板', '正在获取当前工作区的快照。'],
    remote: ['↗', '远程主机需要更新', '请更新 PI-Desktop 和配对的 pi-host，以启用远程项目文件读取。'],
    'remote-missing': ['…', 'SSH 看板尚未连接', '无需另开远端程序。可在当前聊天绑定并连接，服务会按需启动。若工作区是多个项目的父目录，请先在 Desktop 选择具体 Git 项目。'],
    'remote-stale': ['↻', 'SSH 看板连接已中断', '可在当前聊天重新连接，服务会按需恢复；无需远程打开或激活项目。'],
    disabled: ['–', '当前项目尚未加入 CoWork', '请在当前 Desktop 聊天明确要求绑定协作侧；无需另开远端程序。'],
    'no-workspace': ['⌂', '尚无可用工作区', '请打开项目并切换到对应会话。'],
    waiting: ['…', '尚未绑定协作侧', '新会话默认不自动注册侧。点击下方按钮或在聊天中要求绑定/注册侧，即可加入本项目 CoWork 协作。'],
    disconnected: ['⌁', '未连接到 PI-Desktop', '请从 PI-Desktop 的插件面板打开协作看板。'],
    error: ['!', '读取看板失败', '请检查当前工作区与插件状态，再点击「刷新」重试。'],
  };

  let data = null;
  let status = 'loading';
  let canBindWaiting = false;
  let busy = false;
  let lastRead = '';
  let generation = 0;
  let loadedUiVersion = '';
  let activeTab = 'tasks';
  let scope = 'project';
  let sort = 'pending';
  let sideScope = 'current';
  let historyFilter = 'all';
  let branchTab = 'active';
  let selectedId = null;
  let listScroll = 0;
  const queries = { tasks: '', sides: '', branches: '', memory: '' };
  let memoryData = null;
  let memoryDraft = null;
  let memoryBusy = false;
  let memorySaving = false;
  let memoryError = '';
  let memoryNotice = '';
  let memoryCommand = '';
  let lastContext = '';
  let pinnedSideId = '';
  let sideMessage = '';
  let sideDraft = null;
  const selectedSides = new Map();
  const sideDialog = byId('side-dialog');
  let branchPreview = null;
  let branchMessage = '';
  const selectedBranches = new Map();
  const previewLifetime = 5 * 60_000;
  function freshPreview() {
    const candidates = [branchPreview, data?.interactive ? data.branchPreview : null].filter(Boolean);
    const preview = candidates.sort((a, b) => (b.observedAt || 0) - (a.observedAt || 0))[0] || null;
    return data?.manageBranches && data.selfId && preview && Date.now() - preview.observedAt < previewLifetime ? preview : null;
  }
  const visibleCloseout = () => freshPreview() || data?.closeout;
  const needsCommandFallback = () => Boolean(data?.interactive && !data?.directSsh);

  function canManageSides() {
    return !!(data?.context && data.selfId && data.manageSides);
  }

  function editSide(operation, title, note, name, branch = false) {
    sideDraft = { operation, context: data.context, selfId: data.selfId, branch };
    byId('side-dialog-title').textContent = title;
    byId('side-dialog-note').textContent = note;
    const input = byId('side-name');
    input.value = name ?? '';
    input.required = name !== undefined;
    input.disabled = name === undefined;
    byId('side-name-label').hidden = input.disabled;
    byId('side-error').hidden = true;
    byId('side-command').hidden = true;
    byId('side-command').value = '';
    byId('side-submit').hidden = false;
    byId('side-submit').disabled = false;
    byId('side-submit').textContent = needsCommandFallback() ? '生成命令' : name !== undefined ? '保存' : '确认';
    byId('side-cancel').textContent = '取消';
    byId('side-cancel').disabled = false;
    sideDialog.showModal();
    if (!input.disabled) { input.focus(); input.select(); }
  }

  byId('side-cancel').addEventListener('click', () => sideDialog.close());
  sideDialog.addEventListener('cancel', event => {
    if (byId('side-cancel').disabled) event.preventDefault();
  });
  sideDialog.addEventListener('close', () => {
    if (sideDialog.open) return;
    sideDraft = null;
    byId('side-command').value = '';
  });

  byId('side-form').addEventListener('submit', async event => {
    event.preventDefault();
    const draft = sideDraft;
    if (!draft || draft.context !== data?.context || draft.selfId !== data.selfId || byId('side-submit').disabled) return;
    const operation = { ...draft.operation };
    if (operation.action === 'rename_side') operation.name = byId('side-name').value.trim();
    const submit = byId('side-submit');
    const error = byId('side-error');
    error.hidden = true;
    submit.disabled = true;
    byId('side-cancel').disabled = true;
    submit.textContent = '处理中…';
    const current = () => sideDialog.open && sideDraft === draft && data?.context === draft.context && data.selfId === draft.selfId;
    try {
      if (operation.action === 'rename_side' && !operation.name) throw new Error('请输入侧名');
      if (operation.action === 'cleanup_branches' && !freshPreview()) throw new Error('清理预览已过期，请重新对账');
      const channel = draft.branch ? 'cowork.board.branchAction' : 'cowork.board.sideAction';
      const result = await bridge.invoke(channel, { context: draft.context, operation });
      if (!current()) return;
      if (result?.command) {
        const command = byId('side-command');
        command.value = result.command;
        command.hidden = false;
        byId('side-dialog-note').textContent = '请复制命令，在同一 SSH 项目终端运行。命令 90 秒内有效。看到 ok: true 后，等待约十秒再刷新看板。';
        if (draft.branch) byId('side-dialog-note').textContent = '在同一 SSH 项目终端运行此命令。命令 90 秒内有效。核对终端结果，等待约十秒后刷新看板。';
        submit.hidden = true;
        byId('side-cancel').textContent = '关闭';
        byId('side-cancel').disabled = false;
        command.focus();
        command.select();
      } else {
        if (result?.ok !== true) throw new Error('当前项目或会话已切换，请刷新后重试');
        sideDialog.close();
        if (draft.branch) {
          selectedBranches.clear();
          branchPreview = result.preview || null;
          if (result.localMain) {
            branchMessage = result.localMain.state === 'synced' ? '本地 main 已同步' : result.localMain.state === 'current' ? '本地 main 已与远端一致' : `未同步：${txt(result.localMain.reason)}`;
          } else if (result.cleanup) {
            const retained = result.cleanup.results.filter(row => row.state === 'retained');
            branchMessage = [`已归档 ${result.cleanup.retired} 条，保留 ${result.cleanup.retained} 条。`,
              ...retained.map(row => `${row.branch.slice('refs/heads/'.length)}：${row.reason}`)].join('\n');
          } else branchMessage = '';
          if (result.preview) render();
          else await refresh();
        } else {
          selectedSides.clear();
          sideMessage = Number.isInteger(result.archivedCount) ? `已归档 ${result.archivedCount} 侧` : '项目侧已更新';
          if (activeTab === 'memory') {
      await loadMemoryConfig();
      return;
    }
    await refresh();
        }
      }
    } catch (err) {
      if (current()) {
        error.textContent = err?.message || '操作失败，请重试';
        error.hidden = false;
        submit.disabled = false;
        byId('side-cancel').disabled = false;
        submit.textContent = needsCommandFallback() ? '生成命令' : operation.action === 'rename_side' ? '保存' : '确认';
      }
    }
  });

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function button(className, text, action) {
    const node = el('button', className, text);
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
  }

  function txt(value) {
    return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  }

  function records(value) {
    return Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : [];
  }

  function label(map, key, fallback = '未提供') {
    return Object.hasOwn(map, key) ? map[key] : [txt(key) || fallback, ''];
  }

  function actor(person) { return txt(person?.name) || txt(person?.id) || '未提供'; }
  function badge([text, tone]) { return el('span', `pill ${tone}`, text); }

  function taskBadges(task) {
    const row = el('span', 'tag-row');
    row.append(badge(label(priorities, task.priority, '优先级未提供')), badge(label(taskStates, task.state, '状态未提供')));
    if (task.kind) row.append(badge(label(kinds, task.kind)));
    if (task.block) {
      row.append(badge(['阻塞中', 'red']));
      if (task.block.needsReview) row.append(badge(['待复核', 'warm']));
      if (task.block.userRequest && !task.block.userRequestNeedsReview) row.append(badge(['需用户配合', 'warm']));
    }
    if (task.integration?.state) {
      const [state, tone] = label(integrationStates, task.integration.state);
      row.append(badge([`集成 · ${state}`, tone]));
    }
    return row;
  }

  function empty(mark, title, message, action) {
    const box = el('section', 'empty');
    const icon = el('span', 'empty-mark', mark);
    icon.setAttribute('aria-hidden', 'true');
    box.append(icon, el('h2', '', title), el('p', '', message));
    if (action) box.append(action);
    return box;
  }

  function openTask(task) {
    listScroll = viewport.scrollTop;
    selectedId = txt(task.id);
    render(true);
    viewport.scrollTop = 0;
    byId('back').focus({ preventScroll: true });
  }

  function backToList() {
    const returnId = selectedId;
    selectedId = null;
    render();
    viewport.scrollTop = listScroll;
    const target = [...content.querySelectorAll('[data-task]')].find(node => node.dataset.task === returnId);
    (target || panel).focus({ preventScroll: true });
  }

  function taskCard(task) {
    const card = button('card', '', () => openTask(task));
    card.dataset.task = txt(task.id);
    const top = el('span', 'row topline');
    const items = records(task.items);
    top.append(taskBadges(task), el('span', 'item-ratio', `清单 ${items.filter(item => item.checked).length}/${items.length}`));
    const title = el('span', 'record-title');
    title.append(el('span', 'identifier', `#${txt(task.id)} `), txt(task.subject) || '无标题任务');
    const meta = el('span', 'card-meta');
    const people = el('span', 'record-actor', actor(task.creator));
    people.append(el('span', 'arrow', ' → '), actor(task.assignee));
    people.title = '创建侧 → 承接侧';
    if (task.assignee?.availability) people.append(`（${label(sideStates, task.assignee.availability)[0]}）`);
    meta.append(people);
    if (task.commit) {
      const commit = el('span', 'identifier', `提交 ${txt(task.commit).slice(0, 8)}`);
      commit.title = txt(task.commit);
      meta.append(commit);
    }
    card.append(top, title, meta);
    if (task.block) {
      const text = [task.block.waitingFor && `等待 ${txt(task.block.waitingFor)}`, txt(task.block.reason)].filter(Boolean).join(' · ');
      const chars = Array.from(text);
      if (text) card.append(el('span', 'block-note', chars.length > 120 ? `${chars.slice(0, 120).join('')}…` : text));
    }
    return card;
  }

  function taskDetail(task) {
    const article = el('article', 'detail');
    const back = button('outline-button', '← 返回任务列表', backToList);
    back.id = 'back';
    const summary = el('section', 'detail-section');
    const top = el('div', 'row topline');
    const tags = taskBadges(task);
    top.append(el('span', 'identifier', `#${txt(task.id)}`), tags);
    const people = el('dl');
    for (const [title, person] of [['创建侧', task.creator], ['承接侧', task.assignee]]) {
      const value = el('dd', '', actor(person));
      value.title = txt(person?.id);
      people.append(el('dt', '', title), value);
    }
    if (task.assignee?.availability) people.append(el('dt', '', '承接侧状态'), el('dd', '', label(sideStates, task.assignee.availability)[0]));
    if (task.commit) people.append(el('dt', '', '交付提交'), el('dd', 'mono', txt(task.commit)));
    summary.append(top, el('h2', '', txt(task.subject) || '无标题任务'), people);
    article.append(back, summary);
    if (task.block) {
      const block = el('section', 'detail-section block');
      block.append(el('h3', '', '阻塞原因'), el('p', '', txt(task.block.reason) || '未提供阻塞原因。'));
      if (task.block.waitingFor) block.append(el('p', '', `等待方：${txt(task.block.waitingFor)}`));
      if (task.block.userRequest) {
        const title = task.block.userRequestNeedsReview ? '待复核的配合请求' : '用户配合事项';
        block.append(el('p', '', `${title}：${txt(task.block.userRequest)}`));
      }
      article.append(block);
    }
    const body = el('section', 'detail-section');
    body.append(el('h3', '', '任务说明'), el('p', 'detail-body', txt(task.body) || '暂无说明。'));
    const checklist = el('section', 'detail-section');
    const head = el('div', 'section-head');
    const items = records(task.items);
    head.append(el('h3', '', '验收清单'), el('span', 'item-ratio', `${items.filter(item => item.checked).length} / ${items.length}`));
    checklist.append(head);
    if (items.length) {
      const list = el('ul', 'checklist');
      for (const item of items) {
        const li = el('li', item.checked ? 'checked' : '');
        const check = el('span', 'check', item.checked ? '✓' : '');
        check.setAttribute('aria-hidden', 'true');
        const text = el('span', '', txt(item.text));
        text.prepend(el('span', 'sr-only', item.checked ? '已完成 ' : '未完成 '));
        li.append(check, text);
        list.append(li);
      }
      checklist.append(list);
    } else checklist.append(el('p', 'muted', '暂无清单项。'));
    article.append(body, checklist);
    return article;
  }

  function countOr(total, loaded) {
    return Number.isSafeInteger(total) && total >= loaded ? total : loaded;
  }

  function bindingState(side) {
    if (side.archived) return ['已归档', ''];
    if (side.current === false) return ['历史未归档', ''];
    if (side.routingPaused) return ['已暂停接单', 'warm'];
    if (side.alive === false) return ['离线', ''];
    if (side.alive === true && side.autoResumeEnabled === false) return ['续跑已停', 'warm'];
    return label(sideStates, side.status);
  }

  function bindDirectButton(container, labelText = '绑定当前会话') {
    const btn = button('outline-button', labelText, async () => {
      btn.disabled = true;
      btn.textContent = '绑定中…';
      const request = generation;
      try {
        const result = await bridge.invoke('cowork.board.bind');
        if (request !== generation || !btn.isConnected) return;
        if (result?.command) {
          const field = el('textarea');
          field.setAttribute('aria-label', '一次性绑定命令');
          field.readOnly = true;
          field.value = result.command;
          btn.replaceWith(field);
          if (container) container.append(el('p', 'muted', '直连通道暂不可用，请复制并在同一 SSH 项目终端运行。等待约十秒后刷新看板。'));
          field.focus();
          field.select();
          return;
        }
        if (result?.ok !== true) throw new Error('会话已切换');
        if (result.queued) {
          btn.textContent = '已发送到当前聊天，请查看执行结果后刷新';
          return;
        }
        sideMessage = '已绑定当前会话为 CoWork 侧';
        if (activeTab === 'memory') {
      await loadMemoryConfig();
      return;
    }
    await refresh();
      } catch {
        if (btn.isConnected) {
          btn.textContent = '重试绑定当前会话';
          btn.disabled = false;
        }
      }
    });
    return btn;
  }

  function bindSshButton(container, labelText = '生成绑定命令') {
    const bind = button('outline-button', labelText, async () => {
      bind.disabled = true;
      const request = generation;
      try {
        const result = await bridge.invoke('cowork.board.bind');
        if (request !== generation || !container.isConnected) return;
        if (!result?.command) throw new Error('会话已切换');
        const field = el('textarea');
        field.setAttribute('aria-label', '一次性绑定命令');
        field.readOnly = true;
        field.value = result.command;
        bind.replaceWith(field);
        container.append(el('p', 'muted', '请复制并在同一 SSH 项目终端运行。等待约十秒后刷新看板。'));
        field.focus();
        field.select();
      } catch {
        if (container.isConnected) {
          bind.textContent = '重新生成绑定命令';
          bind.disabled = false;
        }
      }
    });
    return bind;
  }

  function sideSummary() {
    const box = el('section', 'summary-box');
    const current = data.sides;
    const total = data.sideCounts?.currentTotal;
    const head = el('div', 'row topline');
    const coverage = Number.isSafeInteger(total) ? `${current.length} / ${countOr(total, current.length)}` : String(current.length);
    head.append(el('h2', '', '当前绑定'), el('span', 'count-label', `已载入 ${coverage} 侧`));
    box.append(head);
    if (current.length) {
      const counts = new Map();
      for (const side of current) {
        const [state] = bindingState(side);
        counts.set(state, (counts.get(state) || 0) + 1);
      }
      const stats = [...counts].map(([state, count]) => `${state} ${count}`);
      if (current.every(side => typeof side.alive === 'boolean')) stats.unshift(`运行中 ${current.filter(side => side.alive).length}`);
      box.append(el('p', 'muted', `已载入侧：${stats.join(' · ')}`));
    }
    if (!data.selfId && data.remoteMode !== 'legacy' && data.remoteMode !== 'read-only' && (data.interactive || data.canBind)) {
      const commandOnly = needsCommandFallback();
      box.append(el('p', 'muted', commandOnly
        ? '当前会话为普通会话（未绑定协作侧）。在聊天输入 /cowork bind [名称] 或生成绑定命令后才参与 CoWork。'
        : '当前会话为普通会话（未绑定协作侧）。点击绑定或在聊天输入 /cowork bind [名称] 后才参与 CoWork。'));
      const actions = el('div', 'side-actions');
      actions.append(commandOnly ? bindSshButton(box, '生成绑定命令') : bindDirectButton(box, '绑定当前会话'));
      box.append(actions);
    }
    return box;
  }

  function sideTarget(side) {
    if (!canManageSides() || !/^[a-f0-9]{64}$/.test(txt(side.version))) return null;
    return { id: txt(side.id), version: side.version };
  }

  function sideBatchActions(rows) {
    const controls = el('div', 'side-actions side-batch');
    const targets = rows.filter(side => !side.archived && side.id !== data.selfId).map(sideTarget).filter(Boolean);
    const selected = targets.filter(target => selectedSides.get(target.id) === target.version);
    if (targets.length) {
      const all = targets.length === selected.length;
      controls.append(button('outline-button', all ? '取消全选' : '全选本页', () => {
        for (const target of targets) {
          if (all) selectedSides.delete(target.id);
          else selectedSides.set(target.id, target.version);
        }
        render();
      }));
    }
    if (selected.length) controls.append(button('outline-button', `批量归档 (${selected.length})`, () => {
      editSide({ action: 'archive_sides_batch', targets: selected }, '批量归档项目侧',
        `将归档本页选中的 ${selected.length} 侧并停止接单。原任务与提交历史会保留。`);
    }));
    if (sideScope === 'history' && historyFilter !== 'archived' && !queries.sides.trim() && data.sideCounts?.historyUnarchivedCount > 0) {
      controls.append(button('outline-button', '归档历史侧', () => {
        editSide({ action: 'archive_history_batch' }, '归档历史侧', '归档项目中所有未绑定的历史侧，包含未载入的记录。原任务与提交历史会保留。');
      }));
    }
    return controls;
  }

  function pinSide(id) {
    pinnedSideId = id;
    selectedId = null;
    scope = 'own';
    activeTab = 'tasks';
    updateList();
    byId('tab-tasks').focus();
  }

  function refLine(title, value) {
    const line = el('p', 'muted');
    line.append(`${title} `, el('code', 'mono', txt(value)));
    return line;
  }

  function refReason(value) {
    return txt(value).split(/(?<=\.) +/).map(reason => refReasons.get(reason) || reason).join(' ');
  }

  function mainSummary(closeout) {
    const box = el('section', 'summary-box');
    const head = el('div', 'row topline');
    head.append(el('h2', '', '本地主线 main'), badge(label(refStates, closeout.main?.state)));
    const preview = freshPreview();
    box.append(head, el('p', 'muted', preview ? '对照来源：远端对账快照（5 分钟内有效）' : '对照来源：本地缓存的 origin/main'));
    if (closeout.main?.tip) box.append(refLine('本地提交', closeout.main.tip));
    if (closeout.main?.remoteTip) box.append(refLine(preview ? '远端提交' : '缓存提交', closeout.main.remoteTip));
    if (closeout.main?.reason) box.append(el('p', 'muted', refReason(closeout.main.reason)));
    if (preview?.errorCount) box.append(el('p', 'block-note', `对账有 ${preview.errorCount} 项未完成。请检查仓库与远端后重新对账。`));
    if (data.context && data.selfId && data.manageBranches) {
      const actions = el('div', 'side-actions');
      actions.append(button('outline-button', '对账并预览清理', () => editSide({ action: 'preview' }, '对账并预览清理',
        '读取远端分支，对照任务、交付和工作树状态，生成清理预览。', undefined, true)));
      actions.append(button('outline-button', '同步本地 main', () => editSide({ action: 'sync_main' }, '同步本地 main',
        '从远端读取最新 main，满足快进条件时更新本地 main。', undefined, true)));
      box.append(actions);
    }
    if (branchMessage) {
      const feedback = el('p', 'branch-feedback', branchMessage);
      feedback.setAttribute('role', 'status');
      box.append(feedback);
    }
    return box;
  }

  function sideCard(side) {
    const card = el('article', 'card');
    const top = el('div', 'row topline');
    const tags = el('div', 'tag-row');
    const self = data.selfId === txt(side.id);
    const target = sideTarget(side);
    if (self) tags.append(badge(['本侧', 'blue']));
    if (side.clientKind) tags.append(badge([txt(side.clientLabel) || label(clients, side.clientKind)[0], '']));
    if (side.status || typeof side.current === 'boolean' || side.archived) tags.append(badge(bindingState(side)));
    const name = txt(side.name) || txt(side.id);
    const title = el('div', 'side-title');
    if (target && !side.archived && !self) {
      const check = el('input');
      check.type = 'checkbox';
      check.checked = selectedSides.get(target.id) === target.version;
      check.setAttribute('aria-label', `选择 ${name}`);
      check.dataset.sideControl = `select:${target.id}`;
      check.addEventListener('change', () => {
        if (check.checked) selectedSides.set(target.id, target.version);
        else selectedSides.delete(target.id);
        render();
      });
      title.append(check);
    }
    title.append(el('h3', 'record-title', name));
    top.append(title, tags);
    card.append(top);
    const controls = el('div', 'side-actions');
    const add = (text, action) => {
      const control = button('outline-button', text, action);
      control.dataset.sideControl = `${text}:${side.id}`;
      controls.append(control);
    };
    if (side.current !== false && !side.archived && !self) add('设为本侧', () => pinSide(txt(side.id)));
    if (target && side.archived) add('取消归档', () => editSide({ action: 'restore_side', target }, `取消归档「${name}」`, '恢复该侧的接单资格和原会话绑定（如可用）。'));
    if (target && !side.archived) {
      if (side.current !== false) {
        add('重命名', () => editSide({ action: 'rename_side', target }, `重命名「${name}」`, '', name));
        const enabled = side.routingPaused || side.autoResumeEnabled === false;
        const label = enabled ? (side.routingPaused ? '继续执行' : '恢复自动续跑') : '暂停执行';
        const note = enabled ? '开启该侧的自动续跑状态并恢复接单。' : '停止接收新任务，并通知相关等待侧。';
        add(label, () => editSide({ action: 'toggle_auto', target, enabled }, `${label}「${name}」`, note));
      }
      add('归档', () => editSide({ action: 'archive_side', target }, `归档「${name}」`, '归档后该侧停止接单，原任务与提交历史会保留。'));
    }
    if (controls.childElementCount) card.append(controls);
    if (side.conversationTitle) card.append(el('p', 'muted', `会话标题：${txt(side.conversationTitle)}`));
    card.append(refLine('侧 ID', side.id));
    if (side.branch) card.append(refLine('分支', side.branch));
    if (side.worktree) card.append(refLine('工作树', side.worktree));
    const facts = [];
    if (typeof side.alive === 'boolean') facts.push(side.alive ? '进程运行中' : '进程未运行');
    if (typeof side.routingPaused === 'boolean') facts.push(side.routingPaused ? '接单已暂停' : '接单未暂停');
    if (typeof side.autoResumeEnabled === 'boolean') facts.push(side.autoResumeEnabled ? '自动续跑已开启' : '自动续跑已停');
    if (facts.length) card.append(el('p', 'muted', facts.join(' · ')));
    const metrics = [['未关任务', side.openTasks], ['参与任务', side.totalTasks], ['活动工作树', side.workspaces], ['待消费事件', side.pendingEvents]];
    const metricsText = metrics.filter(([, value]) => Number.isInteger(value)).map(([name, value]) => `${name} ${value}`);
    if (metricsText.length) card.append(el('p', 'muted card-foot', metricsText.join(' · ')));
    if (side.reason) card.append(el('p', 'muted', `说明：${txt(side.reason)}`));
    return card;
  }

  function branchCard(branch) {
    const card = el('div', 'card');
    const row = el('div', 'row topline');
    const target = branchTab === 'active' && freshPreview() && branch.target;
    const title = el('span', 'side-title');
    if (target) {
      const check = el('input');
      check.type = 'checkbox';
      check.checked = selectedBranches.get(target.branch) === target.expectedTip;
      check.setAttribute('aria-label', `选择 ${txt(branch.name)}`);
      check.dataset.sideControl = `branch:${target.branch}`;
      check.disabled = !check.checked && selectedBranches.size >= 50;
      check.addEventListener('change', () => {
        if (check.checked) selectedBranches.set(target.branch, target.expectedTip);
        else selectedBranches.delete(target.branch);
        render();
      });
      title.append(check);
    }
    title.append(el('span', 'branch-name', txt(branch.name)));
    row.append(title);
    const tags = el('span', 'tag-row');
    if (branch.current) tags.append(badge(['当前分支', 'blue']));
    if (branch.state) tags.append(badge(label(refStates, branch.state)));
    if (target) tags.append(badge(['可清理', 'green']));
    row.append(tags);
    card.append(row);
    if (branch.tip) card.append(refLine('提交', branch.tip));
    if (branch.worktree) card.append(refLine('工作树', branch.worktree));
    if (branch.reason) card.append(el('p', 'muted', refReason(branch.reason)));
    return card;
  }

  function searchable(item) {
    if (activeTab === 'branches') return [item.name, item.tip, item.worktree, item.reason, refReason(item.reason), item.state, label(refStates, item.state)[0], item.current ? '当前分支' : ''];
    if (activeTab === 'sides') return [item.id, item.name, item.branch, item.clientKind, label(clients, item.clientKind)[0], item.status,
      item.worktree, item.reason, item.clientLabel, item.conversationTitle, bindingState(item)[0], item.archived ? '已归档' : '', item.alive ? '运行中' : ''];
    return [`#${item.id}`, item.subject, item.body, actor(item.creator), item.creator?.id, actor(item.assignee), item.assignee?.id,
      label(taskStates, item.state)[0], label(priorities, item.priority)[0], label(kinds, item.kind)[0], label(sideStates, item.assignee?.availability)[0],
      item.commit, item.integration?.state, label(integrationStates, item.integration?.state)[0], item.block?.reason, item.block?.waitingFor, item.block?.userRequest,
      item.block ? '阻塞中' : '', item.block?.needsReview ? '待复核' : '', ...records(item.items).map(check => check.text)];
  }

  function resetQuery() {
    queries[activeTab] = '';
    render();
    search.focus();
  }

  function chooseScope(next) {
    scope = next;
    render();
    viewport.scrollTop = 0;
  }

  function sortedTasks(rows) {
    if (sort === 'pending') return rows;
    if (sort === 'id') return [...rows].sort((a, b) => Number(a.id) - Number(b.id));
    if (rows.every(row => Number.isSafeInteger(row.reviewedRank))) {
      return [...rows].sort((a, b) => a.reviewedRank - b.reviewedRank);
    }
    // Old projections omit the event-derived reviewed order. Keep the page's
    // pending priority/ID order within each observable state bucket.
    const stateRank = task => {
      if (task.state === 'closed' || task.state === 'cancelled') return 3;
      if (task.block && !task.block.needsReview) return 2;
      return task.state === 'completed' ? 1 : 0;
    };
    const userRank = task => Number(Boolean(task.block?.userRequest && !task.block.userRequestNeedsReview));
    return [...rows].sort((a, b) => userRank(b) - userRank(a) || stateRank(b) - stateRank(a));
  }

  function syncMemoryDraft(state) {
    memoryDraft = {
      enabled: Boolean(state?.enabled),
      primaryModel: txt(state?.primaryModel),
      fallbackModel: txt(state?.fallbackModel),
      maxCallsPerDay: Number(state?.limits?.maxCallsPerDay ?? 80),
      maxTokensPerDay: Number(state?.limits?.maxTokensPerDay ?? 220000),
      maxConcurrency: Number(state?.limits?.maxConcurrency ?? 2),
      maxInputTokens: Number(state?.limits?.maxInputTokens ?? 12000),
      maxOutputTokens: Number(state?.limits?.maxOutputTokens ?? 1400),
    };
  }

  async function loadMemoryConfig() {
    const ctx = data?.context || lastContext;
    if (!hasBridge || !ctx || memoryBusy) return;
    memoryBusy = true;
    memoryError = '';
    memoryCommand = '';
    render();
    try {
      const res = await bridge.invoke('cowork.board.memoryConfig', { context: ctx, operation: { action: 'read' } });
      if (res?.status === 'no-workspace') return;
      if (res?.command) {
        memoryCommand = res.command;
        memoryError = '当前 SSH 未开启直连 RPC，可复制下方一次性命令在远端项目终端读取配置。';
      } else if (res && typeof res === 'object') {
        memoryData = res;
        syncMemoryDraft(res);
      }
    } catch (err) {
      memoryError = err instanceof Error ? err.message : String(err);
    } finally {
      memoryBusy = false;
      render();
    }
  }

  async function saveMemoryConfig() {
    const ctx = data?.context || lastContext;
    if (!hasBridge || !ctx || !memoryDraft || memorySaving) return;
    memorySaving = true;
    memoryError = '';
    memoryNotice = '';
    memoryCommand = '';
    render();
    try {
      const d = memoryDraft;
      const res = await bridge.invoke('cowork.board.memoryConfig', {
        context: ctx,
        operation: {
          action: 'save',
          enabled: d.enabled,
          primaryModel: d.primaryModel.trim() || null,
          fallbackModel: d.fallbackModel.trim() || null,
          maxCallsPerDay: Number(d.maxCallsPerDay),
          maxTokensPerDay: Number(d.maxTokensPerDay),
          maxConcurrency: Number(d.maxConcurrency),
          maxInputTokens: Number(d.maxInputTokens),
          maxOutputTokens: Number(d.maxOutputTokens),
        },
      });
      if (res?.status === 'no-workspace') return;
      if (res?.command) {
        memoryCommand = res.command;
        memoryNotice = '当前 SSH 未开启直连 RPC：请复制下方一次性签名命令到远端项目终端执行以写入配置（90 秒内有效）。';
      } else if (res?.state) {
        memoryData = res.state;
        syncMemoryDraft(res.state);
        memoryNotice = d.enabled
          ? `已保存记忆压缩模型配置（主模型：${d.primaryModel.trim()}），立即生效无需重启。`
          : '已暂停后台记忆压缩，现有记忆与队列已保留。';
      }
    } catch (err) {
      memoryError = err instanceof Error ? err.message : String(err);
    } finally {
      memorySaving = false;
      render();
    }
  }

  function memoryView() {
    const wrap = el('div', 'mem-wrap');
    if (memoryNotice) wrap.append(el('p', 'notice', memoryNotice));
    if (memoryError) {
      const errNode = el('p', 'notice', memoryError);
      errNode.setAttribute('role', 'alert');
      wrap.append(errNode);
    }
    if (memoryCommand) {
      const cmdCard = el('div', 'mem-card');
      cmdCard.append(el('span', 'muted', '一次性签名命令'));
      const ta = el('textarea', 'mem-cmd');
      ta.readOnly = true;
      ta.value = memoryCommand;
      cmdCard.append(ta);
      wrap.append(cmdCard);
    }
    if (!memoryData || !memoryDraft) {
      wrap.append(empty(memoryBusy ? '…' : '⚙', memoryBusy ? '正在读取本机模型与配置…' : '尚未载入记忆模型配置',
        memoryError ? '请核对上方提示后点击重新读取。' : '点击下方按钮读取当前主机 models.json 与 memory-config.json。',
        button('outline-button', memoryBusy ? '读取中…' : '读取本机模型', () => { void loadMemoryConfig(); })));
      return wrap;
    }

    const d = memoryDraft;
    const summary = el('div', 'mem-card');
    const topRow = el('div', 'mem-row');
    const toggleLabel = el('label', 'mem-toggle');
    const checkbox = el('input');
    checkbox.type = 'checkbox';
    checkbox.checked = d.enabled;
    checkbox.addEventListener('change', () => { d.enabled = checkbox.checked; render(); });
    toggleLabel.append(checkbox, '启用后台记忆压缩（保存即热生效，无需重启）');
    const saveBtn = button('outline-button is-active', memorySaving ? '保存中…' : '保存配置', () => { void saveMemoryConfig(); });
    saveBtn.disabled = memorySaving;
    topRow.append(toggleLabel, saveBtn);
    summary.append(topRow);

    if (memoryData.gap) summary.append(el('p', 'notice', memoryData.gap));

    const modelGrid = el('div', 'mem-grid');
    const mkTextField = (labelText, value, placeholder, onChange, withClear = false) => {
      const label = el('label', 'mem-field');
      label.append(el('span', '', labelText));
      const input = el('input');
      input.type = 'text';
      input.value = value;
      input.placeholder = placeholder;
      input.addEventListener('input', () => onChange(input.value));
      if (withClear && value) {
        const inline = el('div', 'mem-inline');
        inline.append(input, button('outline-button', '清空', () => { onChange(''); render(); }));
        label.append(inline);
      } else {
        label.append(input);
      }
      return label;
    };
    modelGrid.append(
      mkTextField('主模型 (provider/model)', d.primaryModel, '例如 cpr/gpt-6.1-sol-fast', v => { d.primaryModel = v; }),
      mkTextField('备用模型（可选）', d.fallbackModel, '留空表示不启用备用', v => { d.fallbackModel = v; }, true),
    );
    summary.append(modelGrid);

    const limitGrid = el('div', 'mem-grid');
    const mkNumField = (labelText, value, min, max, step, onChange) => {
      const label = el('label', 'mem-field');
      label.append(el('span', '', labelText));
      const input = el('input');
      input.type = 'number';
      input.min = String(min);
      input.max = String(max);
      input.step = String(step);
      input.value = String(value);
      input.addEventListener('input', () => onChange(Number(input.value)));
      label.append(input);
      return label;
    };
    limitGrid.append(
      mkNumField('每日调用上限', d.maxCallsPerDay, 0, 100000, 1, v => { d.maxCallsPerDay = v; }),
      mkNumField('每日保守预算 (tokens)', d.maxTokensPerDay, 0, 100000000, 10000, v => { d.maxTokensPerDay = v; }),
      mkNumField('并发上限', d.maxConcurrency, 1, 16, 1, v => { d.maxConcurrency = v; }),
      mkNumField('单次输入上限', d.maxInputTokens, 1000, 100000, 1000, v => { d.maxInputTokens = v; }),
      mkNumField('单次输出上限', d.maxOutputTokens, 256, 16000, 100, v => { d.maxOutputTokens = v; }),
    );
    summary.append(limitGrid);

    if (memoryData.budget) {
      const b = memoryData.budget;
      const pct = Math.min(100, Math.round((b.tokens / Math.max(1, d.maxTokensPerDay || 1)) * 100));
      const bRow = el('div', 'mem-row');
      bRow.append(
        el('span', 'muted', `今日保守账本（${b.utcDay} UTC）：${b.calls} / ${d.maxCallsPerDay} 次 · ${Number(b.tokens).toLocaleString()} / ${Number(d.maxTokensPerDay).toLocaleString()} tokens`),
        el('span', 'muted', `运行中 ${b.active}`),
      );
      const meter = el('div', 'mem-meter');
      const bar = el('span');
      bar.style.width = `${pct}%`;
      meter.append(bar);
      summary.append(bRow, meter);
    }
    summary.append(el('p', 'mem-path', `配置文件：${txt(memoryData.configPath)}${memoryData.modelsSourcePath ? ` · 本机模型来源：${txt(memoryData.modelsSourcePath)}` : ''}`));
    wrap.append(summary);

    const customProfiles = Array.isArray(memoryData.customProfiles) ? memoryData.customProfiles : [];
    const allModels = Array.isArray(memoryData.models) ? memoryData.models : [];
    const q = queries.memory.trim().toLowerCase();
    const filtered = q
      ? allModels.filter(m => [m.ref, m.name, m.provider, m.api].some(v => txt(v).toLowerCase().includes(q)))
      : allModels;

    const head = el('div', 'section-head');
    head.append(el('h2', '', '本机可用模型'), el('span', 'count-label', q ? `匹配 ${filtered.length} / ${allModels.length}` : `共 ${allModels.length} 个`));
    wrap.append(head);

    const buildModelRow = (ref, title, subBadges, supported, unsupportedReason) => {
      const isPrimary = d.primaryModel === ref;
      const isFallback = d.fallbackModel === ref;
      const row = el('div', `mem-model${isPrimary ? ' is-primary' : isFallback ? ' is-fallback' : ''}${supported ? '' : ' is-unsupported'}`);
      const info = el('div', 'mem-model-info');
      info.append(el('span', 'mem-ref', ref));
      const sub = el('div', 'mem-sub');
      if (title && title !== ref) sub.append(el('span', '', title));
      for (const [label, tone] of subBadges) sub.append(badge(label, tone));
      if (isPrimary) sub.append(badge('主模型', 'blue'));
      if (isFallback) sub.append(badge('备用', 'warm'));
      if (!supported) sub.append(badge(unsupportedReason || '暂不支持', 'red'));
      info.append(sub);
      const actions = el('div', 'side-actions');
      const pBtn = button(`outline-button${isPrimary ? ' is-active' : ''}`, '设为主模型', () => {
        d.primaryModel = ref;
        if (d.fallbackModel === ref) d.fallbackModel = '';
        d.enabled = true;
        render();
      });
      const fBtn = button(`outline-button${isFallback ? ' is-active' : ''}`, isFallback ? '取消备用' : '设为备用', () => {
        if (d.primaryModel === ref) {
          memoryError = '该模型已是主模型，不能同时设为备用模型';
          render();
          return;
        }
        memoryError = '';
        d.fallbackModel = isFallback ? '' : ref;
        render();
      });
      pBtn.disabled = !supported;
      fBtn.disabled = !supported;
      actions.append(pBtn, fBtn);
      row.append(info, actions);
      return row;
    };

    if (customProfiles.length) {
      const card = el('div', 'mem-card');
      card.append(el('div', 'mem-provider-title', `自定义 HTTP 档位（${customProfiles.length}）`));
      for (const p of customProfiles) {
        card.append(buildModelRow(`profile:${p.key}`, p.model, [[`http/${p.protocol}`, '']], true, ''));
      }
      wrap.append(card);
    }

    if (!filtered.length) {
      wrap.append(empty('⌕', allModels.length ? '没有匹配的本机模型' : '未发现 ~/.pi/agent/models.json 模型',
        allModels.length ? '试试其他关键词或清除搜索。' : '可在上方手动输入 provider/model 并保存。'));
      return wrap;
    }

    const grouped = new Map();
    for (const m of filtered) {
      const arr = grouped.get(m.provider) || [];
      arr.push(m);
      grouped.set(m.provider, arr);
    }
    for (const [provider, list] of grouped.entries()) {
      const card = el('div', 'mem-card');
      card.append(el('div', 'mem-provider-title', `${provider}（${list.length}）`));
      for (const m of list) {
        const tags = [[m.api, '']];
        if (m.isPiDefault) tags.push(['Pi 默认', 'green']);
        card.append(buildModelRow(m.ref, m.name !== m.id ? m.name : '', tags, m.supported !== false, m.unsupportedReason));
      }
      wrap.append(card);
    }
    return wrap;
  }

  function listView() {
    if (activeTab === 'memory') return memoryView();
    if (activeTab === 'tasks') return recordList(sortedTasks(data.tasks), '任务');
    const fragment = document.createDocumentFragment();
    if (activeTab === 'sides') {
      fragment.append(sideSummary());
      const history = sideScope === 'history' && data.historySides;
      const rows = history && historyFilter !== 'all' ? history.filter(side => side.archived === (historyFilter === 'archived')) : history || data.sides;
      fragment.append(recordList(rows, history ? '历史登记侧' : '当前绑定侧'));
    } else if (visibleCloseout()) {
      const closeout = visibleCloseout();
      const group = el('section');
      group.id = 'branch-list';
      group.setAttribute('role', 'tabpanel');
      group.setAttribute('aria-labelledby', `branch-${branchTab}`);
      group.tabIndex = 0;
      if (branchTab === 'active' && freshPreview()) {
        const selected = closeout.active.map(row => row.target).filter(target => target && selectedBranches.get(target.branch) === target.expectedTip);
        if (selected.length) {
          const controls = el('div', 'side-actions side-batch');
          controls.append(button('outline-button', `清理所选分支 (${selected.length})`, () => {
            editSide({ action: 'cleanup_branches', targets: selected }, `清理 ${selected.length} 条本地分支`,
              `将归档所选分支的提交并清理符合条件的本地分支及工作树。\n${selected.map(target => target.branch.slice('refs/heads/'.length)).join('\n')}`, undefined, true);
          }));
          group.append(controls);
        }
      }
      group.append(recordList(closeout[branchTab], `${branchNames[branchTab]}${branchTab === 'archive' ? '引用' : '分支'}`));
      fragment.append(mainSummary(closeout), group);
    } else fragment.append(recordList(data.branches, '本地分支'));
    return fragment;
  }

  function recordList(all, name) {
    const own = activeTab === 'tasks' && scope === 'own';
    const ownSideId = pinnedSideId || data.selfId;
    const showProject = () => {
      chooseScope('project');
      scopes[0].focus();
    };
    if (own && !ownSideId) {
      if (data.remoteMode === 'legacy') {
        return empty('↗', '发布器需要更新', '更新后即可核对当前会话的绑定。', button('outline-button', '查看全项目', showProject));
      }
      if (data.remoteMode === 'read-only') {
        return empty('○', 'SSH 看板处于只读模式', '用 --interact --watch 启动发布器以启用会话绑定。', button('outline-button', '查看全项目', showProject));
      }
      if (data.interactive && !data.directSsh) {
        const box = empty('○', '绑定当前 SSH 会话', '新会话默认不自动注册侧。在聊天输入 /cowork bind [名称] 或 /cowork name <名称>，或在远端项目终端运行一次性绑定命令。');
        box.append(bindSshButton(box, '生成绑定命令'));
        return box;
      }
      const box = empty('○', '当前会话尚未绑定协作侧', '新会话默认作为普通会话运行，不参与 CoWork。绑定身份后，此处会显示本侧创建或承接的任务。');
      const actions = el('div', 'side-actions');
      if (data.canBind || data.directSsh) actions.append(bindDirectButton(box, '绑定当前会话'));
      actions.append(button('outline-button', '查看全项目', showProject));
      box.append(actions);
      return box;
    }
    const scoped = own ? all.filter(task => [task.creator?.id, task.assignee?.id].some(id => txt(id) === ownSideId)) : all;
    const q = queries[activeTab].trim().toLowerCase();
    const filtered = q ? scoped.filter(item => searchable(item).some(field => txt(field).toLowerCase().includes(q))) : scoped;
    const fragment = document.createDocumentFragment();
    if (activeTab === 'sides' && canManageSides()) fragment.append(sideBatchActions(filtered));
    if (own && pinnedSideId) {
      const side = data.sides.find(row => row.id === pinnedSideId);
      const row = el('div', 'side-actions side-batch');
      row.append(el('span', 'muted', `查看侧：${txt(side?.name) || pinnedSideId}`),
        button('outline-button', '恢复跟随当前会话', () => { pinnedSideId = ''; updateList(); }));
      fragment.append(row);
    }
    if (!filtered.length) {
      if (q) fragment.append(empty('⌕', '没有匹配结果', '试试其他关键词，或清除当前搜索。', button('outline-button', '清除搜索', resetQuery)));
      else if (own) fragment.append(empty('○', '本侧暂无任务', '当前快照中没有该侧创建或承接的任务。', button('outline-button', '查看全项目', showProject)));
      else fragment.append(empty('–', `暂无${name}`, `已载入的记录中没有${name}。`));
      return fragment;
    }
    const heading = el('div', 'section-head');
    heading.append(el('h2', '', q ? '搜索结果' : own ? '本侧任务' : name), el('span', 'count-label', q ? `匹配 ${filtered.length} / ${scoped.length}` : `已载入 ${filtered.length} 项`));
    fragment.append(heading);
    const list = el('ul', 'records');
    const createCard = { tasks: taskCard, sides: sideCard, branches: branchCard }[activeTab];
    for (const item of filtered) {
      const li = el('li');
      li.append(createCard(item));
      list.append(li);
    }
    fragment.append(list);
    return fragment;
  }

  function renderStatus() {
    refreshButton.disabled = busy || !hasBridge;
    panel.setAttribute('aria-busy', String(busy));
    const text = busy ? '正在读取…' : status === 'ready' ? `更新于 ${lastRead}` : unavailable[status][1];
    if (byId('status').textContent !== text) byId('status').textContent = text;
    byId('status-dot').dataset.tone = busy ? 'loading' : status;
  }

  function render(enter = false) {
    if (!data?.historySides) sideScope = 'current';
    if (!data?.closeout) branchTab = 'active';
    const focus = document.activeElement;
    const restoreFocus = content.contains(focus);
    const project = byId('project');
    const name = data?.project || 'Pi CoWork';
    const chars = Array.from(name);
    project.textContent = chars.length > 40 ? `${chars.slice(0, 22).join('')}…${chars.slice(-12).join('')}` : name;
    project.title = data?.project || '';
    const self = data?.selfId && data.sides.find(side => txt(side.id) === data.selfId);
    const remoteIdentity = { legacy: '发布器需要更新', 'read-only': 'SSH 只读总览' };
    byId('self').textContent = data?.selfId ? `本侧 · ${txt(self?.name) || data.selfId}`
      : remoteIdentity[data?.remoteMode] || (data ? '本侧未绑定' : '—');
    byId('self').title = data?.selfId || '';
    byId('publisher-notice').hidden = data?.remoteMode !== 'legacy';
    renderStatus();
    byId('board-mode').textContent = canManageSides()
      ? (data.interactive ? (data.directSsh ? 'SSH 直连管理' : 'SSH 命令管理') : '侧管理')
      : '只读';
    byId('side-message').textContent = sideMessage;
    byId('side-message').hidden = !sideMessage || activeTab !== 'sides';
    for (const tab of tabs) {
      const active = activeTab === tab.dataset.tab;
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      const count = tab.querySelector('.count');
      if (count) {
        count.hidden = !data;
        count.textContent = data ? countOr(data.sideCounts?.currentTotal, data.sides.length) : '';
        count.title = data?.sideCounts ? '当前绑定侧总数' : '已载入侧数';
      }
    }
    panel.setAttribute('aria-labelledby', `tab-${activeTab}`);
    let detail;
    if (data && activeTab === 'tasks' && selectedId !== null) detail = data.tasks.find(task => txt(task.id) === selectedId);
    if (!detail) selectedId = null;
    byId('filters').hidden = (!data && activeTab !== 'memory') || !!detail;
    byId('scope').hidden = activeTab !== 'tasks';
    byId('sort-select').hidden = activeTab !== 'tasks';
    byId('sort-select').value = sort;
    byId('side-scope').hidden = activeTab !== 'sides' || !data?.historySides;
    byId('history-filter').hidden = byId('side-scope').hidden || sideScope !== 'history';
    byId('branch-tabs').hidden = activeTab !== 'branches' || !data?.closeout;
    updateChoices();
    const closeout = activeTab === 'branches' && visibleCloseout();
    byId('truncated').hidden = activeTab === 'memory' || (!data?.truncated && !(closeout && Object.keys(closeout.totals || {}).some(key => closeout.totals[key] > closeout[key]?.length)));
    for (const control of scopes) control.setAttribute('aria-pressed', String(control.dataset.scope === scope));
    const searchLabel = `搜索${tabNames[activeTab]}`;
    search.placeholder = searchLabel;
    search.setAttribute('aria-label', searchLabel);
    if (search.value !== queries[activeTab]) search.value = queries[activeTab];
    byId('clear-search').hidden = !search.value;
    byId('slash').hidden = !!search.value;
    content.classList.toggle('enter', enter);
    content.replaceChildren(activeTab === 'memory' && (data || lastContext) ? memoryView() : data ? detail ? taskDetail(detail) : listView() : empty(...unavailable[status], ['waiting', 'disabled', 'remote-missing', 'remote-stale'].includes(status) && canBindWaiting ? bindDirectButton(null, status === 'waiting' ? '绑定当前会话' : '在当前聊天绑定并连接') : undefined));
    if (restoreFocus) {
      const taskControl = [...content.querySelectorAll('[data-task]')].find(node => node.dataset.task === focus.dataset.task);
      const sideControl = focus.dataset.sideControl && [...content.querySelectorAll('[data-side-control]')]
        .find(node => node.dataset.sideControl === focus.dataset.sideControl);
      (taskControl || sideControl || byId('back') || panel).focus({ preventScroll: true });
    }
  }

  function updateChoices() {
    const history = data?.historySides || [];
    const archived = history.filter(side => side.archived).length;
    const counts = data?.sideCounts;
    const choices = [
      ['[data-side-scope]', 'sideScope', sideScope, {
        current: ['当前绑定', countOr(counts?.currentTotal, data?.sides.length || 0)],
        history: ['历史登记', countOr(counts?.historyTotal, history.length)],
      }],
      ['[data-history-filter]', 'historyFilter', historyFilter, {
        all: ['全部', countOr(counts?.historyTotal, history.length)],
        unarchived: ['未归档', countOr(counts?.historyUnarchivedCount, history.length - archived)],
        archived: ['已归档', countOr(counts?.historyArchivedCount, archived)],
      }],
    ];
    for (const [selector, key, selected, labels] of choices) {
      for (const control of document.querySelectorAll(selector)) {
        const value = control.dataset[key];
        const [name, count] = labels[value];
        control.textContent = data ? `${name} ${count}` : name;
        control.setAttribute('aria-pressed', String(selected === value));
      }
    }
    for (const control of branchTabs) {
      const value = control.dataset.branchTab;
      const closeout = visibleCloseout();
      control.textContent = closeout ? `${branchNames[value]} ${countOr(closeout.totals?.[value], closeout[value].length)}` : branchNames[value];
      control.setAttribute('aria-selected', String(value === branchTab));
      control.tabIndex = value === branchTab ? 0 : -1;
    }
  }

  function resetView() {
    pinnedSideId = '';
    selectedSides.clear();
    sideMessage = '';
    branchPreview = null;
    branchMessage = '';
    selectedBranches.clear();
    if (sideDialog.open) sideDialog.close();
    selectedId = null;
    queries.tasks = queries.sides = queries.branches = queries.memory = '';
    memoryData = null;
    memoryDraft = null;
    memoryError = '';
    memoryNotice = '';
    memoryCommand = '';
    sort = 'pending';
    sideScope = 'current';
    historyFilter = 'all';
    branchTab = 'active';
    listScroll = 0;
    viewport.scrollTop = 0;
  }

  function chooseTab(name) {
    activeTab = name;
    selectedId = null;
    render(true);
    viewport.scrollTop = 0;
    if (name === 'memory' && !memoryData && !memoryBusy) void loadMemoryConfig();
  }

  function bindTabs(controls, choose) {
    for (const [index, tab] of controls.entries()) {
      tab.addEventListener('click', () => choose(tab));
      tab.addEventListener('keydown', event => {
        const count = controls.length;
        const next = { ArrowLeft: (index + count - 1) % count, ArrowRight: (index + 1) % count, Home: 0, End: count - 1 };
        if (!Object.hasOwn(next, event.key)) return;
        event.preventDefault();
        const target = controls[next[event.key]];
        choose(target);
        target.focus();
      });
    }
  }
  function updateList() {
    render(true);
    viewport.scrollTop = 0;
  }
  bindTabs(tabs, tab => chooseTab(tab.dataset.tab));
  bindTabs(branchTabs, tab => { branchTab = tab.dataset.branchTab; updateList(); });
  byId('sort-select').addEventListener('change', event => { sort = event.target.value; updateList(); });
  for (const control of document.querySelectorAll('[data-side-scope]')) {
    control.addEventListener('click', () => { sideScope = control.dataset.sideScope; updateList(); });
  }
  for (const control of document.querySelectorAll('[data-history-filter]')) {
    control.addEventListener('click', () => { historyFilter = control.dataset.historyFilter; updateList(); });
  }
  for (const control of scopes) control.addEventListener('click', () => chooseScope(control.dataset.scope));
  byId('clear-search').addEventListener('click', resetQuery);
  search.addEventListener('input', () => {
    queries[activeTab] = search.value;
    render();
    viewport.scrollTop = 0;
  });
  document.addEventListener('keydown', event => {
    if (sideDialog.open || event.isComposing || event.altKey || event.metaKey || event.ctrlKey || event.defaultPrevented) return;
    if (event.key === '/' && !byId('filters').hidden && event.target !== search) {
      event.preventDefault();
      search.focus();
      search.select();
    } else if (event.key === 'Escape' && (selectedId !== null || event.target === search)) {
      event.preventDefault();
      if (selectedId !== null) backToList();
      else if (search.value) resetQuery();
      else byId(`tab-${activeTab}`).focus();
    }
  });

  // Context changes invalidate pending IPC and synchronously remove the old
  // project's text, counts, filters and selected task before reading again.
  async function refresh(changeContext = false) {
    const request = ++generation;
    if (changeContext) {
      data = null;
      status = 'loading';
      lastRead = '';
      resetView();
    }
    if (document.hidden || !hasBridge) {
      busy = false;
      if (!hasBridge) status = 'disconnected';
      render();
      return;
    }
    busy = true;
    if (!data) { status = 'loading'; render(); } else renderStatus();
    let timer;
    try {
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), 15000); });
      const result = await Promise.race([bridge.invoke('cowork.board.snapshot'), timeout]);
      if (request !== generation) return;
      const nextUiVersion = txt(result?.uiVersion);
      if (nextUiVersion) {
        if (!loadedUiVersion) loadedUiVersion = nextUiVersion;
        else if (loadedUiVersion !== nextUiVersion) {
          location.reload();
          return;
        }
      }
      const ready = result?.status === 'ready';
      if (!ready && !['remote', 'remote-missing', 'remote-stale', 'disabled', 'no-workspace', 'waiting'].includes(result?.status)) throw new Error('invalid snapshot');
      if (!ready || (data && (data.context !== txt(result.context) || data.selfId !== txt(result.selfId)))) resetView();
      if (result.interactive && data?.branchPreview?.observedAt !== result.branchPreview?.observedAt) selectedBranches.clear();
      status = result.status;
      lastContext = txt(result?.context) || lastContext;
      canBindWaiting = !ready && result.canBind === true;
      const closeout = result.closeout;
      data = ready ? { project: txt(result.project), context: txt(result.context), selfId: txt(result.selfId),
        canBind: result.canBind === true,
        directSsh: result.directSsh === true,
        remoteMode: result.remoteMode,
        manageSides: result.manageSides === true, interactive: result.interactive === true, tasks: records(result.tasks),
        manageBranches: result.manageBranches === true, branchPreview: result.branchPreview,
        sides: records(result.sides), branches: records(result.branches), truncated: result.truncated === true,
        historySides: Array.isArray(result.historySides) ? records(result.historySides) : null, sideCounts: result.sideCounts,
        closeout: closeout && [closeout.active, closeout.archive, closeout.remote].every(Array.isArray)
          ? { main: closeout.main, totals: closeout.totals, active: records(closeout.active), archive: records(closeout.archive), remote: records(closeout.remote) } : null,
      } : null;
      if (pinnedSideId && !data?.sides.some(side => side.id === pinnedSideId)) pinnedSideId = '';
      const observed = result.generatedAt ? new Date(result.generatedAt) : new Date();
      lastRead = ready ? observed.toLocaleTimeString('zh-CN', { hour12: false }) : '';
    } catch {
      if (request !== generation) return;
      status = 'error';
      data = null;
      resetView();
    } finally {
      clearTimeout(timer);
      if (request === generation) { busy = false; render(changeContext); }
    }
  }

  function subscribe(event, callback) {
    if (typeof bridge?.on !== 'function') return;
    const unsubscribe = bridge.on(event, callback);
    if (typeof unsubscribe === 'function') unsubscriptions.push(unsubscribe);
  }

  function applyAppearance(value) {
    if (value?.base === 'dark' || value?.base === 'light') document.documentElement.dataset.base = value.base;
    else delete document.documentElement.dataset.base; // CSS follows the live OS preference.
  }
  let appearanceChanged = false;
  subscribe('appearance:changed', value => { appearanceChanged = true; applyAppearance(value); });
  if (hasBridge) {
    Promise.resolve().then(() => bridge.invoke('app.getAppearance')).then(value => {
      if (!appearanceChanged) applyAppearance(value);
    }).catch(() => { /* Host appearance is optional. */ });
  }
  subscribe('workspace:changed', () => refresh(true));
  subscribe('session:activated', () => refresh(true));
  subscribe('session:turnEnded', () => refresh());
  refreshButton.addEventListener('click', async event => {
    const keyboard = event.detail === 0;
    const request = generation + 1;
    if (activeTab === 'memory') {
      await loadMemoryConfig();
      return;
    }
    await refresh();
    if (keyboard && request === generation && document.activeElement === document.body) {
      refreshButton.focus({ preventScroll: true });
    }
  });
  document.addEventListener('visibilitychange', () => refresh(true));
  window.addEventListener('pagehide', event => {
    generation++;
    if (!event.persisted) for (const unsubscribe of unsubscriptions) unsubscribe();
  });
  window.addEventListener('pageshow', event => { if (event.persisted) refresh(true); });
  refresh(true);
})();
