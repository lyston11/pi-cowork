import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Input, Key, matchesKey, truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import { readMemoryModelUiState, saveMemoryModelUiConfig, type MemoryModelUiState } from './memory-model-ui.ts';

interface ModelEntry {
  ref: string;
  id: string;
  label: string;
  provider: string;
  api: string;
  supported: boolean;
  unsupportedReason?: string;
  isPiDefault?: boolean;
}

const plain = (value: unknown) => String(value ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');

function buildEntries(state: MemoryModelUiState): ModelEntry[] {
  const entries: ModelEntry[] = [];
  const seen = new Set<string>();
  for (const profile of state.customProfiles) {
    const ref = `profile:${profile.key}`;
    seen.add(ref);
    entries.push({
      ref,
      id: profile.model,
      label: profile.model,
      provider: `自定义HTTP/${profile.protocol}`,
      api: profile.key,
      supported: true,
    });
  }
  for (const model of state.models) {
    seen.add(model.ref);
    entries.push({
      ref: model.ref,
      id: model.id,
      label: model.name,
      provider: model.provider,
      api: model.api,
      supported: model.supported,
      unsupportedReason: model.unsupportedReason,
      isPiDefault: model.isPiDefault,
    });
  }
  for (const ref of [state.primaryModel, state.fallbackModel]) {
    if (!ref || seen.has(ref)) continue;
    seen.add(ref);
    const slash = ref.indexOf('/');
    entries.unshift({
      ref,
      id: slash >= 0 ? ref.slice(slash + 1) : ref,
      label: slash >= 0 ? ref.slice(slash + 1) : ref,
      provider: slash >= 0 ? ref.slice(0, slash) : '已配置',
      api: '当前已保存',
      supported: true,
    });
  }
  return entries;
}

function filterEntries(entries: ModelEntry[], query: string): ModelEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return entries;
  return entries.filter((entry) =>
    entry.ref.toLowerCase().includes(q)
    || entry.label.toLowerCase().includes(q)
    || entry.provider.toLowerCase().includes(q)
    || entry.api.toLowerCase().includes(q));
}

// Human UI only: local model catalog and memory-config.json never enter model tool results.
export async function showMemoryModels(ctx: ExtensionContext): Promise<void> {
  if (ctx.mode !== 'tui') {
    ctx.ui.notify(JSON.stringify(readMemoryModelUiState(), null, 2), 'info');
    return;
  }
  await ctx.ui.custom<void>((tui, theme, _keys, done) => {
    let state: MemoryModelUiState = readMemoryModelUiState();
    let allEntries: ModelEntry[] = buildEntries(state);
    let query = '';
    let entries: ModelEntry[] = allEntries;
    let selected = 0;
    let listOffset = 0;
    let height = 1;
    let editing = false;
    let focused = false;
    let notice = '';
    let noticeError = false;
    const input = new Input({ prompt: '搜索模型/Provider: ' });

    const syncSelection = (preferRef?: string | null) => {
      entries = filterEntries(allEntries, query);
      if (preferRef) {
        const idx = entries.findIndex((item) => item.ref === preferRef);
        if (idx >= 0) {
          selected = idx;
          return;
        }
      }
      selected = Math.max(0, Math.min(selected, Math.max(0, entries.length - 1)));
      if (!entries.length) listOffset = 0;
    };

    const reload = (preferRef?: string | null) => {
      state = readMemoryModelUiState();
      allEntries = buildEntries(state);
      syncSelection(preferRef ?? entries[selected]?.ref ?? state.primaryModel);
    };

    const applySave = (
      next: { enabled: boolean; primaryModel: string | null; fallbackModel: string | null },
      successMsg: string,
      preferRef?: string | null,
    ) => {
      try {
        const saved = saveMemoryModelUiConfig({ action: 'save', ...next });
        state = saved.state;
        allEntries = buildEntries(state);
        syncSelection(preferRef ?? entries[selected]?.ref);
        notice = successMsg;
        noticeError = false;
      } catch (err) {
        notice = err instanceof Error ? err.message : String(err);
        noticeError = true;
      }
    };

    const closeSearch = () => { editing = false; input.focused = false; };
    input.onSubmit = (value) => {
      const next = value.trim();
      if (next.length > 256 || /[\x00-\x1f\x7f]/.test(next)) {
        notice = '搜索限256字符，不含控制字符';
        noticeError = true;
        return;
      }
      query = next;
      closeSearch();
      notice = '';
      noticeError = false;
      selected = 0;
      listOffset = 0;
      syncSelection();
    };
    input.onEscape = closeSearch;

    // Start cursor on current primary model if present.
    syncSelection(state.primaryModel);

    return {
      get focused() { return focused; },
      set focused(value: boolean) { focused = value; input.focused = value && editing; },
      render(width: number): string[] {
        const frameHeight = Math.max(1, Math.min(tui.terminal.rows - 2, Math.floor(tui.terminal.rows * 0.65)));
        if (width < 12 || frameHeight < 7) return [truncateToWidth('窗口过小；Esc返回', width)];
        const inner = width - 4;
        height = frameHeight - 6;
        const row = (value: string) => {
          const text = truncateToWidth(value, inner);
          return theme.fg('border', '│ ') + text + ' '.repeat(Math.max(0, inner - visibleWidth(text))) + theme.fg('border', ' │');
        };
        const rule = (a: string, b: string) => theme.fg('border', a + '─'.repeat(width - 2) + b);

        const title = `记忆压缩模型 · ${state.enabled ? '已启用' : '已暂停'} · 主: ${plain(state.primaryModel ?? '未设置')}${state.fallbackModel ? ` · 备: ${plain(state.fallbackModel)}` : ''}`;

        const budgetText = state.budget
          ? `今日账本(${state.budget.utcDay}): ${state.budget.calls}/${state.limits.maxCallsPerDay}次 · ${state.budget.tokens}/${state.limits.maxTokensPerDay} tokens`
          : `预算上限: ${state.limits.maxCallsPerDay}次/日 · ${state.limits.maxTokensPerDay} tokens/日`;
        const supportedCount = state.models.filter((m) => m.supported).length;
        const summaryLine = `${budgetText} · 本地可用 ${supportedCount}/${state.models.length}${query ? ` · 筛选: ${plain(query)}` : ''}`;

        const prefix: string[] = [];
        if (editing) {
          prefix.push(input.render(inner)[0] ?? '');
        } else if (notice) {
          prefix.push(theme.fg(noticeError ? 'error' : 'accent', plain(notice)));
        } else {
          prefix.push(theme.fg('dim', plain(summaryLine)));
        }
        if (height > 3 && !editing && (notice || state.gap)) {
          prefix.push(theme.fg('dim', plain(notice ? summaryLine : `配置提示: ${state.gap}`)));
        }

        const visibleCount = Math.max(1, height - prefix.length);
        listOffset = Math.min(listOffset, selected * 2);
        if (selected * 2 >= listOffset + visibleCount) listOffset = selected * 2 - visibleCount + 1;
        const start = Math.floor(listOffset / 2);
        const rows = entries.slice(start, start + Math.ceil((visibleCount + 1) / 2)).flatMap((entry, n) => {
          const idx = start + n;
          const tags: string[] = [];
          if (state.primaryModel === entry.ref) tags.push('[主]');
          if (state.fallbackModel === entry.ref) tags.push('[备]');
          if (entry.isPiDefault) tags.push('[Pi默认]');
          if (!entry.supported) tags.push('[不支持]');
          const tagPrefix = tags.length ? `${tags.join(' ')} ` : '';
          const extraName = entry.label && entry.label !== entry.id ? ` (${plain(entry.label)})` : '';
          const line1 = `${idx === selected ? '> ' : '  '}${tagPrefix}${plain(entry.ref)}${extraName}`;
          const line2 = `  ${plain(entry.provider)} · ${plain(entry.api)}${entry.unsupportedReason ? ` · ${plain(entry.unsupportedReason)}` : ''}`;
          return [
            entry.supported ? line1 : theme.fg('dim', line1),
            theme.fg('dim', line2),
          ];
        });

        const body = [
          ...prefix,
          ...(rows.length
            ? rows.slice(listOffset % 2, listOffset % 2 + visibleCount)
            : [query ? '没有匹配的模型（按 / 调整搜索或清空）' : '未在 ~/.pi/agent/models.json 中发现本地模型']),
        ];

        const toggleLabel = state.enabled ? 'e暂停' : 'e启用';
        const helpCandidates = editing
          ? ['Enter筛选 Esc取消']
          : [
              `Esc返回 Enter/1设为主模型 2设为备用 c清备用 ${toggleLabel} /搜索 r刷新 ↑↓选择 (${entries.length}项)`,
              `Esc返回 Enter/1主模型 2备用 c清备用 ${toggleLabel} /搜索 r刷新`,
              `Esc返回 1主模型 2备用 ${toggleLabel} /搜索`,
              'Esc返回 1主模型 2备用',
            ];
        const help = helpCandidates.find((text) => visibleWidth(text) <= inner) ?? 'Esc返回';

        return [
          rule('╭', '╮'),
          row(theme.fg('accent', title)),
          rule('├', '┤'),
          ...Array.from({ length: height }, (_, i) => row(body[i] ?? '')),
          rule('├', '┤'),
          row(theme.fg('dim', help)),
          rule('╰', '╯'),
        ];
      },
      handleInput(data: string): void {
        if (editing) {
          input.handleInput(data);
          tui.requestRender();
          return;
        }
        if (matchesKey(data, Key.escape)) { done(); return; }
        if (data === '/') {
          editing = true;
          input.setValue(query);
          input.focused = focused;
          tui.requestRender();
          return;
        }
        if (data === 'r') {
          notice = '已重新读取本地模型与配置';
          noticeError = false;
          reload();
          tui.requestRender();
          return;
        }
        if (data === 'c') {
          if (!state.fallbackModel) {
            notice = '当前未设置备用模型';
            noticeError = false;
          } else {
            applySave(
              { enabled: state.enabled, primaryModel: state.primaryModel, fallbackModel: null },
              '已清除备用模型（下一轮自动生效）',
            );
          }
          tui.requestRender();
          return;
        }
        if (data === 'e') {
          const nextEnabled = !state.enabled;
          let nextPrimary = state.primaryModel;
          if (nextEnabled && !nextPrimary) {
            const picked = entries[selected];
            if (picked && picked.supported) nextPrimary = picked.ref;
          }
          if (nextEnabled && !nextPrimary) {
            notice = '请先选中一个可用模型按 Enter/1 设为主模型后再启用';
            noticeError = true;
          } else {
            const nextFallback = state.fallbackModel === nextPrimary ? null : state.fallbackModel;
            applySave(
              { enabled: nextEnabled, primaryModel: nextPrimary, fallbackModel: nextFallback },
              nextEnabled ? `已启用后台记忆压缩（主模型: ${nextPrimary}）` : '已暂停后台记忆压缩',
              nextPrimary,
            );
          }
          tui.requestRender();
          return;
        }
        if (matchesKey(data, Key.enter) || data === '1') {
          const picked = entries[selected];
          if (!picked) return;
          if (!picked.supported) {
            notice = `不可用：${picked.unsupportedReason ?? '协议暂不支持后台压缩'}`;
            noticeError = true;
            tui.requestRender();
            return;
          }
          const nextFallback = state.fallbackModel === picked.ref ? null : state.fallbackModel;
          applySave(
            { enabled: true, primaryModel: picked.ref, fallbackModel: nextFallback },
            `已保存主模型：${picked.ref}（下一轮自动生效）`,
            picked.ref,
          );
          tui.requestRender();
          return;
        }
        if (data === '2') {
          const picked = entries[selected];
          if (!picked) return;
          if (!picked.supported) {
            notice = `不可用：${picked.unsupportedReason ?? '协议暂不支持后台压缩'}`;
            noticeError = true;
            tui.requestRender();
            return;
          }
          if (state.primaryModel === picked.ref) {
            notice = '备用模型不能与主模型相同';
            noticeError = true;
            tui.requestRender();
            return;
          }
          const nextFallback = state.fallbackModel === picked.ref ? null : picked.ref;
          applySave(
            { enabled: state.enabled, primaryModel: state.primaryModel, fallbackModel: nextFallback },
            nextFallback ? `已保存备用模型：${nextFallback}（下一轮自动生效）` : '已取消备用模型',
            picked.ref,
          );
          tui.requestRender();
          return;
        }
        if (matchesKey(data, Key.home)) { selected = 0; }
        else if (matchesKey(data, Key.end)) { selected = Math.max(0, entries.length - 1); }
        else if ([Key.up, Key.down, Key.pageUp, Key.pageDown].some((key) => matchesKey(data, key))) {
          const step = matchesKey(data, Key.pageUp) || matchesKey(data, Key.pageDown) ? Math.max(1, Math.floor((height - 1) / 2)) : 1;
          const down = matchesKey(data, Key.down) || matchesKey(data, Key.pageDown);
          selected = Math.max(0, Math.min(Math.max(0, entries.length - 1), selected + (down ? step : -step)));
        } else {
          return;
        }
        tui.requestRender();
      },
      invalidate() { input.invalidate(); },
    };
  }, { overlay: true, overlayOptions: { width: '100%', anchor: 'bottom-center', margin: { top: 1, right: 0, bottom: 2, left: 0 } } });
}
