// Writes src/version.ts from package.json so SDK_VERSION (sent to the server in auth.request)
// can never drift from the published package version.
// Runs automatically via the npm "version" lifecycle script (i.e. on every `npm version ...`).
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf-8"));
if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`Unexpected package version: ${version}`);

const out = `/** Generated from package.json by scripts/sync-version.mjs (runs on \`npm version\`). Do not edit by hand. */
export const SDK_VERSION = "${version}";
`;
writeFileSync(join(root, "src", "version.ts"), out);
console.log(`src/version.ts -> ${version}`);
