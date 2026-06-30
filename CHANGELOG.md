# Changelog

All notable changes to the **Kubernetes Pod Doctor** extension are documented here.

## [0.0.1] - 2026-06-30

Initial release.

### Added
- Rule-based diagnosis engine explaining *why* pods are broken, with plain-English
  root causes and ready-to-run `kubectl` fixes. No LLM, no API key, no network
  calls beyond your own cluster.
- Failure classes covered: ImagePullBackOff/ErrImagePull, CrashLoopBackOff,
  OOMKilled, Pending/Unschedulable, CreateContainerConfigError/CreateContainerError,
  RunContainerError, Evicted, DeadlineExceeded, FailedMount/FailedAttachVolume,
  readiness-probe and liveness/startup-probe failures, securityContext / Pod
  Security denials, CNI / FailedCreatePodSandBox, and NodeLost/NodeShutdown —
  plus a generic non-zero-exit fallback. Init-container failures flow through the
  same rules.
- **Unhealthy Pods** sidebar view with a clickable scope header.
- Single-page **Failure Report** webview listing every unhealthy pod, its root
  cause, and fixes — with a toolbar to switch namespace/context and refresh.
- Context and namespace pickers (including an **All namespaces** scan), driven
  from either the sidebar or the report toolbar.
- Status bar item summarizing cluster health at a glance.
