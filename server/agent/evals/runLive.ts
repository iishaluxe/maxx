import "dotenv/config";
import { E2BCloudSandboxAdapter } from "../e2bAdapter";
import { CapabilityBroker, ExecutionRouter } from "../execution";
import { runEvalSuite } from "./evalHarness";
import { defaultEvalTasks } from "./evalTasks";

async function main() {
  if (!process.env.E2B_API_KEY) {
    console.error("E2B_API_KEY is required for live evals.");
    process.exit(1);
  }
  if (!process.env.BUILT_IN_FORGE_API_KEY) {
    console.error("BUILT_IN_FORGE_API_KEY is required for live evals.");
    process.exit(1);
  }

  const adapter = new E2BCloudSandboxAdapter();
  const broker = new CapabilityBroker(new ExecutionRouter([adapter]));
  const report = await runEvalSuite({ tasks: defaultEvalTasks, broker });

  for (const r of report.results) {
    const tag = r.passed ? "PASS" : "FAIL";
    console.log(`[${tag}] ${r.id} (${r.actualOutcome}/${r.expectedOutcome}, ${r.cycles} steps, ${r.usedTokens} tok, ${r.durationMs}ms)`);
  }
  console.log(`\nSummary: ${report.passed}/${report.total} passed (${report.passRate}%), ${report.totalTokens} tokens, ${report.totalDurationMs}ms.`);
  process.exit(report.failed === 0 ? 0 : 1);
}

main().catch(error => {
  console.error("Eval suite failed:", error);
  process.exit(1);
});
