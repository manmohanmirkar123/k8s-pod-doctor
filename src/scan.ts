import type { CoreV1Event } from "@kubernetes/client-node";
import { ClusterClient } from "./k8s/client";
import { toPodContext } from "./k8s/collect";
import { diagnose, isUnhealthy } from "./diagnose/engine";
import { Diagnosis, PodContext } from "./diagnose/types";

export interface ScannedPod {
  ctx: PodContext;
  primary: Diagnosis; // the first/top diagnosis, for the tree label + status bar
}

export interface ScanResult {
  context?: string;
  namespace?: string;
  pods: ScannedPod[];
  error?: string;
}

/** Sentinel for "scan every namespace" in {@link ScanOptions.namespace}. */
export const ALL_NAMESPACES = "__all__";

export interface ScanOptions {
  /** Context to scan; falls back to the kubeconfig's current context. */
  context?: string;
  /** A namespace, {@link ALL_NAMESPACES}, or undefined for the context default. */
  namespace?: string;
}

/**
 * One place that talks to the cluster: list pods in the selected namespace (or
 * all namespaces), normalize them, keep the unhealthy ones, and attach their
 * primary diagnosis. Both the status bar and the tree view consume this, so a
 * scan happens once.
 */
export async function scanUnhealthy(opts: ScanOptions = {}): Promise<ScanResult> {
  let client: ClusterClient;
  try {
    client = new ClusterClient(opts.context);
  } catch (e) {
    return { pods: [], error: `No kubeconfig found: ${msg(e)}` };
  }

  const context = client.contextName();
  const allNamespaces = opts.namespace === ALL_NAMESPACES;
  const namespace = allNamespaces ? "all namespaces" : opts.namespace ?? client.currentNamespace();

  let rawPods;
  try {
    rawPods = allNamespaces ? await client.listAllPods() : await client.listPods(namespace);
  } catch (e) {
    return { context, namespace, pods: [], error: `Couldn't reach cluster: ${msg(e)}` };
  }

  const pods: ScannedPod[] = [];
  for (const pod of rawPods) {
    const podName = pod.metadata?.name;
    const podNs = pod.metadata?.namespace ?? namespace;
    if (!podName) continue;
    let events: CoreV1Event[];
    try {
      events = await client.podEvents(podNs, podName);
    } catch {
      events = [];
    }
    const ctx = toPodContext(pod, events);
    if (!isUnhealthy(ctx)) continue;
    pods.push({ ctx, primary: diagnose(ctx)[0] });
  }

  return { context, namespace, pods };
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
