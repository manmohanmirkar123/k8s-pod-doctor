// Pure, dependency-free data shapes for the diagnosis engine.
// Nothing here imports `vscode` or the Kubernetes client, so the whole
// engine can be unit-tested against hand-built fixtures.

export type ContainerState = "waiting" | "running" | "terminated" | "unknown";

export interface ContainerStatusInfo {
  name: string;
  restartCount: number;
  state: ContainerState;
  /** true if this is an initContainer rather than a regular container. */
  init?: boolean;
  /** whether the container currently passes its readiness check. */
  ready?: boolean;
  /** waiting/terminated reason, e.g. "CrashLoopBackOff", "OOMKilled". */
  reason?: string;
  /** human message attached to the state, when present. */
  message?: string;
  /** last terminated exit code, when state === "terminated". */
  exitCode?: number;
  signal?: number;
  /** reason of the *previous* termination (lifted from lastState), if any. */
  lastTerminatedReason?: string;
  /** message of the *previous* termination (lifted from lastState), if any. */
  lastTerminatedMessage?: string;
}

export interface ContainerSpecInfo {
  name: string;
  /** true if this is an initContainer rather than a regular container. */
  init?: boolean;
  image: string;
  /** true if resources.limits.memory is set. */
  hasMemoryLimit: boolean;
  memoryLimit?: string;
  /** names of Secrets referenced via envFrom / valueFrom / volumes. */
  referencedSecrets: string[];
  /** names of ConfigMaps referenced via envFrom / valueFrom / volumes. */
  referencedConfigMaps: string[];
  hasReadinessProbe: boolean;
  hasLivenessProbe: boolean;
}

export interface EventInfo {
  type: string; // "Normal" | "Warning"
  reason: string; // e.g. "Failed", "FailedScheduling", "BackOff"
  message: string;
  count?: number;
}

/**
 * Everything the engine needs to diagnose one pod, normalized away from the
 * raw Kubernetes API objects.
 */
export interface PodContext {
  name: string;
  namespace: string;
  phase: string; // "Pending" | "Running" | "Succeeded" | "Failed" | "Unknown"
  /** pod-level status reason, e.g. "Evicted", "DeadlineExceeded", "NodeLost". */
  reason?: string;
  /** pod-level status message (often explains an eviction). */
  message?: string;
  /** true once the pod has been assigned to a node (spec.nodeName set). */
  scheduled: boolean;
  containers: ContainerStatusInfo[];
  spec: ContainerSpecInfo[];
  events: EventInfo[];
  /** tail of the *previous* (crashed) container's logs, when fetched. */
  previousLogs?: string;
  /** tail of the current container's logs, when fetched. */
  currentLogs?: string;
}

export interface Fix {
  description: string;
  /** an optional ready-to-run command or manifest hint. */
  command?: string;
}

export type Severity = "error" | "warning" | "info";
export type Confidence = "high" | "medium" | "low";

export interface Diagnosis {
  ruleId: string;
  failureClass: string;
  title: string;
  severity: Severity;
  rootCause: string;
  explanation: string;
  fixes: Fix[];
  confidence: Confidence;
  references?: string[];
}

export interface Rule {
  id: string;
  matches(ctx: PodContext): boolean;
  diagnose(ctx: PodContext): Diagnosis;
}
