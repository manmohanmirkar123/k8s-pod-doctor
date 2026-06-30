import { eventWithReason, startedPastCreating } from "./helpers";
import { RULES } from "./rules";
import { Diagnosis, PodContext, Rule } from "./types";

/**
 * Run the rule set against a pod context. Returns every matching diagnosis
 * (usually one). When nothing matches, returns a single "unknown" diagnosis
 * that points the user at the raw events/logs — this is the seam where an
 * optional, BYOK LLM explainer could later plug in.
 */
export function diagnose(ctx: PodContext, rules: Rule[] = RULES): Diagnosis[] {
  const matches = rules.filter((r) => r.matches(ctx)).map((r) => r.diagnose(ctx));
  if (matches.length > 0) return matches;
  return [unknownDiagnosis(ctx)];
}

function unknownDiagnosis(ctx: PodContext): Diagnosis {
  const waiting = ctx.containers.find((c) => c.state === "waiting" && c.reason);
  const terminated = ctx.containers.find((c) => c.state === "terminated" && (c.exitCode ?? 0) !== 0);
  const reason = waiting?.reason ?? terminated?.reason ?? `phase=${ctx.phase}`;
  return {
    ruleId: "unknown",
    failureClass: "Unknown",
    title: `Pod is unhealthy (${reason}) — no known pattern matched`,
    severity: "warning",
    rootCause: "This failure doesn't match any built-in rule.",
    explanation:
      "Pod Doctor couldn't match this to a known failure pattern. Inspect the raw events and logs below to investigate manually." +
      (terminated?.exitCode !== undefined ? ` Last exit code: ${terminated.exitCode}.` : ""),
    fixes: [
      {
        description: "Show events and recent state.",
        command: `kubectl describe pod ${ctx.name} -n ${ctx.namespace}`,
      },
      {
        description: "Show container logs.",
        command: `kubectl logs ${ctx.name} -n ${ctx.namespace} --all-containers --tail=100`,
      },
    ],
    confidence: "low",
  };
}

/** Waiting reasons that are normal/transient and shouldn't flag a pod alone. */
const BENIGN_WAITING = new Set(["ContainerCreating", "PodInitializing"]);

/** Pod-level status reasons that indicate failure even while phase is Running. */
const POD_FAILURE_REASONS = new Set([
  "Evicted",
  "DeadlineExceeded",
  "NodeLost",
  "NodeShutdown",
  "Shutdown",
]);

/** Is this pod worth surfacing at all? */
export function isUnhealthy(ctx: PodContext): boolean {
  if (ctx.phase === "Succeeded") return false;
  if (ctx.phase === "Pending" || ctx.phase === "Failed" || ctx.phase === "Unknown") return true;
  if (ctx.reason && POD_FAILURE_REASONS.has(ctx.reason)) return true;

  // A volume or pod-sandbox that can't be set up keeps the pod in
  // ContainerCreating, so the container reason alone looks benign — the signal
  // is in the events. Ignore such events once the pod got past setup (they go
  // stale but linger in the event list).
  if (
    !startedPastCreating(ctx) &&
    eventWithReason(ctx, "FailedMount", "FailedAttachVolume", "FailedCreatePodSandBox")
  ) {
    return true;
  }

  // Running but a container is wedged, restarting hard, or never gets ready.
  return ctx.containers.some(
    (c) =>
      (c.state === "waiting" && c.reason && !BENIGN_WAITING.has(c.reason)) ||
      (c.state === "terminated" && (c.exitCode ?? 0) !== 0) ||
      c.restartCount >= 3 ||
      (c.state === "running" && c.ready === false && eventWithReason(ctx, "Unhealthy") !== undefined),
  );
}
