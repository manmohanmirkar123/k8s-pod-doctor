/**
 * CLI harness: runs the *real* cluster path (ClusterClient → collect → engine)
 * against the live cluster in your current kube-context, the same code the
 * VS Code extension uses. Verifies the cluster-facing code without launching
 * the Extension Development Host.
 *
 *   npx tsx test/cluster/diagnose-cli.ts [namespace]
 */
import { ClusterClient } from "../../src/k8s/client";
import { toPodContext, crashingContainer } from "../../src/k8s/collect";
import { diagnose, isUnhealthy } from "../../src/diagnose/engine";

async function main() {
  const client = new ClusterClient();
  const ns = process.argv[2] || client.currentNamespace();
  console.log(`Context: ${client.contextName()}   Namespace: ${ns}\n`);

  const pods = await client.listPods(ns);
  let found = 0;

  for (const pod of pods) {
    const podName = pod.metadata?.name;
    if (!podName) continue;
    const events = await client.podEvents(ns, podName).catch(() => []);
    let ctx = toPodContext(pod, events);
    if (!isUnhealthy(ctx)) continue;
    found++;

    // Same enrichment the extension does: pull previous logs for crash loops.
    const crashing = crashingContainer(ctx);
    if (crashing) {
      const previousLogs = await client.logs(ns, podName, crashing, {
        previous: true,
        tailLines: 50,
      });
      ctx = { ...ctx, previousLogs };
    }

    for (const d of diagnose(ctx)) {
      console.log(`■ ${ctx.name}  [${d.failureClass}]  (confidence: ${d.confidence})`);
      console.log(`  Root cause: ${d.rootCause}`);
      console.log(`  ${d.explanation.replace(/\n/g, "\n  ")}`);
      console.log(`  Fixes:`);
      for (const f of d.fixes) {
        console.log(`    - ${f.description}`);
        if (f.command) console.log(`      $ ${f.command}`);
      }
      console.log();
    }
  }

  if (found === 0) console.log("No unhealthy pods found.");
}

main().catch((e) => {
  console.error("Error:", e instanceof Error ? e.message : e);
  process.exit(1);
});
