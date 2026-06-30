import * as k8s from "@kubernetes/client-node";
import {
  ContainerSpecInfo,
  ContainerStatusInfo,
  EventInfo,
  PodContext,
} from "../diagnose/types";

/**
 * Normalize a raw V1Pod (+ its events) into the engine's PodContext.
 * Logs are attached separately/lazily because fetching them is a network call.
 */
export function toPodContext(pod: k8s.V1Pod, events: k8s.CoreV1Event[]): PodContext {
  const name = pod.metadata?.name ?? "<unknown>";
  const namespace = pod.metadata?.namespace ?? "default";
  const phase = pod.status?.phase ?? "Unknown";
  const reason = pod.status?.reason ?? undefined;
  const message = pod.status?.message ?? undefined;
  const scheduled = !!pod.spec?.nodeName;

  // Init containers run (and can fail) before regular ones, so list them first.
  const containers = [
    ...(pod.status?.initContainerStatuses ?? []).map((cs) => toContainerStatus(cs, true)),
    ...(pod.status?.containerStatuses ?? []).map((cs) => toContainerStatus(cs, false)),
  ];
  const spec = [
    ...(pod.spec?.initContainers ?? []).map((c) => toContainerSpec(c, pod, true)),
    ...(pod.spec?.containers ?? []).map((c) => toContainerSpec(c, pod, false)),
  ];
  const evts: EventInfo[] = events.map((e) => ({
    type: e.type ?? "Normal",
    reason: e.reason ?? "",
    message: e.message ?? "",
    count: e.count,
  }));

  return { name, namespace, phase, reason, message, scheduled, containers, spec, events: evts };
}

function toContainerStatus(cs: k8s.V1ContainerStatus, init: boolean): ContainerStatusInfo {
  const out: ContainerStatusInfo = {
    name: cs.name,
    init,
    ready: cs.ready ?? false,
    restartCount: cs.restartCount ?? 0,
    state: "unknown",
  };
  const st = cs.state;
  if (st?.waiting) {
    out.state = "waiting";
    out.reason = st.waiting.reason ?? undefined;
    out.message = st.waiting.message ?? undefined;
    // For crash loops the exit code lives on the *previous* termination.
    const lastTerm = cs.lastState?.terminated;
    if (lastTerm) {
      out.exitCode = lastTerm.exitCode;
      out.signal = lastTerm.signal ?? undefined;
      out.lastTerminatedReason = lastTerm.reason ?? undefined;
      out.lastTerminatedMessage = lastTerm.message ?? undefined;
      if (!out.reason && lastTerm.reason) out.reason = lastTerm.reason;
    }
  } else if (st?.terminated) {
    out.state = "terminated";
    out.reason = st.terminated.reason ?? undefined;
    out.message = st.terminated.message ?? undefined;
    out.exitCode = st.terminated.exitCode;
    out.signal = st.terminated.signal ?? undefined;
  } else if (st?.running) {
    out.state = "running";
  }
  return out;
}

function toContainerSpec(c: k8s.V1Container, pod: k8s.V1Pod, init: boolean): ContainerSpecInfo {
  const secrets = new Set<string>();
  const configMaps = new Set<string>();

  for (const ef of c.envFrom ?? []) {
    if (ef.secretRef?.name) secrets.add(ef.secretRef.name);
    if (ef.configMapRef?.name) configMaps.add(ef.configMapRef.name);
  }
  for (const e of c.env ?? []) {
    const s = e.valueFrom?.secretKeyRef?.name;
    const cm = e.valueFrom?.configMapKeyRef?.name;
    if (s) secrets.add(s);
    if (cm) configMaps.add(cm);
  }
  // Pod-level volumes can also reference Secrets/ConfigMaps the container mounts.
  for (const v of pod.spec?.volumes ?? []) {
    if (v.secret?.secretName) secrets.add(v.secret.secretName);
    if (v.configMap?.name) configMaps.add(v.configMap.name);
  }

  const memLimit = c.resources?.limits?.["memory"];
  return {
    name: c.name,
    init,
    image: c.image ?? "<none>",
    hasMemoryLimit: memLimit !== undefined,
    memoryLimit: memLimit,
    referencedSecrets: [...secrets],
    referencedConfigMaps: [...configMaps],
    hasReadinessProbe: c.readinessProbe !== undefined,
    hasLivenessProbe: c.livenessProbe !== undefined,
  };
}

/** Name of the container most likely responsible for a crash loop. */
export function crashingContainer(ctx: PodContext): string | undefined {
  const c = ctx.containers.find((x) => x.reason === "CrashLoopBackOff");
  return c?.name;
}

/** A container that terminated with a non-zero exit and whose current logs help. */
export function erroredContainer(ctx: PodContext): string | undefined {
  const c = ctx.containers.find((x) => x.state === "terminated" && (x.exitCode ?? 0) !== 0);
  return c?.name;
}
