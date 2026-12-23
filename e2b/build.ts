import "dotenv/config";
import { Template } from "e2b";
import { AEGIS_TEMPLATE_NAME, aegisSandboxTemplate } from "./template";

async function main() {
  const apiKey = process.env.E2B_API_KEY;
  if (!apiKey) {
    console.error("E2B_API_KEY is required to build and push the Aegis sandbox template.");
    process.exit(1);
  }

  console.log(`Building E2B template "${AEGIS_TEMPLATE_NAME}"...`);
  const info = await Template.build(aegisSandboxTemplate, AEGIS_TEMPLATE_NAME, {
    apiKey,
    onBuildLogs: log => {
      if (log.message) process.stdout.write(`${log.message}\n`);
    },
  });
  console.log(`Built E2B template "${info.name}" (id: ${info.templateId}).`);
  console.log(`Set E2B_TEMPLATE=${info.name} in your API and worker environments.`);
}

main().catch(error => {
  console.error("E2B template build failed:", error);
  process.exit(1);
});
