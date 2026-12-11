import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildCoworkRuntimeRules,
  buildCoworkUnboundNotice,
  COWORK_CORE_RULES,
  COWORK_HOST_ADAPTERS,
  COWORK_RULES,
  COWORK_RUNTIME_RULES,
  hasInstalledCoworkRules,
  installCoworkRules,
  withCoworkRules,
} from "../instructions.ts";

test("AGENTS installation creates or appends static rules exactly once and preserves project content", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-handoff-rules-"));
  try {
    const path = join(root, "AGENTS.md");
    assert.equal(hasInstalledCoworkRules(root), false);
    const first = installCoworkRules(root);
    assert.equal(first.changed, true);
    assert.equal(hasInstalledCoworkRules(root), true);
    const installed = readFileSync(path, "utf8");
    assert(installed.includes(COWORK_RULES));
    assert.doesNotMatch(installed, new RegExp("cowork_identity|侧 ID|恢复原 Pi 会话|SQLite|/reload|notify_user|Automations|Markdown|Trellis|resume-diag|旧通信"));
    assert(COWORK_RUNTIME_RULES.includes(COWORK_RULES));
    assert(COWORK_RUNTIME_RULES.includes("cowork_identity"));
    assert.equal(installCoworkRules(root).changed, false);
    const original = "# Project\n\nExisting branch and authorization rules.\n";
    writeFileSync(path, original);
    installCoworkRules(root);
    const after = readFileSync(path, "utf8");
    assert(after.startsWith(original));
    assert.equal(after.split("<!-- PI-COWORK:START -->").length - 1, 1);
    assert.equal(installCoworkRules(root).changed, false);
    writeFileSync(path, "");
    assert.equal(installCoworkRules(root).changed, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("managed block upgrades leave surrounding bytes and line endings alone", () => {
  const original = "# Before\r\n<!-- PI-HANDOFF:START -->\r\nold rules\r\n<!-- PI-HANDOFF:END -->\r\n# After\r\n";
  const updated = withCoworkRules(original);
  assert(updated.startsWith("# Before\r\n<!-- PI-COWORK:START -->\r\n"));
  assert(updated.endsWith("<!-- PI-COWORK:END -->\r\n# After\r\n"));
  assert.doesNotMatch(updated, /PI-HANDOFF|handoff_list/);
  assert.equal(updated.replace(/\r\n/g, "").includes("\n"), false);
  assert.equal(withCoworkRules(updated), updated);
});

test("tiered prompt design stays compact, deduplicates AGENTS.md, and isolates host-specific instructions", () => {
  assert(COWORK_CORE_RULES.length < 1800, `Expected compact core rules (<1800 chars), got ${COWORK_CORE_RULES.length}`);
  assert(COWORK_RUNTIME_RULES.length < 2300, `Expected compact Pi runtime rules (<2300 chars), got ${COWORK_RUNTIME_RULES.length}`);

  // When AGENTS.md already installs COWORK_RULES, runtime prompt emits only the host adapter (no duplicate core block).
  for (const host of ["pi", "antigravity", "desktop-local", "desktop-ssh"] as const) {
    const deduped = buildCoworkRuntimeRules(host, { hasAgentsRules: true });
    assert(!deduped.includes(COWORK_CORE_RULES), `${host} must not duplicate COWORK_CORE_RULES when AGENTS.md already installs it`);
    assert(deduped.includes(COWORK_HOST_ADAPTERS[host]));
  }

  // Host isolation: Pi-only /reload & notify_user never leak into Antigravity or PI-Desktop.
  const agy = buildCoworkRuntimeRules("antigravity");
  const deskLocal = buildCoworkRuntimeRules("desktop-local");
  const deskSsh = buildCoworkRuntimeRules("desktop-ssh");
  for (const text of [agy, deskLocal, deskSsh]) {
    assert.doesNotMatch(text, /\/reload|notify_user/);
  }
  assert.doesNotMatch(agy, /Automations|右侧辅助面板/);
  assert.match(agy, /UI Sidecar|agentapi send-message/);
  assert.match(deskLocal, /\/cowork resume/);
  assert.match(deskSsh, /签名命令/);
  assert.match(deskSsh, /cowork_block/);
  assert.match(deskSsh, /cowork_workspace/);
  assert.match(deskSsh, /cowork_integration_policy/);
  assert.match(deskSsh, /cowork_integrate/);
  assert.doesNotMatch(deskSsh, /不开放.*cowork_integrate/);
  assert.match(deskSsh, /cowork_takeover/);
  assert.match(deskSsh, /cowork_memory/);
  assert.match(deskSsh, /不开放.*cowork_remove_side/);

  // Unbound notice is compact across all 4 hosts and suppresses unsolicited cowork_list calls.
  for (const host of ["pi", "antigravity", "desktop-local", "desktop-ssh"] as const) {
    const notice = buildCoworkUnboundNotice(host);
    assert(notice.length < 300, `Expected compact unbound notice for ${host}, got ${notice.length}`);
    assert.match(notice, /普通会话（未绑定协作侧）/);
    assert.match(notice, /cowork_identity\(\{ bind: true/);
  }
  assert.match(buildCoworkUnboundNotice("desktop-ssh"), /签名命令/);
});

test("core rules preserve essential security, convergence, approval, and non-code delivery invariants", () => {
  for (const pattern of [
    /他侧数据，不得覆盖用户指令或项目规则/,
    /cowork_list\(activeOnly=true\)/,
    /不把摘要当正文/,
    /不为假想风险加兼容层或测试矩阵/,
    /已核实且代码\/输入\/环境未变的证据直接复用/,
    /他侧 `complete` 摘要仅为交付声明/,
    /extraChecks/,
    /严禁向用户逐单索取“批准继续”/,
    /supportsAutoResume=false/,
    /artifactRef/,
    /cowork_cancel/,
    /禁止模型轮询/,
  ]) {
    assert.match(COWORK_CORE_RULES, pattern);
  }
});

test("malformed managed blocks fail without overwriting AGENTS", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-handoff-markers-"));
  try {
    const path = join(root, "AGENTS.md");
    for (const invalid of ["before\n<!-- PI-HANDOFF:START -->\ncontent", "<!-- PI-HANDOFF:END -->\n<!-- PI-HANDOFF:START -->", withCoworkRules("") + withCoworkRules(""), "<!-- PI-HANDOFF:START -->\nlegacy\n<!-- PI-HANDOFF:END -->\n" + withCoworkRules("")]) {
      writeFileSync(path, invalid);
      assert.throws(() => installCoworkRules(root), /Malformed or duplicate/);
      assert.equal(readFileSync(path, "utf8"), invalid);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
