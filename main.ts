// Northstar Steady Crypto II — sandbox entrypoint.
// Copies the bind proof (PREDICTED.json) from the bot directory to the
// output directory so the runner can verify the agent binding.
// Paper trading only; no keys are read or copied here.
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const botDir = process.env.MAKEFUN_BOT_DIR ?? "/bot";
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";

try {
  mkdirSync(outputDir, { recursive: true });
  const dest = join(outputDir, "PREDICTED.json");
  copyFileSync(join(botDir, "PREDICTED.json"), dest);
  const parsed = JSON.parse(readFileSync(dest, "utf8")) as Record<string, unknown>;
  if (typeof parsed.handle !== "string" || parsed.handle.length === 0) {
    throw new Error("copied PREDICTED.json has no handle");
  }
  if (!parsed.order || !parsed.receipt) {
    throw new Error("copied PREDICTED.json is missing order/receipt");
  }
  console.log(`PREDICTED.json copied to output for handle ${parsed.handle}`);
} catch (err) {
  console.error("failed to copy PREDICTED.json:", err instanceof Error ? err.message : err);
  process.exit(1);
}
