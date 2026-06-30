# Architecture

Developer notes for working on the Kubernetes Pod Doctor extension.

## What this is

A VS Code extension that explains *why* Kubernetes pods are broken (CrashLoopBackOff, ImagePullBackOff, OOMKilled, Pending/Unschedulable, CreateContainerConfigError) with plain-English causes and fixes. It is **fully rule-based** — no LLM, no API key, no network calls beyond the user's own cluster via their existing kubeconfig.

## Commands

```bash
npm install
npm test          # rule engine against fixtures — no cluster needed (node --test + tsx)
npm run compile   # tsc typecheck + build to out/
npm run watch     # tsc in watch mode
```

- **Run a single test:** `node --import tsx --test test/rules.test.ts` (or `--test-name-pattern "ImagePullBackOff"`).
- **Launch the extension:** press **F5** in VS Code (runs the `Run Pod Doctor Extension` launch config, which compiles first via the `npm: compile` task).

Against a real cluster (requires Docker + kind + kubectl):

```bash
npm run cluster:up        # kind cluster + deliberately-broken pods (test/cluster/broken-pods*.yaml)
npm run cluster:diagnose  # runs the real cluster→collect→engine path from the CLI (test/cluster/diagnose-cli.ts)
npm run cluster:down
```

## Architecture

Pipeline: **Watcher/scan → Collector → Analyzer (rules) → UI**. The key design constraint is a strict dependency boundary between layers:

- **`src/diagnose/`** — the engine. Pure and dependency-free: it imports neither `vscode` nor `@kubernetes/client-node`, so it is unit-testable against hand-built `PodContext` fixtures. This is why `tsconfig.json` excludes `test/` and the engine never reaches for live data.
  - `types.ts` — `PodContext` (the normalized input), `Diagnosis` (the output), and the `Rule` interface (`matches` + `diagnose`).
  - `rules.ts` — the rule set, exported in order as `RULES` (image-pull, crash-loop, oom-killed, unschedulable, config-error, evicted, deadline-exceeded, run-container-error, volume-mount, readiness-probe, security-context, cni-sandbox, node-problem, container-error). **Order and mutual exclusion matter** because `diagnose()` returns *every* matching rule. Existing guards: `crash-loop` defers to `oom-killed` via `!isOOM(ctx)`; `config-error` and `run-container-error` defer to `security-context` via `!securityViolation(ctx)`; the catch-all `container-error` only fires when no more specific container reason matched (`SPECIFIC_CONTAINER_REASONS`) and the pod isn't Evicted/DeadlineExceeded/NodeLost/etc. Liveness *and* startup probe restarts are handled inside `crash-loop` (see `probeRestart()`), and `readiness-probe` only claims genuine readiness failures so it doesn't steal startup/liveness `Unhealthy` events. Any new rule that can co-fire with an existing one needs the same kind of guard, or it will double-report.
  - **Stale events:** `FailedScheduling`, `FailedMount`, `FailedAttachVolume`, and `FailedCreatePodSandBox` events linger in a pod's event list after the condition clears (kind clusters emit them on every pod at startup). `unschedulable` guards with `!ctx.scheduled`; the event-driven `volume-mount` and `cni-sandbox` rules (and the matching branch of `isUnhealthy`) guard with `!startedPastCreating(ctx)` — i.e. they only fire while the pod is genuinely stuck before any container got past `ContainerCreating`. Without this guard every pod gets spurious volume/CNI diagnoses.
  - **Init containers** flow through the same rules: `collect.ts` merges `initContainerStatuses`/`initContainers` into `containers`/`spec` with `init: true`, and `containerLabel()` renders "init container X" in titles/explanations. So image-pull, crash-loop, config-error, etc. all work for init containers automatically.
  - `engine.ts` — `diagnose()` runs all matching rules (returns an `unknown` diagnosis when none match — the documented seam for a future optional BYOK LLM explainer); `isUnhealthy()` is the filter deciding which pods surface at all. Note it treats `ContainerCreating`/`PodInitializing` as benign on their own, but flags pods with `FailedMount`/`FailedAttachVolume` events (volume stalls) and running-but-not-ready containers that have an `Unhealthy` event (readiness stalls) — cases where the container reason alone looks fine.
  - `helpers.ts` — shared matchers (`containerWithReason`, `eventWithReason`, `exitCodeHint`, etc.).

- **`src/k8s/`** — the only code that touches the cluster.
  - `client.ts` — thin wrapper over `@kubernetes/client-node`, loads the user's default kubeconfig. Stores no credentials.
  - `collect.ts` — `toPodContext()` normalizes a raw `V1Pod` + events into the engine's `PodContext`. **Logs are intentionally *not* collected here** (network cost); they are attached lazily by the caller only when a rule needs them (e.g. crash-loop wants the *previous* container's logs).

- **`src/scan.ts`** — `scanUnhealthy()`, the single place that lists pods, normalizes, filters via `isUnhealthy`, and attaches a primary diagnosis. Both the status bar and the tree view consume one scan.

- **`src/ui/`** — `tree.ts` (TreeView of unhealthy pods) and `panel.ts` (diagnosis webview). `src/extension.ts` wires commands (`podDoctor.refresh/show/diagnose/report/selectContext/selectNamespace`), the status bar item, and lazy log enrichment in `enrichLogs()`.

## Key conventions when changing rules

- A failure class where the container never starts (image pull, config error, unschedulable, OOM) produces **no application logs** — the signal is in pod *status* and *events*, not logs. Rules and explanations lean on this deliberately; preserve that framing.
- For waiting containers, the exit code lives on `lastState.terminated`, not the current state — `collect.ts` lifts it into `exitCode`/`lastTerminatedReason`/`lastTerminatedMessage`. Rules read those fields rather than re-deriving. This is also how a "bad command" pod is still diagnosed as `run-container-error` after it has cycled into `CrashLoopBackOff` (its current reason is `CrashLoopBackOff`, but `lastTerminatedReason` is `StartError`) — see `startErrorContainer()`, which `crash-loop` defers to.
- **Exit code 137 is ambiguous** — it's SIGKILL, produced by OOM *and* by a deadline kill / eviction / node loss. `isOOM()` only infers OOM from a bare 137 when the pod has no competing pod-level reason (`DeadlineExceeded`/`Evicted`/`NodeLost`); the definitive `OOMKilled` reason always wins. Without this, deadline-killed pods double-report as OOM.
- New failure fixtures live in `test/cluster/broken-pods-extra.yaml` (applied alongside `broken-pods.yaml` by `npm run cluster:up`). cni-sandbox, node-problem, the image rate-limit branch, and Evicted can't be reproduced deterministically in kind, so they're covered by unit fixtures only.
- Every diagnosis carries a `confidence` (`high` only when there is concrete evidence like an event message or a known exit code) and actionable `fixes` (often with a ready-to-run `kubectl` command).
- New rules should add a corresponding fixture test in `test/rules.test.ts` using the `base()` helper.
