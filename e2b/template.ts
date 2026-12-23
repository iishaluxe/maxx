import { Template } from "e2b";

/**
 * Pre-baked E2B sandbox template for Aegis Computer.
 *
 * Eliminates the 60-180s cold Playwright/Chromium install on first browser
 * capability call and provides a predictable toolchain (Node 22, Python 3,
 * git, curl, jq, ripgrep, Chromium + Playwright) in /workspace.
 */
export const AEGIS_TEMPLATE_NAME = process.env.E2B_TEMPLATE || "aegis-computer:v1";

export const aegisSandboxTemplate = Template()
  .fromNodeImage("22")
  .aptInstall(
    ["git", "curl", "jq", "ripgrep", "python3", "python3-pip", "ca-certificates", "tar", "gzip"],
    { noInstallRecommends: true },
  )
  .setWorkdir("/workspace")
  .runCmd([
    "mkdir -p /workspace /tmp/aegis-browser",
    "npm install --prefix /tmp/aegis-browser --no-audit --no-fund playwright",
    "npx --prefix /tmp/aegis-browser playwright install --with-deps chromium",
  ])
  .setEnvs({
    NODE_PATH: "/tmp/aegis-browser/node_modules",
    AEGIS_PREBAKED_PLAYWRIGHT: "1",
  });
