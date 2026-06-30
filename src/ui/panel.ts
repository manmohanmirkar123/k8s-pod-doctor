import * as vscode from "vscode";
import { Diagnosis, PodContext } from "../diagnose/types";
import { ScanResult } from "../scan";

/** One pod plus every diagnosis the engine produced for it. */
export interface PodReport {
  ctx: PodContext;
  diagnoses: Diagnosis[];
}

/** Stable identifier for a pod, used to match the focused/expanded section. */
export function podKey(ctx: Pick<PodContext, "namespace" | "name">): string {
  return `${ctx.namespace}/${ctx.name}`;
}

/** Toolbar buttons the report can ask the extension to handle. */
export type ReportAction = "refresh" | "selectNamespace" | "selectContext";

let panel: vscode.WebviewPanel | undefined;
let actionHandler: ((action: ReportAction) => void) | undefined;

/** Wire the report's toolbar buttons to the extension's command handlers. */
export function onReportAction(handler: (action: ReportAction) => void): void {
  actionHandler = handler;
}

/** The single shared webview — both the report and per-pod views render into it. */
function ensurePanel(): vscode.WebviewPanel {
  if (!panel) {
    panel = vscode.window.createWebviewPanel(
      "podDoctor.diagnosis",
      "Pod Doctor",
      vscode.ViewColumn.Beside,
      // Scripts are enabled to scroll the focused pod into view and to relay
      // toolbar clicks; the page is otherwise locked down by a strict CSP.
      { enableScripts: true },
    );
    panel.webview.onDidReceiveMessage((m: { action?: ReportAction }) => {
      if (m?.action) actionHandler?.(m.action);
    });
    panel.onDidDispose(() => (panel = undefined));
  }
  return panel;
}

/**
 * Single consolidated page listing every unhealthy pod and its diagnoses.
 * When `focus` (a pod key) is given, that pod's section starts expanded.
 */
export function showReport(result: ScanResult, reports: PodReport[], focus?: string): void {
  const p = ensurePanel();
  p.title = "Pod Doctor — Report";
  p.webview.html = page(renderReport(result, reports, focus), focus);
  p.reveal(vscode.ViewColumn.Beside, true);
}

/** Clickable Namespace / Context / Refresh controls at the top of the report. */
function renderToolbar(result: ScanResult): string {
  const ns = esc(result.namespace ?? "—");
  const ctx = esc(result.context ?? "—");
  return `<div class="toolbar">
    <button data-action="selectNamespace" title="Change namespace, or scan all namespaces">📁 Namespace: ${ns} ▾</button>
    <button data-action="selectContext" title="Change kube-context">🖧 Context: ${ctx} ▾</button>
    <button data-action="refresh" title="Re-scan now">↻ Refresh</button>
  </div>
  <p class="nshint">Tip: click <b>Namespace ▾</b> to scan a specific namespace or all namespaces.</p>`;
}

function renderReport(result: ScanResult, reports: PodReport[], focus?: string): string {
  const loc = `context: ${esc(result.context ?? "?")} · namespace: ${esc(result.namespace ?? "?")}`;
  const toolbar = renderToolbar(result);

  if (result.error) {
    return `${toolbar}<h1>Pod Doctor</h1><div class="sub">${loc}</div>
      <div class="card"><p class="root">${esc(result.error)}</p></div>`;
  }
  if (reports.length === 0) {
    return `${toolbar}<h1>Pod Doctor</h1><div class="sub">${loc}</div>
      <p>No unhealthy pods 🎉</p>`;
  }

  // Headline tally by failure class, e.g. "2 CrashLoopBackOff · 1 OOMKilled".
  const counts = new Map<string, number>();
  for (const r of reports) {
    for (const d of r.diagnoses) counts.set(d.failureClass, (counts.get(d.failureClass) ?? 0) + 1);
  }
  const tally = [...counts.entries()].map(([k, n]) => `${n} ${esc(k)}`).join(" · ");
  const n = reports.length;

  // Each pod is a collapsed row; clicking it expands the full diagnosis.
  // <details> is native HTML, so this works with scripts disabled.
  const rows = reports.map((r) => renderPodRow(r, focus)).join("\n");

  return `${toolbar}<h1>${n} unhealthy pod${n === 1 ? "" : "s"}</h1>
    <div class="sub">${loc}</div>
    ${tally ? `<div class="tally">${tally}</div>` : ""}
    <div class="hint">Click a pod to see its diagnosis and fixes.</div>
    ${rows}`;
}

function renderPodRow(r: PodReport, focus?: string): string {
  const key = podKey(r.ctx);
  const badges = r.diagnoses
    .map((d) => `<span class="badge ${d.severity}">${esc(d.failureClass)}</span>`)
    .join("");
  const conf = r.diagnoses[0]?.confidence;
  return `<details class="pod" id="${esc(key)}"${key === focus ? " open" : ""}>
    <summary>
      <span class="name">${esc(key)}</span>
      ${badges}
      ${conf ? `<span class="conf">confidence: ${esc(conf)}</span>` : ""}
    </summary>
    <div class="body">
      <div class="sub">phase: ${esc(r.ctx.phase)}</div>
      ${r.diagnoses.map(renderDiagnosis).join("\n")}
    </div>
  </details>`;
}

function page(body: string, focus?: string): string {
  const nonce = makeNonce();
  // Relay toolbar clicks to the extension, and scroll the auto-expanded pod
  // into view. getElementById takes the literal id, so the "/" in pod keys
  // needs no escaping; the value is JSON-encoded.
  const scrollLine = focus
    ? `document.getElementById(${JSON.stringify(focus)})?.scrollIntoView({ block: "start" });`
    : "";
  const script = `<script nonce="${nonce}">
        const vscode = acquireVsCodeApi();
        for (const b of document.querySelectorAll('button[data-action]')) {
          b.addEventListener('click', () => vscode.postMessage({ action: b.getAttribute('data-action') }));
        }
        ${scrollLine}
      </script>`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy"
  content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  body { font-family: var(--vscode-font-family); padding: 0 16px 24px; line-height: 1.5; }
  .toolbar { position: sticky; top: 0; z-index: 1; display: flex; flex-wrap: wrap; gap: 8px;
    align-items: center; padding: 10px 0 8px; margin-bottom: 4px;
    background: var(--vscode-editor-background); border-bottom: 1px solid var(--vscode-panel-border); }
  .toolbar button { cursor: pointer; font-size: .85em; padding: 4px 10px; border-radius: 4px;
    border: 1px solid var(--vscode-button-border, transparent);
    color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
  .toolbar button:hover { background: var(--vscode-button-secondaryHoverBackground); }
  .nshint { color: var(--vscode-descriptionForeground); font-size: .85em; margin: 6px 0 0; }
  h1 { font-size: 1.2em; margin-bottom: 0; }
  h2 { font-size: 1.1em; margin-bottom: 0; }
  .sub { color: var(--vscode-descriptionForeground); margin-top: 2px; }
  .tally { color: var(--vscode-descriptionForeground); margin-top: 4px; }
  .hint { color: var(--vscode-descriptionForeground); font-size: .85em; margin: 12px 0 4px; }
  .pod { border: 1px solid var(--vscode-panel-border); border-radius: 6px; margin: 8px 0; }
  .pod > summary { cursor: pointer; padding: 8px 12px; list-style-position: inside; user-select: none; }
  .pod > summary:hover { background: var(--vscode-list-hoverBackground); }
  .pod[open] > summary { border-bottom: 1px solid var(--vscode-panel-border); }
  .pod .name { font-weight: 600; margin-right: 8px; }
  .pod .body { padding: 0 12px 4px; }
  .card { border: 1px solid var(--vscode-panel-border); border-radius: 6px; padding: 12px 16px; margin: 16px 0; }
  .badge { display: inline-block; padding: 1px 8px; border-radius: 10px; font-size: .8em; margin-right: 6px; }
  .error { background: var(--vscode-inputValidation-errorBackground); }
  .warning { background: var(--vscode-inputValidation-warningBackground); }
  .conf { color: var(--vscode-descriptionForeground); font-size: .85em; }
  .root { font-weight: 600; }
  pre { background: var(--vscode-textCodeBlock-background); padding: 8px 10px; border-radius: 4px; overflow-x: auto; white-space: pre-wrap; }
  code { background: var(--vscode-textCodeBlock-background); padding: 1px 4px; border-radius: 3px; }
  ul { padding-left: 18px; }
  li { margin: 6px 0; }
  a { color: var(--vscode-textLink-foreground); }
</style></head><body>
  ${body}
  ${script}
</body></html>`;
}

function makeNonce(): string {
  let s = "";
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  for (let i = 0; i < 32; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

function renderDiagnosis(d: Diagnosis): string {
  const fixes = d.fixes
    .map(
      (f) =>
        `<li>${esc(f.description)}${f.command ? `<pre>${esc(f.command)}</pre>` : ""}</li>`,
    )
    .join("");
  const refs = (d.references ?? [])
    .map((r) => `<a href="${esc(r)}">${esc(r)}</a>`)
    .join("<br>");
  return `<div class="card">
    <div>
      <span class="badge ${d.severity}">${esc(d.failureClass)}</span>
      <span class="conf">confidence: ${esc(d.confidence)}</span>
    </div>
    <h2 style="font-size:1.05em">${esc(d.title)}</h2>
    <p class="root">${esc(d.rootCause)}</p>
    <p>${esc(d.explanation).replace(/\n/g, "<br>")}</p>
    <h3 style="font-size:.95em">Suggested fixes</h3>
    <ul>${fixes}</ul>
    ${refs ? `<div class="sub">References:<br>${refs}</div>` : ""}
  </div>`;
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
