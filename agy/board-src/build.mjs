import { build } from "esbuild";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const srcDir = import.meta.dirname;
const outHtml = join(dirname(srcDir), "board.html");
const outSidecarHtml = join(dirname(srcDir), "board-sidecar.html");

const bundled = await build({
  entryPoints: [join(srcDir, "app.ts")],
  bundle: true,
  format: "esm",
  target: "es2022",
  minify: true,
  write: false,
});

const js = bundled.outputFiles[0].text.replace(/<\/script>/gi, "<\\/script>");

const css = `
:root {
  color-scheme: light dark;
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  height: 100%;
  background: var(--color-background-primary, var(--background, #0f172a));
  color: var(--color-text-primary, var(--foreground, #e2e8f0));
  font-family: var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  font-size: 13px;
  line-height: 1.45;
}
button, input, select {
  font: inherit;
  color: inherit;
}
.shell {
  display: flex;
  flex-direction: column;
  height: 100vh;
  overflow: hidden;
}
.topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  background: var(--color-background-secondary, #1e293b);
  border-bottom: 1px solid var(--color-border-primary, #334155);
}
.brand {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.brand-dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: #38bdf8;
  flex-shrink: 0;
}
.brand-title {
  font-weight: 700;
  font-size: 14px;
  white-space: nowrap;
}
.brand-meta {
  font-size: 11px;
  color: var(--color-text-secondary, #94a3b8);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.btn {
  border: 1px solid var(--color-border-primary, #475569);
  background: var(--color-background-primary, #0f172a);
  color: var(--color-text-primary, #e2e8f0);
  border-radius: 6px;
  padding: 4px 9px;
  font-size: 12px;
  cursor: pointer;
  transition: opacity 0.15s, border-color 0.15s;
}
.btn:hover:not(:disabled) { border-color: #38bdf8; }
.btn:disabled { opacity: 0.45; cursor: default; }
.btn-primary {
  background: #0284c7;
  border-color: #0284c7;
  color: #fff;
}
.btn-danger {
  background: transparent;
  border-color: #ef4444;
  color: #f87171;
}
.btn-active {
  background: rgba(56, 189, 248, 0.16);
  border-color: #38bdf8;
  color: #38bdf8;
}
.tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 6px 12px 0;
  background: var(--color-background-secondary, #1e293b);
  border-bottom: 1px solid var(--color-border-primary, #334155);
}
.tab {
  border: none;
  background: transparent;
  padding: 7px 11px;
  font-size: 12px;
  font-weight: 600;
  color: var(--color-text-secondary, #94a3b8);
  border-bottom: 2px solid transparent;
  cursor: pointer;
}
.tab.active {
  color: var(--color-text-primary, #f8fafc);
  border-bottom-color: #38bdf8;
}
.subbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--color-border-primary, #334155);
  background: var(--color-background-primary, #0f172a);
}
.input, .select {
  border: 1px solid var(--color-border-primary, #475569);
  background: var(--color-background-secondary, #1e293b);
  border-radius: 6px;
  padding: 4px 8px;
  font-size: 12px;
}
.input { min-width: 140px; flex: 1; }
.content {
  flex: 1;
  overflow-y: auto;
  padding: 10px 12px 18px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.banner {
  border-radius: 8px;
  padding: 8px 10px;
  font-size: 12px;
  border: 1px solid var(--color-border-warning, #f59e0b);
  background: var(--color-background-warning, rgba(245, 158, 11, 0.14));
}
.banner-info {
  border-color: var(--color-border-info, #38bdf8);
  background: var(--color-background-info, rgba(56, 189, 248, 0.12));
}
.banner-danger {
  border-color: var(--color-border-danger, #ef4444);
  background: var(--color-background-danger, rgba(239, 68, 68, 0.14));
}
.card {
  border: 1px solid var(--color-border-primary, #334155);
  background: var(--color-background-secondary, #1e293b);
  border-radius: 8px;
  padding: 9px 11px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.card.clickable { cursor: pointer; }
.card.clickable:hover { border-color: #38bdf8; }
.card.closed { opacity: 0.68; }
.card.closed .title-text { text-decoration: line-through; }
.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.badges {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}
.pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  border: 1px solid var(--color-border-primary, #475569);
  background: var(--color-background-primary, #0f172a);
}
.pill-p0 { border-color: #ef4444; color: #f87171; }
.pill-p1 { border-color: #f59e0b; color: #fbbf24; }
.pill-p2 { border-color: #38bdf8; color: #38bdf8; }
.pill-p3 { border-color: #64748b; color: #94a3b8; }
.pill-ok { border-color: #22c55e; color: #4ade80; }
.pill-warn { border-color: #f59e0b; color: #fbbf24; }
.pill-err { border-color: #ef4444; color: #f87171; }
.pill-desk { border-color: #a78bfa; color: #c4b5fd; }
.muted {
  color: var(--color-text-secondary, #94a3b8);
  font-size: 11px;
}
.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
}
.title-text {
  font-weight: 600;
  font-size: 13px;
}
.conv-title {
  font-size: 12px;
  font-weight: 500;
  color: var(--color-text-primary, #e2e8f0);
}
.rename-row {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 2px;
}
.pre {
  white-space: pre-wrap;
  word-break: break-word;
  background: var(--color-background-primary, #0f172a);
  border: 1px solid var(--color-border-primary, #334155);
  border-radius: 6px;
  padding: 8px;
  margin: 0;
  font-size: 12px;
}
.checklist {
  list-style: none;
  padding: 0;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.timeline {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.event-item {
  border-left: 2px solid #38bdf8;
  padding-left: 8px;
  font-size: 11px;
}
.empty {
  text-align: center;
  padding: 28px 12px;
  color: var(--color-text-secondary, #94a3b8);
}
.mem-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.mem-card {
  border: 1px solid var(--color-border-primary, #334155);
  border-radius: 8px;
  padding: 10px 12px;
  background: var(--color-background-secondary, #1e293b);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.mem-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.mem-provider-title {
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--color-text-secondary, #94a3b8);
  padding-bottom: 4px;
  border-bottom: 1px solid var(--color-border-primary, #334155);
}
.mem-model-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: var(--color-background-primary, #0f172a);
}
.mem-model-item.selected-primary {
  border-color: #38bdf8;
  background: rgba(56, 189, 248, 0.09);
}
.mem-model-item.selected-fallback {
  border-color: #a78bfa;
  background: rgba(167, 139, 250, 0.09);
}
.mem-model-item.unsupported {
  opacity: 0.55;
}
.mem-model-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 180px;
}
.mem-model-ref {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  word-break: break-all;
}
.mem-model-sub {
  font-size: 11px;
  color: var(--color-text-secondary, #94a3b8);
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.mem-pill {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid var(--color-border-primary, #475569);
  color: var(--color-text-secondary, #cbd5e1);
}
.mem-pill.primary { border-color: #38bdf8; color: #38bdf8; }
.mem-pill.fallback { border-color: #a78bfa; color: #c4b5fd; }
.mem-pill.default { border-color: #34d399; color: #6ee7b7; }
.mem-pill.warn { border-color: #f59e0b; color: #fbbf24; }
.mem-form-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
  gap: 8px;
}
.mem-field {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 11px;
  color: var(--color-text-secondary, #94a3b8);
}
.mem-field input {
  border: 1px solid var(--color-border-primary, #475569);
  background: var(--color-background-primary, #0f172a);
  color: var(--color-text-primary, #e2e8f0);
  border-radius: 6px;
  padding: 4px 8px;
  font-size: 12px;
}
.mem-meter {
  height: 6px;
  border-radius: 999px;
  background: var(--color-background-primary, #0f172a);
  overflow: hidden;
  border: 1px solid var(--color-border-primary, #334155);
}
.mem-meter > span {
  display: block;
  height: 100%;
  background: linear-gradient(90deg, #38bdf8, #818cf8);
}
.mem-path {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  color: var(--color-text-secondary, #94a3b8);
  word-break: break-all;
}
`;

const renderHtml = (withPreload) => `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Pi CoWork Board</title>${withPreload ? '\n  <script src="/preload.js"></script>' : ""}
  <style>${css}</style>
</head>
<body>
  <div id="root" class="shell"><div class="empty">正在连接 Pi CoWork…</div></div>
  <script type="module">${js}</script>
</body>
</html>
`;

const html = renderHtml(false);
const sidecarHtml = renderHtml(true);
writeFileSync(outHtml, html, "utf8");
writeFileSync(outSidecarHtml, sidecarHtml, "utf8");
console.log(JSON.stringify({
  ok: true,
  outHtml,
  bytes: Buffer.byteLength(html, "utf8"),
  outSidecarHtml,
  sidecarBytes: Buffer.byteLength(sidecarHtml, "utf8"),
}));
