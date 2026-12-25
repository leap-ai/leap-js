import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const OPENAPI_URL = "https://www.tryleap.ai/docs/openapi.json";
const SNAPSHOT_PATH = resolve(ROOT, "openapi/openapi.json");
const OUT_PATH = resolve(ROOT, "src/generated/schema.d.ts");

if (process.argv.includes("--fetch")) {
  const res = await fetch(OPENAPI_URL);
  if (!res.ok) {
    throw new Error(`Failed to fetch ${OPENAPI_URL}: HTTP ${res.status}`);
  }
  const spec = await res.json();
  writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(spec, null, 2)}\n`, "utf8");
  console.log(`Updated ${SNAPSHOT_PATH} from ${OPENAPI_URL}`);
}

const bin = resolve(ROOT, "node_modules/.bin/openapi-typescript");
execFileSync(bin, [SNAPSHOT_PATH, "-o", OUT_PATH], {
  cwd: ROOT,
  stdio: "inherit",
});
console.log(`Generated ${OUT_PATH}`);
