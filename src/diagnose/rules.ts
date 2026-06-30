import { ContainerStatusInfo, Diagnosis, Fix, PodContext, Rule } from "./types";
import {
  containerLabel,
  containerWithReason,
  eventWithReason,
  exitCodeHint,
  lastLines,
  startedPastCreating,
  terminatedNonZero,
} from "./helpers";

const K8S_DOCS = "https://kubernetes.io/docs/tasks/debug/debug-application/debug-pods/";

/** Case-insensitive match of the pod-level status reason. */
function podReasonIs(ctx: PodContext, reason: string): boolean {
  return (ctx.reason ?? "").toLowerCase() === reason.toLowerCase();
}

/** Capitalize the first letter — for using a container label at the start of a title. */
function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const SECURITY_PATTERN = /runasnonroot|run as root|seccomp|apparmor|selinux|privileged|not allowed to run as|forbidden:.*securitycontext/i;

/**
 * A container that failed to start specifically because of a securityContext /
 * pod-security restriction. Shared by the dedicated rule and by the guards that
 * keep config-error / run-container-error from also claiming it.
 */
function securityViolation(ctx: PodContext): { c: ContainerStatusInfo; msg: string } | undefined {
  const c = containerWithReason(
    ctx,
    "CreateContainerConfigError",
    "CreateContainerError",
    "RunContainerError",
  );
  if (!c) return undefined;
  const msg = c.lastTerminatedMessage ?? c.message ?? eventWithReason(ctx, "Failed")?.message ?? "";
  return SECURITY_PATTERN.test(msg) ? { c, msg } : undefined;
}

const RUN_ERROR_REASONS = ["RunContainerError", "ContainerCannotRun", "StartError"];

/**
 * A container that failed to *start its process* — either currently
 * (RunContainerError) or on its last termination while now backing off
 * (lastTerminatedReason === "StartError"). This lets a "bad command" pod be
 * explained as a run error even once it has cycled into CrashLoopBackOff.
 */
function startErrorContainer(ctx: PodContext): ContainerStatusInfo | undefined {
  return ctx.containers.find(
    (c) =>
      (c.reason !== undefined && RUN_ERROR_REASONS.includes(c.reason)) ||
      (c.lastTerminatedReason !== undefined && RUN_ERROR_REASONS.includes(c.lastTerminatedReason)),
  );
}

// 1. ImagePullBackOff / ErrImagePull -------------------------------------------------
const IMAGE_PULL_REASONS = [
  "ImagePullBackOff",
  "ErrImagePull",
  "InvalidImageName",
  "ErrImageNeverPull",
  "RegistryUnavailable",
  "ImageInspectError",
];

const imagePull: Rule = {
  id: "image-pull",
  matches: (ctx) => containerWithReason(ctx, ...IMAGE_PULL_REASONS) !== undefined,
  diagnose: (ctx): Diagnosis => {
    const c = containerWithReason(ctx, ...IMAGE_PULL_REASONS)!;
    const spec = ctx.spec.find((s) => s.name === c.name);
    const evt = eventWithReason(ctx, "Failed");
    const detail = evt?.message ?? c.message ?? "";
    const lower = detail.toLowerCase();

    const fixes: Fix[] = [];
    if (c.reason === "ErrImageNeverPull") {
      fixes.push({
        description:
          "imagePullPolicy is Never, so Kubernetes won't pull the image — it must already be present on the node. Either preload the image onto the node, or change imagePullPolicy to IfNotPresent/Always.",
      });
    } else if (c.reason === "InvalidImageName") {
      fixes.push({
        description:
          "The image reference is malformed. Check for typos, illegal characters, or a missing tag/registry in the image string.",
      });
    } else if (lower.includes("toomanyrequests") || lower.includes("rate limit") || lower.includes("429")) {
      fixes.push({
        description:
          "The registry is rate-limiting pulls (e.g. Docker Hub's anonymous pull limit). Authenticate with an imagePullSecret to get a higher limit, mirror the image to your own registry, or pre-pull it onto the nodes.",
      });
    } else if (lower.includes("unauthorized") || lower.includes("401") || lower.includes("forbidden")) {
      fixes.push({
        description:
          "The registry rejected the credentials. Check that the pod has a valid imagePullSecret and that it grants access to this image.",
        command: `kubectl get pod ${ctx.name} -n ${ctx.namespace} -o jsonpath='{.spec.imagePullSecrets}'`,
      });
    } else if (
      lower.includes("not found") ||
      lower.includes("manifest unknown") ||
      lower.includes("does not exist")
    ) {
      fixes.push({
        description:
          "The image or tag doesn't exist in the registry. Verify the repository name and tag are spelled correctly and that the tag was actually pushed.",
      });
    } else if (lower.includes("no such host") || lower.includes("timeout") || lower.includes("dial")) {
      fixes.push({
        description:
          "The registry host couldn't be reached. Check the registry URL and that the node has network/DNS access to it.",
      });
    } else {
      fixes.push({
        description:
          "Inspect the pull error in the events to see which step failed (auth, lookup, or download).",
      });
    }
    fixes.push({
      description: "See the exact failure message in the pod's events.",
      command: `kubectl describe pod ${ctx.name} -n ${ctx.namespace}`,
    });

    return {
      ruleId: imagePull.id,
      failureClass: "ImagePullBackOff",
      title: `Can't pull image for ${containerLabel(c)}`,
      severity: "error",
      rootCause: `Kubernetes could not pull the image${spec ? ` "${spec.image}"` : ""}.`,
      explanation:
        `The ${containerLabel(c)} never started because its image could not be pulled. ` +
        (detail ? `The registry reported: "${detail.trim()}". ` : "") +
        "Nothing appears in the application logs for this case — the failure is at the image-pull step, before the container runs.",
      fixes,
      confidence: detail || c.reason === "ErrImageNeverPull" || c.reason === "InvalidImageName" ? "high" : "medium",
      references: [K8S_DOCS],
    };
  },
};

// 2. CrashLoopBackOff ----------------------------------------------------------------
type ProbeKind = "liveness" | "startup";

/**
 * A failing liveness *or* startup probe restarting a container that otherwise
 * runs. Both surface as an "Unhealthy" event and manifest as repeated restarts
 * (often presenting as CrashLoopBackOff), but the fix differs — a startup probe
 * exists precisely to give a slow-starting app more time — so we distinguish
 * them by which probe the kubelet names in the event message. A readiness probe
 * failure also emits "Unhealthy" but doesn't restart the container, so the
 * restart-count guard keeps it out (it's handled by the readiness-probe rule).
 */
function probeRestart(ctx: PodContext): { kind: ProbeKind; message: string } | undefined {
  const evt = ctx.events.find(
    (e) => e.reason.toLowerCase() === "unhealthy" && /liveness|startup/i.test(e.message),
  );
  if (!evt) return undefined;
  // At least one restart must have happened for the probe to be the *cause* —
  // but we don't wait for a high count, so the diagnosis is labeled correctly
  // from the first restart instead of masquerading as a generic crash loop.
  if (!ctx.containers.some((c) => !c.init && c.restartCount >= 1)) return undefined;
  return { kind: /startup/i.test(evt.message) ? "startup" : "liveness", message: evt.message };
}

/** Non-init container with the most restarts (the crash-loop culprit). */
function mostRestarted(ctx: PodContext): ContainerStatusInfo | undefined {
  return ctx.containers
    .filter((c) => !c.init)
    .reduce<ContainerStatusInfo | undefined>(
      (best, c) => (c.restartCount > (best?.restartCount ?? -1) ? c : best),
      undefined,
    );
}

/** A container whose last termination was an OOM kill (incl. while backing off). */
function isOOM(ctx: PodContext): boolean {
  // A definitive OOMKilled reason always counts. Exit 137 alone is just SIGKILL,
  // which a deadline kill / eviction / node loss also produces — so don't infer
  // OOM from the bare code when the pod has one of those explanations.
  const reasonOOM = ctx.containers.some(
    (c) => c.reason === "OOMKilled" || c.lastTerminatedReason === "OOMKilled",
  );
  if (reasonOOM) return true;
  if (podReasonIs(ctx, "DeadlineExceeded") || podReasonIs(ctx, "Evicted") || podReasonIs(ctx, "NodeLost")) {
    return false;
  }
  return ctx.containers.some((c) => c.state === "terminated" && c.exitCode === 137);
}

const crashLoop: Rule = {
  id: "crash-loop",
  // Matches a container in CrashLoopBackOff, or one that's flapping on a failing
  // liveness probe (which may be momentarily Running between restarts).
  // Defers to the OOM rule when the crashes are actually OOM kills.
  matches: (ctx) =>
    (containerWithReason(ctx, "CrashLoopBackOff") !== undefined || probeRestart(ctx) !== undefined) &&
    !isOOM(ctx) &&
    startErrorContainer(ctx) === undefined,
  diagnose: (ctx): Diagnosis => {
    const c = containerWithReason(ctx, "CrashLoopBackOff") ?? mostRestarted(ctx)!;
    // The visible exit code lives on the *previous* termination of this container.
    const code = c.exitCode ?? terminatedNonZero(ctx)?.exitCode;
    const hint = exitCodeHint(code);
    const logs = lastLines(ctx.previousLogs, 20);

    // A failing liveness/startup probe restarts a perfectly-running container,
    // which looks identical to an app crash unless you spot the Unhealthy event.
    const probe = probeRestart(ctx);
    const probeFailing = probe !== undefined;

    const fixes: Fix[] = [];
    if (probe?.kind === "liveness") {
      fixes.push({
        description:
          "A failing liveness probe is restarting this container — it may be healthy but slow. Confirm the probe's path/port/command, and raise initialDelaySeconds/timeoutSeconds/failureThreshold if the app just needs more time.",
      });
    } else if (probe?.kind === "startup") {
      fixes.push({
        description:
          "A failing startup probe is killing the container before it finishes starting up. Startup probes exist to give slow-starting apps room — raise failureThreshold/periodSeconds so failureThreshold × periodSeconds comfortably exceeds the real startup time, or fix the probe's path/port/command.",
      });
    }
    if (logs) {
      fixes.push({
        description:
          "The container started and then crashed. The cause is almost always in its last logs (shown below) — look for the final error before it exited.",
      });
    } else {
      fixes.push({
        description: "Fetch the logs of the previous (crashed) container instance to see why it exited.",
        command: `kubectl logs ${ctx.name} -n ${ctx.namespace}${c.name ? ` -c ${c.name}` : ""} --previous`,
      });
    }
    if (code === 137 && !probeFailing) {
      fixes.push({
        description:
          "Exit 137 often means an OOM kill or a failing liveness/startup probe restarting the container. Check memory limits and probe settings.",
      });
    }

    return {
      ruleId: crashLoop.id,
      failureClass: "CrashLoopBackOff",
      title: probe
        ? `${cap(containerLabel(c))} is restarting on a failing ${probe.kind} probe`
        : `${cap(containerLabel(c))} is crash-looping`,
      severity: "error",
      rootCause: probe
        ? `A failing ${probe.kind} probe keeps restarting the ${containerLabel(c)}.`
        : `The ${containerLabel(c)} keeps starting and then exiting` +
          (code !== undefined ? ` (last exit code ${code})` : "") +
          ", so Kubernetes backs off and retries with increasing delay.",
      explanation:
        `"${c.name}" has restarted ${c.restartCount} time(s). ` +
        (probe ? `The kubelet reported: "${probe.message.trim()}". ` : "") +
        (hint ? hint + " " : "") +
        "Because the container does start, its own logs usually contain the real error — but you must read the *previous* instance's logs (`--previous`), since the current one may not have crashed yet." +
        (logs ? `\n\nLast log lines from the crashed container:\n${logs}` : ""),
      fixes,
      confidence: logs || hint || probeFailing ? "high" : "medium",
      references: [K8S_DOCS],
    };
  },
};

// 3. OOMKilled -----------------------------------------------------------------------
const oomKilled: Rule = {
  id: "oom-killed",
  matches: (ctx) => isOOM(ctx),
  diagnose: (ctx): Diagnosis => {
    const c =
      ctx.containers.find((x) => x.reason === "OOMKilled") ??
      ctx.containers.find((x) => x.lastTerminatedReason === "OOMKilled") ??
      ctx.containers.find((x) => x.state === "terminated" && x.exitCode === 137)!;
    const spec = ctx.spec.find((s) => s.name === c.name);
    const limit = spec?.memoryLimit;

    const fixes: Fix[] = [];
    if (spec?.hasMemoryLimit) {
      fixes.push({
        description: `Container "${c.name}" exceeded its memory limit${limit ? ` of ${limit}` : ""}. Raise the limit if the workload legitimately needs more memory, or fix the leak/excess allocation in the app.`,
        command: `kubectl set resources deployment/<deployment> -c ${c.name} --limits=memory=<new-limit>`,
      });
    } else {
      fixes.push({
        description: `Container "${c.name}" was OOM-killed but has no memory limit set — it was likely killed under node memory pressure. Set requests/limits so the scheduler can place it safely.`,
      });
    }
    fixes.push({
      description: "Confirm the kill and see memory usage over time in your metrics/monitoring.",
    });

    return {
      ruleId: oomKilled.id,
      failureClass: "OOMKilled",
      title: `${cap(containerLabel(c))} was killed for using too much memory`,
      severity: "error",
      rootCause: `The kernel OOM-killer terminated "${c.name}" because it exceeded its allowed memory.`,
      explanation:
        `"${c.name}" was OOMKilled (exit 137). This is a hard kill by the OS, so the app often has no chance to log anything — the signal is in the pod *status*, not the logs.` +
        (limit ? ` The container's memory limit is ${limit}.` : ""),
      fixes,
      confidence: "high",
      references: [
        "https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/",
      ],
    };
  },
};

// 4. Pending / Unschedulable ---------------------------------------------------------
const unschedulable: Rule = {
  id: "unschedulable",
  // Only a pod with no node assigned is genuinely unschedulable. A scheduled
  // pod may still carry a stale FailedScheduling event from a transient
  // node-not-ready window at startup — that must not match.
  matches: (ctx) =>
    !ctx.scheduled && ctx.phase === "Pending" && eventWithReason(ctx, "FailedScheduling") !== undefined,
  diagnose: (ctx): Diagnosis => {
    const evt = eventWithReason(ctx, "FailedScheduling")!;
    const msg = evt.message ?? "";
    const lower = msg.toLowerCase();

    const fixes: Fix[] = [];
    if (lower.includes("insufficient cpu") || lower.includes("insufficient memory")) {
      fixes.push({
        description:
          "No node has enough free CPU/memory for this pod's requests. Lower the pod's resource requests, free up capacity, or add nodes.",
      });
    } else if (lower.includes("taint") || lower.includes("untolerated")) {
      fixes.push({
        description:
          "Every candidate node has a taint this pod doesn't tolerate. Add a matching toleration to the pod, or remove the taint from a node.",
      });
    } else if (lower.includes("node(s) didn't match") && lower.includes("selector")) {
      fixes.push({
        description:
          "The pod's nodeSelector/affinity doesn't match any node's labels. Fix the selector or label a node to match.",
      });
    } else if (lower.includes("persistentvolumeclaim") || lower.includes("volume")) {
      fixes.push({
        description:
          "A required volume/PVC can't be bound. Check the PVC status and that a matching PersistentVolume or StorageClass exists.",
      });
    } else {
      fixes.push({
        description: "Read the scheduler's message (below) — it states exactly why each node was rejected.",
      });
    }
    fixes.push({
      description: "See the full scheduling reason.",
      command: `kubectl describe pod ${ctx.name} -n ${ctx.namespace}`,
    });

    return {
      ruleId: unschedulable.id,
      failureClass: "Unschedulable",
      title: "Pod can't be scheduled onto any node",
      severity: "error",
      rootCause: "The scheduler found no node that satisfies this pod's requirements.",
      explanation:
        "The pod is stuck in Pending because no node can run it, so no container starts and there are no logs to read. The scheduler explains why:" +
        (msg ? `\n\n"${msg.trim()}"` : ""),
      fixes,
      confidence: msg ? "high" : "medium",
      references: [
        "https://kubernetes.io/docs/concepts/scheduling-eviction/",
      ],
    };
  },
};

// 5. CreateContainerConfigError (missing Secret/ConfigMap) ---------------------------
const configError: Rule = {
  id: "config-error",
  matches: (ctx) =>
    containerWithReason(ctx, "CreateContainerConfigError", "CreateContainerError") !== undefined &&
    !securityViolation(ctx),
  diagnose: (ctx): Diagnosis => {
    const c = containerWithReason(ctx, "CreateContainerConfigError", "CreateContainerError")!;
    const spec = ctx.spec.find((s) => s.name === c.name);
    const msg = c.message ?? eventWithReason(ctx, "Failed")?.message ?? "";
    const lower = msg.toLowerCase();

    const fixes: Fix[] = [];
    let missing: string | undefined;
    if (lower.includes("secret")) {
      missing = "Secret";
      const refs = spec?.referencedSecrets ?? [];
      fixes.push({
        description:
          `A referenced Secret is missing or has the wrong key${refs.length ? ` (this container references: ${refs.join(", ")})` : ""}. Create it or fix the reference.`,
        command: `kubectl get secret -n ${ctx.namespace}`,
      });
    } else if (lower.includes("configmap")) {
      missing = "ConfigMap";
      const refs = spec?.referencedConfigMaps ?? [];
      fixes.push({
        description:
          `A referenced ConfigMap is missing or has the wrong key${refs.length ? ` (this container references: ${refs.join(", ")})` : ""}. Create it or fix the reference.`,
        command: `kubectl get configmap -n ${ctx.namespace}`,
      });
    } else {
      fixes.push({
        description:
          "The container's configuration couldn't be assembled. Check the message below for the offending Secret/ConfigMap/volume reference.",
      });
    }

    return {
      ruleId: configError.id,
      failureClass: "CreateContainerConfigError",
      title: `${cap(containerLabel(c))} can't start: configuration error`,
      severity: "error",
      rootCause: `Kubernetes couldn't build the container's runtime config${missing ? ` — a referenced ${missing} is unavailable` : ""}.`,
      explanation:
        `"${c.name}" failed before it could run because a referenced ${missing ?? "Secret/ConfigMap/volume"} couldn't be resolved. As with image errors, there are no app logs — the failure happens during container setup.` +
        (msg ? `\n\nKubelet reported: "${msg.trim()}"` : ""),
      fixes,
      confidence: missing ? "high" : "medium",
      references: [K8S_DOCS],
    };
  },
};

// 6. Evicted (node memory/disk/PID pressure) ----------------------------------------
const evicted: Rule = {
  id: "evicted",
  matches: (ctx) => podReasonIs(ctx, "Evicted"),
  diagnose: (ctx): Diagnosis => {
    const msg = ctx.message ?? "";
    const lower = msg.toLowerCase();

    const fixes: Fix[] = [];
    if (lower.includes("disk") || lower.includes("ephemeral")) {
      fixes.push({
        description:
          "The node ran low on disk/ephemeral storage and evicted this pod. Reduce the pod's disk usage, set ephemeral-storage requests/limits, or free space on the node.",
      });
    } else if (lower.includes("memory")) {
      fixes.push({
        description:
          "The node ran low on memory and evicted this pod. Set memory requests so the scheduler reserves capacity, lower usage, or add nodes.",
      });
    } else {
      fixes.push({
        description:
          "The kubelet evicted this pod under node resource pressure. The eviction message (below) states which resource ran out.",
      });
    }
    fixes.push({
      description: "Evicted pods are not rescheduled automatically — delete the leftover object once the cause is addressed.",
      command: `kubectl delete pod ${ctx.name} -n ${ctx.namespace}`,
    });

    return {
      ruleId: evicted.id,
      failureClass: "Evicted",
      title: "Pod was evicted from its node",
      severity: "error",
      rootCause: "The kubelet evicted the pod because its node came under resource pressure.",
      explanation:
        "This pod was killed and marked Evicted by the node, not by your app — so its logs won't explain it. The reason is node-level resource pressure." +
        (msg ? `\n\nKubelet reported: "${msg.trim()}"` : ""),
      fixes,
      confidence: msg ? "high" : "medium",
      references: ["https://kubernetes.io/docs/concepts/scheduling-eviction/node-pressure-eviction/"],
    };
  },
};

// 7. DeadlineExceeded (activeDeadlineSeconds for Jobs/pods) --------------------------
const deadlineExceeded: Rule = {
  id: "deadline-exceeded",
  matches: (ctx) =>
    podReasonIs(ctx, "DeadlineExceeded") ||
    containerWithReason(ctx, "DeadlineExceeded") !== undefined,
  diagnose: (ctx): Diagnosis => ({
    ruleId: deadlineExceeded.id,
    failureClass: "DeadlineExceeded",
    title: "Pod was terminated for running past its deadline",
    severity: "error",
    rootCause: "The pod ran longer than its activeDeadlineSeconds and was terminated.",
    explanation:
      "Kubernetes stopped this pod because it exceeded the deadline set in its spec (activeDeadlineSeconds), commonly on a Job. The work may simply need more time, or it may be stuck.",
    fixes: [
      {
        description:
          "Raise activeDeadlineSeconds if the workload legitimately needs longer, or investigate why it didn't finish in time.",
      },
      {
        description: "Check the controlling Job's status and the pod's last logs.",
        command: `kubectl logs ${ctx.name} -n ${ctx.namespace} --tail=100`,
      },
    ],
    confidence: "high",
    references: ["https://kubernetes.io/docs/concepts/workloads/controllers/job/"],
  }),
};

// 8. RunContainerError / ContainerCannotRun (bad command/entrypoint) -----------------
const runContainerError: Rule = {
  id: "run-container-error",
  matches: (ctx) => startErrorContainer(ctx) !== undefined && !securityViolation(ctx),
  diagnose: (ctx): Diagnosis => {
    const c = startErrorContainer(ctx)!;
    const msg = c.lastTerminatedMessage ?? c.message ?? eventWithReason(ctx, "Failed")?.message ?? "";
    const lower = msg.toLowerCase();

    const fixes: Fix[] = [];
    if (lower.includes("exec") && lower.includes("format")) {
      fixes.push({
        description:
          "\"exec format error\" means the binary doesn't match the node's architecture (e.g. an amd64 image on an arm64 node). Build/pull an image for the correct platform.",
      });
    } else if (lower.includes("no such file") || lower.includes("not found") || lower.includes("executable")) {
      fixes.push({
        description:
          "The container's command/entrypoint points at a path that doesn't exist in the image. Fix the command, args, or workingDir, or check the image actually contains that binary.",
      });
    } else if (lower.includes("permission denied")) {
      fixes.push({
        description:
          "The entrypoint isn't executable or the securityContext forbids running it. Make the binary executable or adjust the securityContext/runAsUser.",
      });
    } else {
      fixes.push({
        description:
          "The container was created but the runtime couldn't start the process. The message below names the failing command or mount.",
      });
    }
    fixes.push({
      description: "See the full runtime error.",
      command: `kubectl describe pod ${ctx.name} -n ${ctx.namespace}`,
    });

    return {
      ruleId: runContainerError.id,
      failureClass: "RunContainerError",
      title: `${cap(containerLabel(c))} can't start its process`,
      severity: "error",
      rootCause: "The container image was pulled, but the container runtime failed to launch its entrypoint.",
      explanation:
        `The ${containerLabel(c)} got past image pull and config, but the runtime couldn't execute its command — so the app never ran and produced no logs.` +
        (msg ? `\n\nRuntime reported: "${msg.trim()}"` : ""),
      fixes,
      confidence: msg ? "high" : "medium",
      references: [K8S_DOCS],
    };
  },
};

// 9. Volume mount / attach failures --------------------------------------------------
const volumeMount: Rule = {
  id: "volume-mount",
  matches: (ctx) =>
    !startedPastCreating(ctx) &&
    eventWithReason(ctx, "FailedMount", "FailedAttachVolume") !== undefined,
  diagnose: (ctx): Diagnosis => {
    const evt = eventWithReason(ctx, "FailedMount", "FailedAttachVolume")!;
    const msg = evt.message ?? "";
    const lower = msg.toLowerCase();

    const fixes: Fix[] = [];
    if (lower.includes("not found") && (lower.includes("secret") || lower.includes("configmap"))) {
      fixes.push({
        description:
          "A Secret or ConfigMap mounted as a volume doesn't exist. Create it, or fix the volume's reference in the pod spec.",
      });
    } else if (lower.includes("timed out") || lower.includes("timeout") || lower.includes("waiting for")) {
      fixes.push({
        description:
          "The volume couldn't attach/mount in time — often a PVC that isn't Bound, or a node that can't reach the storage backend. Check the PVC and PersistentVolume status.",
        command: `kubectl get pvc -n ${ctx.namespace}`,
      });
    } else {
      fixes.push({
        description:
          "A volume required by this pod couldn't be mounted, so it's stuck before the containers start. The message below names the volume.",
      });
    }
    fixes.push({
      description: "See the full mount error.",
      command: `kubectl describe pod ${ctx.name} -n ${ctx.namespace}`,
    });

    return {
      ruleId: volumeMount.id,
      failureClass: "FailedMount",
      title: "Pod is stuck — a volume won't mount",
      severity: "error",
      rootCause: "Kubernetes couldn't attach or mount a volume the pod requires.",
      explanation:
        "The pod stays in ContainerCreating because one of its volumes can't be mounted, so no container starts and there are no app logs. The kubelet explains why:" +
        (msg ? `\n\n"${msg.trim()}"` : ""),
      fixes,
      confidence: msg ? "high" : "medium",
      references: ["https://kubernetes.io/docs/concepts/storage/persistent-volumes/"],
    };
  },
};

// 10. Readiness probe never passing --------------------------------------------------
/** An "Unhealthy" event specifically from a failing *readiness* probe. */
function readinessEvent(ctx: PodContext) {
  return ctx.events.find(
    (e) => e.reason.toLowerCase() === "unhealthy" && /readiness/i.test(e.message),
  );
}

const readinessProbe: Rule = {
  id: "readiness-probe",
  // Only a *readiness* probe keeps a running container out of endpoints. A
  // running-but-not-ready container can also be one that's failing a startup or
  // liveness probe (handled by crash-loop), so we match on the probe named in
  // the event, not on any "Unhealthy" event.
  matches: (ctx) =>
    ctx.containers.some((c) => !c.init && c.state === "running" && c.ready === false) &&
    readinessEvent(ctx) !== undefined,
  diagnose: (ctx): Diagnosis => {
    const c = ctx.containers.find((x) => !x.init && x.state === "running" && x.ready === false)!;
    const evt = readinessEvent(ctx);
    const msg = evt?.message ?? "";

    return {
      ruleId: readinessProbe.id,
      failureClass: "ReadinessProbeFailed",
      title: `Container "${c.name}" is running but never becomes Ready`,
      severity: "warning",
      rootCause: "The container's readiness probe keeps failing, so the pod is kept out of Service endpoints.",
      explanation:
        `"${c.name}" started and hasn't crashed, but its readiness probe isn't passing — so it receives no traffic and the rollout may stall. Unlike a crash, the process is up; the probe target (path/port/command) is what's failing.` +
        (msg ? `\n\nProbe reported: "${msg.trim()}"` : ""),
      fixes: [
        {
          description:
            "Confirm the readiness probe points at a path/port the app actually serves once warmed up, and that initialDelaySeconds/periodSeconds give it enough time to start.",
        },
        {
          description: "Check the app's own logs — it may be up but failing to reach a dependency it needs to report ready.",
          command: `kubectl logs ${ctx.name} -n ${ctx.namespace} -c ${c.name} --tail=100`,
        },
      ],
      confidence: msg ? "high" : "medium",
      references: ["https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/"],
    };
  },
};

// 11. Generic container error (terminated non-zero, no specific pattern) -------------
const SPECIFIC_CONTAINER_REASONS = [
  ...IMAGE_PULL_REASONS,
  ...RUN_ERROR_REASONS,
  "CrashLoopBackOff",
  "OOMKilled",
  "CreateContainerConfigError",
  "CreateContainerError",
  "DeadlineExceeded",
];
const containerError: Rule = {
  id: "container-error",
  // Last-resort container rule: a container exited non-zero and nothing more
  // specific (crash loop, OOM, config, run error, deadline) already explains it.
  matches: (ctx) =>
    terminatedNonZero(ctx) !== undefined &&
    !isOOM(ctx) &&
    probeRestart(ctx) === undefined &&
    containerWithReason(ctx, ...SPECIFIC_CONTAINER_REASONS) === undefined &&
    !podReasonIs(ctx, "Evicted") &&
    !podReasonIs(ctx, "DeadlineExceeded") &&
    !podReasonIs(ctx, "NodeLost") &&
    !podReasonIs(ctx, "NodeShutdown") &&
    !podReasonIs(ctx, "Shutdown"),
  diagnose: (ctx): Diagnosis => {
    const c = terminatedNonZero(ctx)!;
    const hint = exitCodeHint(c.exitCode);
    const logs = lastLines(ctx.currentLogs ?? ctx.previousLogs, 20);

    return {
      ruleId: containerError.id,
      failureClass: "Error",
      title: `${cap(containerLabel(c))} exited with an error`,
      severity: "error",
      rootCause: `The ${containerLabel(c)} terminated with a non-zero exit code${c.exitCode !== undefined ? ` (${c.exitCode})` : ""}.`,
      explanation:
        `"${c.name}" ran and then exited with an error, but isn't (yet) in a crash loop. ` +
        (hint ? hint + " " : "") +
        "Because the container did run, its own logs usually contain the failure." +
        (logs ? `\n\nLast log lines:\n${logs}` : ""),
      fixes: [
        {
          description: "Read the container's logs for the error that caused the exit.",
          command: `kubectl logs ${ctx.name} -n ${ctx.namespace}${c.name ? ` -c ${c.name}` : ""} --tail=100`,
        },
      ],
      confidence: logs || hint ? "high" : "low",
      references: [K8S_DOCS],
    };
  },
};

// 12. securityContext / Pod Security restriction ------------------------------------
const securityContext: Rule = {
  id: "security-context",
  matches: (ctx) => securityViolation(ctx) !== undefined,
  diagnose: (ctx): Diagnosis => {
    const { c, msg } = securityViolation(ctx)!;
    const lower = msg.toLowerCase();

    const fixes: Fix[] = [];
    if (lower.includes("runasnonroot") || lower.includes("run as root")) {
      fixes.push({
        description:
          "The container is configured to run as non-root, but its image defaults to (or requests) root. Either build the image to run as a non-root UID, or set securityContext.runAsUser to a non-zero UID the image supports.",
      });
    } else if (lower.includes("seccomp")) {
      fixes.push({
        description:
          "A seccomp profile blocked the container from starting. Adjust securityContext.seccompProfile (or the cluster's default) to one the workload is allowed to use.",
      });
    } else if (lower.includes("apparmor")) {
      fixes.push({
        description:
          "An AppArmor profile blocked the container. Reference a profile that is actually loaded on the node, or relax the annotation.",
      });
    } else if (lower.includes("privileged")) {
      fixes.push({
        description:
          "The pod requests privileged/escalated access that policy forbids. Remove the privileged setting or run it in a namespace whose Pod Security level permits it.",
      });
    } else {
      fixes.push({
        description:
          "A securityContext / Pod Security setting prevented the container from starting. The message below names the specific restriction.",
      });
    }
    fixes.push({
      description: "See the full error.",
      command: `kubectl describe pod ${ctx.name} -n ${ctx.namespace}`,
    });

    return {
      ruleId: securityContext.id,
      failureClass: "SecurityContextDenied",
      title: `${cap(containerLabel(c))} blocked by a security policy`,
      severity: "error",
      rootCause: "The container couldn't start because a securityContext or Pod Security restriction rejected it.",
      explanation:
        `The ${containerLabel(c)} never ran — a security restriction (securityContext / Pod Security Admission) blocked it during container setup, so there are no app logs.` +
        (msg ? `\n\nKubelet reported: "${msg.trim()}"` : ""),
      fixes,
      confidence: "high",
      references: [
        "https://kubernetes.io/docs/concepts/security/pod-security-standards/",
      ],
    };
  },
};

// 13. CNI / pod-sandbox creation failure --------------------------------------------
const cniSandbox: Rule = {
  id: "cni-sandbox",
  matches: (ctx) =>
    !startedPastCreating(ctx) && eventWithReason(ctx, "FailedCreatePodSandBox") !== undefined,
  diagnose: (ctx): Diagnosis => {
    const evt = eventWithReason(ctx, "FailedCreatePodSandBox")!;
    const msg = evt.message ?? "";
    const lower = msg.toLowerCase();

    const fixes: Fix[] = [];
    if (lower.includes("cni") || lower.includes("network plugin") || lower.includes("not initialized")) {
      fixes.push({
        description:
          "The node's CNI network plugin (Calico/Flannel/Cilium/Weave) isn't ready, so pods can't get a network namespace. Check the CNI DaemonSet pods in kube-system and the node's /etc/cni/net.d config.",
        command: "kubectl get pods -n kube-system -o wide",
      });
    } else if (lower.includes("failed to allocate") || lower.includes("ipam") || lower.includes("no ip addresses")) {
      fixes.push({
        description:
          "The CNI ran out of IP addresses for this node/subnet. Free up IPs or expand the pod CIDR / IP pool.",
      });
    } else {
      fixes.push({
        description:
          "The container runtime couldn't create the pod sandbox, so the pod is stuck before any container starts. The message below points at the runtime or CNI cause.",
      });
    }
    fixes.push({
      description: "See the full sandbox error and which node is affected.",
      command: `kubectl describe pod ${ctx.name} -n ${ctx.namespace}`,
    });

    return {
      ruleId: cniSandbox.id,
      failureClass: "FailedCreatePodSandBox",
      title: "Pod is stuck — its network sandbox can't be created",
      severity: "error",
      rootCause: "The container runtime/CNI failed to create the pod's network sandbox.",
      explanation:
        "The pod stays in ContainerCreating because the runtime couldn't set up its sandbox (usually a CNI/network-plugin problem on the node), so no container starts and there are no app logs. The kubelet reported:" +
        (msg ? `\n\n"${msg.trim()}"` : ""),
      fixes,
      confidence: msg ? "high" : "medium",
      references: ["https://kubernetes.io/docs/concepts/extend-kubernetes/compute-storage-net/network-plugins/"],
    };
  },
};

// 14. Node lost / NotReady / shutdown ------------------------------------------------
const nodeProblem: Rule = {
  id: "node-problem",
  matches: (ctx) =>
    podReasonIs(ctx, "NodeLost") ||
    podReasonIs(ctx, "NodeShutdown") ||
    podReasonIs(ctx, "Shutdown") ||
    eventWithReason(ctx, "NodeNotReady") !== undefined,
  diagnose: (ctx): Diagnosis => {
    const shutdown = podReasonIs(ctx, "NodeShutdown") || podReasonIs(ctx, "Shutdown");
    const msg = ctx.message ?? eventWithReason(ctx, "NodeNotReady")?.message ?? "";

    return {
      ruleId: nodeProblem.id,
      failureClass: shutdown ? "NodeShutdown" : "NodeLost",
      title: shutdown ? "Pod's node was shut down" : "Pod's node became unreachable",
      severity: "error",
      rootCause: shutdown
        ? "The node hosting this pod was shut down, so the pod was terminated."
        : "The node hosting this pod stopped reporting to the control plane (NotReady/lost), so its pods are presumed dead.",
      explanation:
        (shutdown
          ? "This is a node-level event, not an application failure — the pod's own logs won't explain it. "
          : "This is a node-level event, not an application failure. The node may have crashed, lost network, or had its kubelet stop. ") +
        "A controller (Deployment/StatefulSet) will reschedule replicas onto healthy nodes; a bare pod will not be recreated." +
        (msg ? `\n\nReported: "${msg.trim()}"` : ""),
      fixes: [
        {
          description: "Check node health and why it went NotReady (kubelet, network, or resource exhaustion).",
          command: "kubectl get nodes -o wide",
        },
        {
          description: "Inspect the affected node's conditions and recent events.",
          command: "kubectl describe node <node-name>",
        },
      ],
      confidence: "high",
      references: ["https://kubernetes.io/docs/concepts/architecture/nodes/#condition"],
    };
  },
};

export const RULES: Rule[] = [
  imagePull,
  crashLoop,
  oomKilled,
  unschedulable,
  configError,
  evicted,
  deadlineExceeded,
  runContainerError,
  volumeMount,
  readinessProbe,
  securityContext,
  cniSandbox,
  nodeProblem,
  containerError,
];
