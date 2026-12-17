import { validateMigrations } from './migration-guard.mjs';
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

await validateMigrations();

const projectRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const workerPath = resolve(projectRoot, "dist/server/index.js");
const manifestPath = resolve(projectRoot, "dist/.openai/hosting.json");

async function apiFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(entry => entry.isDirectory()
    ? apiFiles(resolve(directory, entry.name))
    : Promise.resolve(entry.name.endsWith('.js') ? [entry.name] : [])));
  return nested.flat();
}
const functions = await apiFiles(resolve(projectRoot, 'api'));
assert.ok(functions.length <= 11, `Vercel API function limit exceeded: ${functions.length}/11`);

async function browserFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(entry => entry.isDirectory()
    ? browserFiles(resolve(directory, entry.name))
    : Promise.resolve([resolve(directory, entry.name)])));
  return nested.flat();
}
for (const file of await browserFiles(resolve(projectRoot, 'public'))) {
  if (!/\.(?:js|html|json)$/.test(file)) continue;
  const source = await readFile(file, 'utf8');
  assert.ok(!/recaptcha|grecaptcha|google\.com\/recaptcha/i.test(source), `Removed challenge remains in browser artifact: ${file}`);
  assert.ok(!source.includes('SUPABASE_SERVICE_ROLE_KEY'), `Service role key reference in browser artifact: ${file}`);
  if (process.env.SUPABASE_SERVICE_ROLE_KEY) {
    assert.ok(!source.includes(process.env.SUPABASE_SERVICE_ROLE_KEY), `Service role key leaked into browser artifact: ${file}`);
  }
}

const [source, manifest] = await Promise.all([
  readFile(workerPath, "utf8"),
  readFile(manifestPath, "utf8"),
]);
JSON.parse(manifest);

const workerModule = await import(`${pathToFileURL(workerPath)}?validate=${Date.now()}`);
assert.equal(
  typeof workerModule.default?.fetch,
  "function",
  `${pathToFileURL(workerPath)} must export default.fetch`,
);

console.log("Artifact is valid ESM and exports default.fetch");
