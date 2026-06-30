import * as k8s from "@kubernetes/client-node";

/**
 * Thin wrapper over the Kubernetes client. Loads the user's existing kubeconfig
 * (same context as their kubectl) — no credentials are stored by the extension.
 */
export class ClusterClient {
  private kc: k8s.KubeConfig;
  private core: k8s.CoreV1Api;

  /** Optionally pin a specific context instead of the kubeconfig's current one. */
  constructor(contextName?: string) {
    this.kc = new k8s.KubeConfig();
    this.kc.loadFromDefault();
    if (contextName) this.kc.setCurrentContext(contextName);
    this.core = this.kc.makeApiClient(k8s.CoreV1Api);
  }

  contextName(): string {
    return this.kc.getCurrentContext();
  }

  /** All context names defined in the user's kubeconfig. */
  contexts(): string[] {
    return this.kc.getContexts().map((c) => c.name);
  }

  /** Namespace from the current context, defaulting to "default". */
  currentNamespace(): string {
    const ctx = this.kc.getContextObject(this.kc.getCurrentContext());
    return ctx?.namespace || "default";
  }

  /** Namespaces visible in the cluster (requires list permission). */
  async namespaces(): Promise<string[]> {
    const res = await this.core.listNamespace();
    return res.body.items
      .map((n) => n.metadata?.name)
      .filter((n): n is string => !!n)
      .sort();
  }

  async listPods(namespace: string): Promise<k8s.V1Pod[]> {
    const res = await this.core.listNamespacedPod(namespace);
    return res.body.items;
  }

  async listAllPods(): Promise<k8s.V1Pod[]> {
    const res = await this.core.listPodForAllNamespaces();
    return res.body.items;
  }

  /** Events whose involvedObject is this pod, newest first. */
  async podEvents(namespace: string, podName: string): Promise<k8s.CoreV1Event[]> {
    const res = await this.core.listNamespacedEvent(
      namespace,
      undefined, // pretty
      undefined, // allowWatchBookmarks
      undefined, // _continue
      `involvedObject.name=${podName}`, // fieldSelector
    );
    return res.body.items.sort((a, b) => ts(b) - ts(a));
  }

  /** Tail of a container's logs. `previous: true` reads the last crashed instance. */
  async logs(
    namespace: string,
    podName: string,
    container: string,
    opts: { previous?: boolean; tailLines?: number } = {},
  ): Promise<string | undefined> {
    try {
      const res = await this.core.readNamespacedPodLog(
        podName,
        namespace,
        container,
        false, // follow
        false, // insecureSkipTLSVerifyBackend
        undefined, // limitBytes
        undefined, // pretty
        opts.previous ?? false,
        undefined, // sinceSeconds
        opts.tailLines ?? 50,
      );
      return typeof res.body === "string" ? res.body : String(res.body ?? "");
    } catch {
      // No previous container, container not created yet, etc. — not fatal.
      return undefined;
    }
  }
}

function ts(e: k8s.CoreV1Event): number {
  const t = e.lastTimestamp || e.eventTime || e.metadata?.creationTimestamp;
  return t ? new Date(t as unknown as string).getTime() : 0;
}
