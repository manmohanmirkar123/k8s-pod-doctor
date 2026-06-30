import { test } from "node:test";
import assert from "node:assert/strict";
import { diagnose, isUnhealthy } from "../src/diagnose/engine";
import { PodContext } from "../src/diagnose/types";

function base(overrides: Partial<PodContext> = {}): PodContext {
  return {
    name: "demo",
    namespace: "default",
    phase: "Running",
    scheduled: true,
    containers: [],
    spec: [],
    events: [],
    ...overrides,
  };
}

test("ImagePullBackOff with 401 → image-pull rule, auth fix", () => {
  const ctx = base({
    containers: [{ name: "app", restartCount: 0, state: "waiting", reason: "ImagePullBackOff" }],
    spec: [
      {
        name: "app",
        image: "registry.local/app:1.2.3",
        hasMemoryLimit: false,
        referencedSecrets: [],
        referencedConfigMaps: [],
        hasReadinessProbe: false,
        hasLivenessProbe: false,
      },
    ],
    events: [{ type: "Warning", reason: "Failed", message: "pull access denied: 401 Unauthorized" }],
  });
  const [d] = diagnose(ctx);
  assert.equal(d.ruleId, "image-pull");
  assert.equal(d.failureClass, "ImagePullBackOff");
  assert.equal(d.confidence, "high");
  assert.match(d.fixes[0].description, /imagePullSecret/i);
});

test("CrashLoopBackOff surfaces previous logs and exit-code hint", () => {
  const ctx = base({
    containers: [
      { name: "api", restartCount: 5, state: "waiting", reason: "CrashLoopBackOff", exitCode: 1 },
    ],
    previousLogs: "Traceback (most recent call last):\nKeyError: 'DB_HOST'",
  });
  const [d] = diagnose(ctx);
  assert.equal(d.ruleId, "crash-loop");
  assert.match(d.explanation, /KeyError/);
  assert.match(d.explanation, /restarted 5 time/);
});

test("OOMKilled detected via reason", () => {
  const ctx = base({
    containers: [{ name: "worker", restartCount: 2, state: "terminated", reason: "OOMKilled", exitCode: 137 }],
    spec: [
      {
        name: "worker",
        image: "worker:latest",
        hasMemoryLimit: true,
        memoryLimit: "256Mi",
        referencedSecrets: [],
        referencedConfigMaps: [],
        hasReadinessProbe: false,
        hasLivenessProbe: false,
      },
    ],
  });
  const [d] = diagnose(ctx);
  assert.equal(d.ruleId, "oom-killed");
  assert.match(d.explanation, /256Mi/);
});

test("OOMKilled detected via exit code 137 alone", () => {
  const ctx = base({
    containers: [{ name: "worker", restartCount: 0, state: "terminated", exitCode: 137 }],
  });
  const [d] = diagnose(ctx);
  assert.equal(d.ruleId, "oom-killed");
});

test("Pending + FailedScheduling insufficient cpu → unschedulable", () => {
  const ctx = base({
    phase: "Pending",
    scheduled: false,
    containers: [],
    events: [
      {
        type: "Warning",
        reason: "FailedScheduling",
        message: "0/3 nodes are available: 3 Insufficient cpu.",
      },
    ],
  });
  const [d] = diagnose(ctx);
  assert.equal(d.ruleId, "unschedulable");
  assert.match(d.fixes[0].description, /CPU\/memory/i);
});

test("scheduled pod with a STALE FailedScheduling event is NOT unschedulable", () => {
  // Regression: a pod that was scheduled (has a node) but briefly emitted a
  // node-not-ready FailedScheduling event at startup must not match.
  const ctx = base({
    phase: "Pending",
    scheduled: true,
    containers: [{ name: "app", restartCount: 0, state: "waiting", reason: "ImagePullBackOff" }],
    spec: [
      {
        name: "app",
        image: "nope:nope",
        hasMemoryLimit: false,
        referencedSecrets: [],
        referencedConfigMaps: [],
        hasReadinessProbe: false,
        hasLivenessProbe: false,
      },
    ],
    events: [
      { type: "Warning", reason: "FailedScheduling", message: "node(s) had untolerated taint not-ready" },
      { type: "Warning", reason: "Failed", message: "manifest unknown: image not found" },
    ],
  });
  const ids = diagnose(ctx).map((d) => d.ruleId);
  assert.deepEqual(ids, ["image-pull"]); // only the real cause, no spurious unschedulable
});

test("OOM during a crash loop → OOMKilled wins over crash-loop (timing-robust)", () => {
  // A container that OOMs repeatedly shows as CrashLoopBackOff with the OOM in
  // lastState. The OOM cause is what the user needs, so crash-loop defers.
  const ctx = base({
    containers: [
      {
        name: "worker",
        restartCount: 4,
        state: "waiting",
        reason: "CrashLoopBackOff",
        exitCode: 137,
        lastTerminatedReason: "OOMKilled",
      },
    ],
  });
  const ids = diagnose(ctx).map((d) => d.ruleId);
  assert.deepEqual(ids, ["oom-killed"]);
});

test("CreateContainerConfigError names the missing Secret", () => {
  const ctx = base({
    containers: [
      {
        name: "app",
        restartCount: 0,
        state: "waiting",
        reason: "CreateContainerConfigError",
        message: 'secret "db-creds" not found',
      },
    ],
    spec: [
      {
        name: "app",
        image: "app:1",
        hasMemoryLimit: false,
        referencedSecrets: ["db-creds"],
        referencedConfigMaps: [],
        hasReadinessProbe: false,
        hasLivenessProbe: false,
      },
    ],
  });
  const [d] = diagnose(ctx);
  assert.equal(d.ruleId, "config-error");
  assert.match(d.fixes[0].description, /db-creds/);
});

test("unmatched failure → unknown diagnosis (LLM seam)", () => {
  const ctx = base({
    phase: "Running",
    containers: [{ name: "app", restartCount: 0, state: "waiting", reason: "SomeNovelReason" }],
  });
  const [d] = diagnose(ctx);
  assert.equal(d.ruleId, "unknown");
  assert.equal(d.confidence, "low");
});

test("isUnhealthy: healthy running pod is excluded", () => {
  const ctx = base({ containers: [{ name: "app", restartCount: 0, state: "running" }] });
  assert.equal(isUnhealthy(ctx), false);
});

test("isUnhealthy: ContainerCreating alone is not flagged", () => {
  const ctx = base({
    phase: "Running",
    containers: [{ name: "app", restartCount: 0, state: "waiting", reason: "ContainerCreating" }],
  });
  assert.equal(isUnhealthy(ctx), false);
});

test("isUnhealthy: PodInitializing alone is not flagged", () => {
  const ctx = base({
    phase: "Running",
    containers: [{ name: "app", restartCount: 0, state: "waiting", reason: "PodInitializing" }],
  });
  assert.equal(isUnhealthy(ctx), false);
});

test("init container ImagePullBackOff → image-pull rule, labeled as init", () => {
  const ctx = base({
    phase: "Pending",
    containers: [
      { name: "setup", init: true, restartCount: 0, state: "waiting", reason: "ImagePullBackOff" },
      { name: "app", restartCount: 0, state: "waiting", reason: "PodInitializing" },
    ],
    events: [{ type: "Warning", reason: "Failed", message: "manifest unknown: not found" }],
  });
  const [d] = diagnose(ctx);
  assert.equal(d.ruleId, "image-pull");
  assert.match(d.title, /init container "setup"/);
});

test("init container Error (terminated non-zero) is flagged and diagnosed", () => {
  const ctx = base({
    phase: "Pending",
    containers: [
      { name: "migrate", init: true, restartCount: 0, state: "terminated", reason: "Error", exitCode: 1 },
      { name: "app", restartCount: 0, state: "waiting", reason: "PodInitializing" },
    ],
    currentLogs: "migration failed: relation does not exist",
  });
  assert.equal(isUnhealthy(ctx), true);
  const [d] = diagnose(ctx);
  assert.equal(d.ruleId, "container-error");
  assert.match(d.title, /init container "migrate"/i);
  assert.match(d.explanation, /relation does not exist/);
});

test("ErrImageNeverPull → image-pull rule with imagePullPolicy fix", () => {
  const ctx = base({
    phase: "Pending",
    containers: [{ name: "app", restartCount: 0, state: "waiting", reason: "ErrImageNeverPull" }],
  });
  const [d] = diagnose(ctx);
  assert.equal(d.ruleId, "image-pull");
  assert.equal(d.confidence, "high");
  assert.match(d.fixes[0].description, /imagePullPolicy/);
});

test("Evicted pod → evicted rule (memory pressure)", () => {
  const ctx = base({
    phase: "Failed",
    reason: "Evicted",
    message: "The node was low on resource: memory.",
  });
  assert.equal(isUnhealthy(ctx), true);
  const [d] = diagnose(ctx);
  assert.equal(d.ruleId, "evicted");
  assert.match(d.fixes[0].description, /memory/i);
});

test("DeadlineExceeded pod → deadline-exceeded rule", () => {
  const ctx = base({ phase: "Failed", reason: "DeadlineExceeded" });
  const [d] = diagnose(ctx);
  assert.equal(d.ruleId, "deadline-exceeded");
  assert.match(d.fixes[0].description, /activeDeadlineSeconds/);
});

test("DeadlineExceeded killed via SIGKILL (137) is NOT mistaken for OOM", () => {
  // A deadline/eviction kill produces exit 137 too — only the definitive
  // OOMKilled reason should trigger the OOM rule.
  const ctx = base({
    phase: "Failed",
    reason: "DeadlineExceeded",
    containers: [{ name: "app", restartCount: 0, state: "terminated", reason: "Error", exitCode: 137 }],
  });
  const ids = diagnose(ctx).map((d) => d.ruleId);
  assert.deepEqual(ids, ["deadline-exceeded"]);
});

test("RunContainerError exec format → run-container-error with architecture fix", () => {
  const ctx = base({
    phase: "Pending",
    containers: [
      {
        name: "app",
        restartCount: 0,
        state: "waiting",
        reason: "RunContainerError",
        message: 'failed to create containerd task: exec format error',
      },
    ],
  });
  const [d] = diagnose(ctx);
  assert.equal(d.ruleId, "run-container-error");
  assert.match(d.fixes[0].description, /architecture/i);
});

test("bad command cycling through CrashLoopBackOff → run-container-error (via lastState StartError)", () => {
  const ctx = base({
    containers: [
      {
        name: "app",
        restartCount: 4,
        state: "waiting",
        reason: "CrashLoopBackOff",
        exitCode: 128,
        lastTerminatedReason: "StartError",
        lastTerminatedMessage: 'exec: "/does-not-exist": stat /does-not-exist: no such file or directory',
      },
    ],
  });
  const ids = diagnose(ctx).map((d) => d.ruleId);
  assert.deepEqual(ids, ["run-container-error"]);
  assert.match(diagnose(ctx)[0].fixes[0].description, /command|entrypoint|path/i);
});

test("FailedMount event → volume-mount rule even while ContainerCreating", () => {
  const ctx = base({
    phase: "Pending",
    scheduled: true,
    containers: [{ name: "app", restartCount: 0, state: "waiting", reason: "ContainerCreating" }],
    events: [
      {
        type: "Warning",
        reason: "FailedMount",
        message: 'MountVolume.SetUp failed for volume "data": timed out waiting for the condition',
      },
    ],
  });
  assert.equal(isUnhealthy(ctx), true);
  const [d] = diagnose(ctx);
  assert.equal(d.ruleId, "volume-mount");
  assert.match(d.fixes[0].description, /PVC|PersistentVolume/i);
});

test("running-but-not-ready with Unhealthy event → readiness-probe rule", () => {
  const ctx = base({
    phase: "Running",
    containers: [{ name: "web", restartCount: 0, state: "running", ready: false }],
    events: [
      {
        type: "Warning",
        reason: "Unhealthy",
        message: "Readiness probe failed: HTTP probe failed with statuscode: 503",
      },
    ],
  });
  assert.equal(isUnhealthy(ctx), true);
  const [d] = diagnose(ctx);
  assert.equal(d.ruleId, "readiness-probe");
  assert.match(d.explanation, /503/);
});

test("running-and-ready pod is not flagged by readiness rule", () => {
  const ctx = base({
    phase: "Running",
    containers: [{ name: "web", restartCount: 0, state: "running", ready: true }],
  });
  assert.equal(isUnhealthy(ctx), false);
});

test("generic non-zero exit (no specific pattern) → container-error, not unknown", () => {
  const ctx = base({
    phase: "Failed",
    containers: [{ name: "job", restartCount: 0, state: "terminated", reason: "Error", exitCode: 2 }],
    currentLogs: "config parse error on line 7",
  });
  const [d] = diagnose(ctx);
  assert.equal(d.ruleId, "container-error");
  assert.match(d.explanation, /config parse error/);
});

test("Docker Hub rate limit → image-pull rule with auth/mirror fix", () => {
  const ctx = base({
    phase: "Pending",
    containers: [{ name: "app", restartCount: 0, state: "waiting", reason: "ImagePullBackOff" }],
    events: [
      {
        type: "Warning",
        reason: "Failed",
        message: "toomanyrequests: You have reached your pull rate limit.",
      },
    ],
  });
  const [d] = diagnose(ctx);
  assert.equal(d.ruleId, "image-pull");
  assert.match(d.fixes[0].description, /rate-limit|imagePullSecret|mirror/i);
});

test("liveness probe failing → crash-loop rule labels it as liveness, no double rule", () => {
  const ctx = base({
    containers: [
      { name: "api", restartCount: 6, state: "waiting", reason: "CrashLoopBackOff", exitCode: 137 },
    ],
    events: [
      {
        type: "Warning",
        reason: "Unhealthy",
        message: "Liveness probe failed: HTTP probe failed with statuscode: 500",
      },
    ],
  });
  const ids = diagnose(ctx).map((d) => d.ruleId);
  assert.deepEqual(ids, ["crash-loop"]);
  assert.match(diagnose(ctx)[0].title, /liveness/i);
  assert.match(diagnose(ctx)[0].fixes[0].description, /liveness probe/i);
});

test("liveness flapping while currently Running (restarts high) → crash-loop, not unknown", () => {
  const ctx = base({
    phase: "Running",
    containers: [{ name: "api", restartCount: 4, state: "running", ready: true }],
    events: [
      { type: "Warning", reason: "Unhealthy", message: "Liveness probe failed: connection refused" },
    ],
  });
  assert.equal(isUnhealthy(ctx), true);
  const ids = diagnose(ctx).map((d) => d.ruleId);
  assert.deepEqual(ids, ["crash-loop"]);
  assert.match(diagnose(ctx)[0].title, /liveness/i);
});

test("startup probe failing → crash-loop rule labels it as startup, with failureThreshold fix", () => {
  const ctx = base({
    containers: [
      { name: "api", restartCount: 5, state: "waiting", reason: "CrashLoopBackOff" },
    ],
    events: [
      {
        type: "Warning",
        reason: "Unhealthy",
        message: "Startup probe failed: HTTP probe failed with statuscode: 503",
      },
    ],
  });
  const ids = diagnose(ctx).map((d) => d.ruleId);
  assert.deepEqual(ids, ["crash-loop"]); // no double-report with container-error
  const [d] = diagnose(ctx);
  assert.match(d.title, /startup probe/i);
  assert.match(d.fixes[0].description, /startup probe/i);
  assert.match(d.fixes[0].description, /failureThreshold/i);
  assert.equal(d.confidence, "high");
});

test("startup probe failing while running-but-not-ready → crash-loop (startup), NOT readiness", () => {
  // Regression: between restarts the container is running and not-ready with a
  // startup-probe Unhealthy event — the readiness rule must NOT claim it.
  const ctx = base({
    phase: "Running",
    containers: [{ name: "app", restartCount: 2, state: "running", ready: false }],
    events: [
      { type: "Warning", reason: "Unhealthy", message: "Startup probe failed: connection refused" },
    ],
  });
  const ids = diagnose(ctx).map((d) => d.ruleId);
  assert.deepEqual(ids, ["crash-loop"]);
  assert.match(diagnose(ctx)[0].title, /startup probe/i);
});

test("securityContext runAsNonRoot → security-context rule, not config-error", () => {
  const ctx = base({
    phase: "Pending",
    containers: [
      {
        name: "app",
        restartCount: 0,
        state: "waiting",
        reason: "CreateContainerConfigError",
        message: "container has runAsNonRoot and image will run as root",
      },
    ],
  });
  const ids = diagnose(ctx).map((d) => d.ruleId);
  assert.deepEqual(ids, ["security-context"]);
  assert.match(diagnose(ctx)[0].fixes[0].description, /non-root|runAsUser/i);
});

test("seccomp denial via RunContainerError → security-context, not run-container-error", () => {
  const ctx = base({
    phase: "Pending",
    containers: [
      {
        name: "app",
        restartCount: 0,
        state: "waiting",
        reason: "RunContainerError",
        message: "failed to start: seccomp profile not allowed",
      },
    ],
  });
  const ids = diagnose(ctx).map((d) => d.ruleId);
  assert.deepEqual(ids, ["security-context"]);
});

test("FailedCreatePodSandBox (CNI) → cni-sandbox rule and is flagged unhealthy", () => {
  const ctx = base({
    phase: "Pending",
    scheduled: true,
    containers: [{ name: "app", restartCount: 0, state: "waiting", reason: "ContainerCreating" }],
    events: [
      {
        type: "Warning",
        reason: "FailedCreatePodSandBox",
        message:
          'Failed to create pod sandbox: networkPlugin cni failed: plugin not initialized',
      },
    ],
  });
  assert.equal(isUnhealthy(ctx), true);
  const [d] = diagnose(ctx);
  assert.equal(d.ruleId, "cni-sandbox");
  assert.match(d.fixes[0].description, /CNI|network plugin/i);
});

test("NodeLost → node-problem rule, flagged even while phase Running", () => {
  const ctx = base({
    phase: "Running",
    reason: "NodeLost",
    message: "Node ip-10-0-0-5 which was running pod app is unresponsive",
    containers: [{ name: "app", restartCount: 0, state: "running", ready: true }],
  });
  assert.equal(isUnhealthy(ctx), true);
  const ids = diagnose(ctx).map((d) => d.ruleId);
  assert.deepEqual(ids, ["node-problem"]);
});
