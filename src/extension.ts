import * as vscode from "vscode";
import { ClusterClient } from "./k8s/client";
import { crashingContainer, erroredContainer } from "./k8s/collect";
import { diagnose } from "./diagnose/engine";
import { PodContext } from "./diagnose/types";
import { ALL_NAMESPACES, ScanOptions, ScanResult, ScannedPod, scanUnhealthy } from "./scan";
import { UnhealthyPodsProvider } from "./ui/tree";
import { PodReport, onReportAction, podKey, showReport } from "./ui/panel";

const CONTEXT_KEY = "podDoctor.context";
const NAMESPACE_KEY = "podDoctor.namespace";
const ALL_NAMESPACES_LABEL = "All namespaces";

export function activate(context: vscode.ExtensionContext): void {
  const provider = new UnhealthyPodsProvider();
  const state = context.workspaceState;

  /** The persisted context/namespace selection (empty = follow kubeconfig). */
  function selection(): ScanOptions {
    return {
      context: state.get<string>(CONTEXT_KEY) || undefined,
      namespace: state.get<string>(NAMESPACE_KEY) || undefined,
    };
  }

  // Clickable status-bar item — always visible, opens the report on click.
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  status.command = "podDoctor.report";
  status.text = "$(pulse) Pod Doctor";
  status.tooltip = "Click to open Pod Doctor";
  status.show();

  function updateStatus(result: ScanResult): void {
    if (result.error) {
      status.text = "$(warning) Pod Doctor";
      status.tooltip = result.error;
      status.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
    } else if (result.pods.length === 0) {
      status.text = "$(check) Pods OK";
      status.tooltip = `No unhealthy pods in "${result.namespace}" (${result.context})`;
      status.backgroundColor = undefined;
    } else {
      const n = result.pods.length;
      status.text = `$(error) ${n} unhealthy pod${n === 1 ? "" : "s"}`;
      status.tooltip = `${n} unhealthy pod${n === 1 ? "" : "s"} in "${result.namespace}" (${result.context}) — click to view`;
      status.backgroundColor = new vscode.ThemeColor("statusBarItem.errorBackground");
    }
  }

  async function refreshAll(): Promise<ScanResult> {
    status.text = "$(sync~spin) Pod Doctor";
    const result = await scanUnhealthy(selection());
    provider.setResult(result);
    updateStatus(result);
    return result;
  }

  // Scan, enrich crash-loopers with logs, and render everything on one page.
  // `focus` (a "namespace/name" key) auto-expands that pod's section.
  async function openReport(focus?: string): Promise<void> {
    const result = await refreshAll();
    const ctxName = selection().context;
    const reports = await Promise.all(result.pods.map((p) => buildReport(p, ctxName)));
    showReport(result, reports, focus);
  }

  // Pick which kube-context to scan. Changing context clears the namespace
  // selection so it falls back to the new context's default.
  async function selectContext(): Promise<void> {
    let contexts: string[];
    try {
      contexts = new ClusterClient().contexts();
    } catch (e) {
      void vscode.window.showErrorMessage(`Pod Doctor: couldn't read kubeconfig — ${asMsg(e)}`);
      return;
    }
    if (contexts.length === 0) {
      void vscode.window.showWarningMessage("Pod Doctor: no contexts found in kubeconfig.");
      return;
    }
    const current = selection().context;
    const items: vscode.QuickPickItem[] = contexts.map((c) => ({
      label: c,
      description: c === current ? "current" : undefined,
    }));
    const pick = await vscode.window.showQuickPick(items, { placeHolder: "Select kube-context to scan" });
    if (!pick) return;
    await state.update(CONTEXT_KEY, pick.label);
    await state.update(NAMESPACE_KEY, undefined);
    await openReport();
  }

  // Pick a namespace to scan (or all namespaces).
  async function selectNamespace(): Promise<void> {
    let namespaces: string[] = [];
    try {
      namespaces = await new ClusterClient(selection().context).namespaces();
    } catch {
      // No list permission (or RBAC-scoped token) — the picker still offers
      // "All namespaces" and a "type one manually" escape hatch below.
    }
    const current = selection().namespace;
    const ENTER_MANUALLY = "$(edit) Enter a namespace name…";
    const items: vscode.QuickPickItem[] = [
      { label: ALL_NAMESPACES_LABEL, description: current === ALL_NAMESPACES ? "current" : undefined },
      ...namespaces.map((n) => ({ label: n, description: n === current ? "current" : undefined })),
    ];
    // When we couldn't list namespaces, give the user a way to name one.
    if (namespaces.length === 0) items.push({ label: ENTER_MANUALLY });

    const pick = await vscode.window.showQuickPick(items, { placeHolder: "Select namespace to scan" });
    if (!pick) return;

    let chosen: string;
    if (pick.label === ALL_NAMESPACES_LABEL) {
      chosen = ALL_NAMESPACES;
    } else if (pick.label === ENTER_MANUALLY) {
      const typed = await vscode.window.showInputBox({
        placeHolder: "Namespace to scan (leave blank for all namespaces)",
        prompt: "Couldn't list namespaces; enter one manually.",
      });
      if (typed === undefined) return;
      chosen = typed.trim() || ALL_NAMESPACES;
    } else {
      chosen = pick.label;
    }
    await state.update(NAMESPACE_KEY, chosen);
    await openReport();
  }

  context.subscriptions.push(
    status,
    vscode.window.registerTreeDataProvider("podDoctor.unhealthyPods", provider),
    vscode.commands.registerCommand("podDoctor.refresh", () => openReport()),
    vscode.commands.registerCommand("podDoctor.report", () => openReport()),
    vscode.commands.registerCommand("podDoctor.selectContext", selectContext),
    vscode.commands.registerCommand("podDoctor.selectNamespace", selectNamespace),
    vscode.commands.registerCommand("podDoctor.show", async () => {
      await vscode.commands.executeCommand("podDoctor.unhealthyPods.focus");
      await openReport();
    }),
    // Clicking a pod in the tree opens the report with that pod expanded.
    vscode.commands.registerCommand("podDoctor.diagnose", (ctx: PodContext) =>
      openReport(podKey(ctx)),
    ),
  );

  // The report's toolbar buttons (Namespace / Context / Refresh) post back here.
  onReportAction((action) => {
    if (action === "selectNamespace") void selectNamespace();
    else if (action === "selectContext") void selectContext();
    else void openReport();
  });

  // Populate the status bar on startup without waiting for the view to open.
  void refreshAll();
}

/** Build a single pod's full report, pulling previous logs for crash loops. */
async function buildReport(p: ScannedPod, contextName?: string): Promise<PodReport> {
  const ctx = await enrichLogs(p.ctx, contextName);
  return { ctx, diagnoses: diagnose(ctx) };
}

/**
 * Attach container logs where they help: the *previous* instance's logs for a
 * crash loop, or the current logs of a container that exited with an error.
 */
async function enrichLogs(ctx: PodContext, contextName?: string): Promise<PodContext> {
  const crashing = crashingContainer(ctx);
  const errored = crashing ? undefined : erroredContainer(ctx);
  if ((!crashing && !errored) || ctx.previousLogs || ctx.currentLogs) return ctx;
  try {
    const client = new ClusterClient(contextName);
    if (crashing) {
      const previousLogs = await client.logs(ctx.namespace, ctx.name, crashing, {
        previous: true,
        tailLines: 50,
      });
      return { ...ctx, previousLogs };
    }
    const currentLogs = await client.logs(ctx.namespace, ctx.name, errored!, { tailLines: 50 });
    return { ...ctx, currentLogs };
  } catch {
    // Logs are a nice-to-have; the rules still work without them.
    return ctx;
  }
}

function asMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function deactivate(): void {
  /* nothing to clean up */
}
