import { ContainerStatusInfo, EventInfo, PodContext } from "./types";

/** First container whose waiting/terminated reason matches. */
export function containerWithReason(
  ctx: PodContext,
  ...reasons: string[]
): ContainerStatusInfo | undefined {
  return ctx.containers.find((c) => c.reason !== undefined && reasons.includes(c.reason));
}

/** Human label for a container, distinguishing init containers. */
export function containerLabel(c: ContainerStatusInfo): string {
  return c.init ? `init container "${c.name}"` : `container "${c.name}"`;
}

/**
 * True once any container has progressed past the ContainerCreating phase —
 * running, terminated, or waiting with a later-stage reason such as
 * ImagePullBackOff. Sandbox creation and volume mounting happen *before* that,
 * so this lets us ignore *stale* FailedCreatePodSandBox / FailedMount events
 * lingering on a pod that clearly got past setup.
 */
export function startedPastCreating(ctx: PodContext): boolean {
  return ctx.containers.some(
    (c) =>
      c.state === "running" ||
      c.state === "terminated" ||
      (c.state === "waiting" &&
        !!c.reason &&
        c.reason !== "ContainerCreating" &&
        c.reason !== "PodInitializing"),
  );
}

/** First event whose reason matches (case-insensitive). */
export function eventWithReason(ctx: PodContext, ...reasons: string[]): EventInfo | undefined {
  const wanted = reasons.map((r) => r.toLowerCase());
  return ctx.events.find((e) => wanted.includes(e.reason.toLowerCase()));
}

/** Any container currently terminated with a non-zero exit code. */
export function terminatedNonZero(ctx: PodContext): ContainerStatusInfo | undefined {
  return ctx.containers.find((c) => c.state === "terminated" && (c.exitCode ?? 0) !== 0);
}

/** Plain-English hint for common container exit codes. */
export function exitCodeHint(code?: number): string | undefined {
  switch (code) {
    case 0:
      return undefined; // clean exit
    case 1:
      return "Exit code 1 usually means an unhandled application error — check the logs for a stack trace.";
    case 137:
      return "Exit code 137 means the process was killed by SIGKILL — almost always an out-of-memory (OOM) kill or a failed liveness probe.";
    case 139:
      return "Exit code 139 is a segmentation fault (SIGSEGV) — the program crashed accessing invalid memory.";
    case 143:
      return "Exit code 143 means the process received SIGTERM and didn't shut down before the grace period — often a slow shutdown handler.";
    default:
      return undefined;
  }
}

/** Truncate a log blob to its last N lines for display. */
export function lastLines(text: string | undefined, n: number): string | undefined {
  if (!text) return undefined;
  const lines = text.trimEnd().split("\n");
  return lines.slice(Math.max(0, lines.length - n)).join("\n");
}
