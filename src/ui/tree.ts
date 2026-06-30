import * as vscode from "vscode";
import { PodContext } from "../diagnose/types";
import { ScanResult } from "../scan";

export class PodItem extends vscode.TreeItem {
  constructor(
    public readonly ctx: PodContext,
    failureClass: string,
    severity: string,
  ) {
    super(ctx.name, vscode.TreeItemCollapsibleState.None);
    this.description = failureClass;
    this.tooltip = `${ctx.namespace}/${ctx.name} — ${failureClass}`;
    this.iconPath = new vscode.ThemeIcon(
      severity === "error" ? "error" : "warning",
      new vscode.ThemeColor(severity === "error" ? "errorForeground" : "list.warningForeground"),
    );
    this.command = {
      command: "podDoctor.diagnose",
      title: "Diagnose",
      arguments: [ctx],
    };
  }
}

export class UnhealthyPodsProvider implements vscode.TreeDataProvider<vscode.TreeItem> {
  private _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._onDidChange.event;
  private result: ScanResult | undefined;

  /** Feed in the latest scan and refresh the view. */
  setResult(result: ScanResult): void {
    this.result = result;
    this._onDidChange.fire();
  }

  getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(): vscode.TreeItem[] {
    const r = this.result;
    if (!r) return [info("Scanning…")];

    // A clickable header showing what's being scanned — and the obvious place to
    // change the namespace (or switch to all namespaces). Shown whenever we know
    // the scope; on a no-kubeconfig error there's nothing to scope yet.
    const head = r.context ? [scopeItem(r)] : [];

    if (r.error) return [...head, info(r.error)];
    if (r.pods.length === 0) {
      return [...head, info(`No unhealthy pods in "${r.namespace}" 🎉`)];
    }
    return [...head, ...r.pods.map((p) => new PodItem(p.ctx, p.primary.failureClass, p.primary.severity))];
  }
}

/** Top-of-view row showing the current scope; clicking it opens the picker. */
function scopeItem(r: ScanResult): vscode.TreeItem {
  const item = new vscode.TreeItem(`Namespace: ${r.namespace ?? "?"}`, vscode.TreeItemCollapsibleState.None);
  item.description = `context: ${r.context ?? "?"}`;
  item.iconPath = new vscode.ThemeIcon("filter");
  item.tooltip = "Click to change namespace (or scan all namespaces)";
  item.command = { command: "podDoctor.selectNamespace", title: "Select Namespace" };
  return item;
}

function info(text: string): vscode.TreeItem {
  const item = new vscode.TreeItem(text, vscode.TreeItemCollapsibleState.None);
  item.iconPath = new vscode.ThemeIcon("info");
  return item;
}
