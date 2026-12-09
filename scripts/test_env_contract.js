import assert from 'assert';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path, { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The environment contract.
 *
 * There is exactly ONE file a human edits to change a key: the root .env. This
 * test guards that:
 *   1. the bot loads the root .env, not whatsapp/.env;
 *   2. every configuration variable the app reads is documented in
 *      .env.example, so no key is discoverable only by reading source. The
 *      scan covers src/, whatsapp/, mcp/, scripts/ and api/ (non-test files)
 *      and the read patterns used there: process.env.<NAME> (incl. optional
 *      chaining and bracket form), import.meta.env.<NAME>, the
 *      (import.meta as any).env.<NAME> spelling, env.<NAME> parameters
 *      (helpers defaulting to process.env, mcp readConfig), and the
 *      getEnv(file, '<NAME>') reads in scripts/admin-server.mjs;
 *   3. variables that only test files touch are either already-documented
 *      app variables or explicitly allowlisted below with a justification;
 *   4. the example template offers no VITE_ home for a secret — the browser
 *      bundle is public, so a key placed there is a leak.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

console.log('--- RUNNING ENV CONTRACT TESTS ---');
let n = 0;
const ok = (m) => console.log(`✓ ${++n}: ${m}`);

// Platform variables are not app configuration and never belong in
// .env.example: the runtime/tooling sets them, and copying them into the app
// template would only invite confusion. NODE_ENV is the only one the app
// code (non-test files) reads. Add to this set only with a justification —
// a new entry here is a variable nobody will find documented anywhere.
const PLATFORM_ALLOWLIST = new Set([
  'NODE_ENV', // Node/tooling runtime mode, set by Docker/CI/test runners.
]);

// Variables read only by test files. Each needs a justification for existing
// outside .env.example; a new test-only variable must be added here (or
// documented) consciously, not silently. Variables that tests set but the
// app also reads (the DUKAN_*_FILE stores pinned by
// whatsapp/test_setup_orders_file.js, SUPABASE_* blanked for hermeticity)
// are app variables above and stay documented.
const TEST_ONLY_ALLOWLIST = new Map([
  ['API_KEY', 'literal forbidden pattern asserted absent from the bundle in test_no_key_in_bundle.js — not a real setting'],
  ['GEMINI_API_KEY', 'literal forbidden pattern asserted absent from the bundle in test_no_key_in_bundle.js — not a real setting'],
  ['DEBUG_REVIEW_FIX', 'debug-print toggle in test_mcp_review_fixes.js only'],
  ['MASTER_STRESS_API_BASE', 'live stress-harness override in whatsapp/test_master_stress.js only'],
  ['MASTER_STRESS_POS_URL', 'live stress-harness override in whatsapp/test_master_stress.js only'],
]);

// Shell/compose-level variables: read by docker-compose.yml and the start
// scripts, never by Node code, so the JS scan below cannot see them. They
// still belong in .env.example, documented as shell variables.
const SHELL_VARS = ['DUKAAN_DOMAIN', 'DUKAAN_BOT_BIND', 'DUKAAN_OPEN_ADMIN'];

const isTestFile = (file) =>
  basename(file).startsWith('test_') || basename(file).startsWith('test-') || /\.test\.[^.]+$/.test(basename(file));

const walk = (dir, out = []) => {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'auth_info') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
};

// ── 1. which variables does the app actually read? ───────────────────────────
// Every read pattern used in this repo. The env-parameter patterns
// (env.<NAME> and its bracket spelling) are how helpers that receive process.env — or a test's
// fake env object — read configuration: mcp/config.js readConfig(env),
// whatsapp/aiProxy.js and dukanCloud.js config helpers, and the Support
// screen's local alias of the Vite env object all go through them.
const READ_PATTERNS = [
  /process\.env\??\.([A-Za-z_][A-Za-z0-9_]*)/g,
  /process\.env\[['"]([A-Za-z_][A-Za-z0-9_]*)['"]\]/g,
  /import\.meta\.env\??\.([A-Za-z_][A-Za-z0-9_]*)/g,
  /\(\s*import\.meta\s+as\s+any\s*\)\.env\??\.([A-Za-z_][A-Za-z0-9_]*)/g,
  /\bgetEnv\s*\([^,]+,\s*['"]([A-Z0-9_]+)['"]/g,
  /\benv\.([A-Z][A-Z0-9_]+)/g,
  /\benv\?\.([A-Z][A-Z0-9_]+)/g,
  /\benv\[['"]([A-Z0-9_]+)['"]\]/g,
];

const prodReadNames = new Set();
const testReadNames = new Set();

for (const dir of ['src', 'whatsapp', 'mcp', 'scripts', 'api']) {
  for (const file of walk(join(root, dir))) {
    if (!/\.(js|mjs|ts|tsx)$/.test(file)) continue;
    const text = readFileSync(file, 'utf8');
    const target = isTestFile(file) ? testReadNames : prodReadNames;
    for (const re of READ_PATTERNS) {
      for (const m of text.matchAll(re)) target.add(m[1]);
    }
  }
}

const appVars = [...prodReadNames].filter((name) => !PLATFORM_ALLOWLIST.has(name)).sort();
assert.ok(appVars.length > 5, `expected to find the app's config variables, found ${appVars.length}`);
ok(`the app reads ${appVars.length} configuration variables (src/whatsapp/mcp/scripts/api, non-test, minus platform allowlist)`);

// Sentinel variables, one per read pattern, so a pattern silently stopping
// matching fails here instead of weakening the contract below.
for (const sentinel of ['MCP_PUBLIC_URL', 'VITE_SUPPORT_EMAIL', 'ADMIN_PANEL_PASSWORD', 'LLM_MODEL_NAME', 'SUPABASE_ANON_KEY']) {
  assert.ok(prodReadNames.has(sentinel), `scan must find ${sentinel} via its read pattern (process.env / import.meta.env / env-param / getEnv)`);
}
ok('the scan covers process.env, import.meta.env, (import.meta as any).env, env-params and getEnv() reads');

// Test-only variables must be already-documented app variables or explicitly
// allowlisted above with a justification.
{
  const unlisted = [...testReadNames]
    .filter((name) => !prodReadNames.has(name) && !PLATFORM_ALLOWLIST.has(name) && !TEST_ONLY_ALLOWLIST.has(name))
    .sort();
  assert.deepStrictEqual(
    unlisted,
    [],
    `test files read variables that are neither app variables nor allowlisted test-only knobs (document them or justify an allowlist entry): ${unlisted.join(', ')}`
  );
  ok('test-only variables are allowlisted with justification (incl. test_setup-pinned stores, which are documented app variables)');
}

// ── 2. the bot loads the ROOT .env ───────────────────────────────────────────
{
  for (const rel of ['whatsapp/server.js', 'whatsapp/dukanBot.js']) {
    const text = readFileSync(join(root, rel), 'utf8');
    assert.ok(
      /dotenv\.config\(\{\s*path:\s*path\.resolve\(__dirname,\s*'\.\.',\s*'\.env'\)/.test(text),
      `${rel} must load the root .env (one file for every key)`
    );
    assert.ok(
      !/dotenv\.config\(\{\s*path:\s*path\.resolve\(__dirname,\s*'\.env'\)/.test(text),
      `${rel} must not load whatsapp/.env`
    );
  }
  ok('the bot loads the single root .env, not whatsapp/.env');
}

// ── 3. every variable is documented in .env.example ──────────────────────────
{
  const example = readFileSync(join(root, '.env.example'), 'utf8');
  const missing = appVars.filter((name) => !new RegExp(`\\b${name}\\b`).test(example));
  assert.deepStrictEqual(
    missing,
    [],
    `these variables are read by the app but absent from .env.example: ${missing.join(', ')}`
  );
  ok('every configuration variable is documented in .env.example');

  // Shell/compose variables are invisible to the JS scan; pin them explicitly
  // and prove the shell side still reads them (so this list cannot go stale
  // in either direction).
  const shellSources = ['docker-compose.yml', 'start-dukaan.sh', 'Start-Dukaan.command']
    .map((rel) => readFileSync(join(root, rel), 'utf8'))
    .join('\n');
  for (const name of SHELL_VARS) {
    assert.ok(new RegExp(`\\b${name}\\b`).test(example), `${name} is read by the shell/compose layer but absent from .env.example`);
    assert.ok(shellSources.includes(name), `${name} is documented as a shell variable but no longer read by compose/start scripts`);
  }
  ok('shell/compose variables (DUKAAN_DOMAIN, DUKAAN_BOT_BIND, DUKAAN_OPEN_ADMIN) are documented');
}

// ── 4. the template offers no VITE_ home for a secret ────────────────────────
{
  const example = readFileSync(join(root, '.env.example'), 'utf8');
  for (const bad of ['VITE_OPENROUTER_API_KEY', 'VITE_GROQ_API_KEY', 'VITE_SUPABASE_SERVICE_KEY']) {
    assert.ok(!new RegExp(`^${bad}=`, 'm').test(example), `${bad} must not be settable — it would ship in the bundle`);
  }
  ok('the template never invites a secret into a VITE_ variable');
}

// ── 5. AUTH_DIR still points at the paired WhatsApp session ──────────────────
{
  // server.js does `path.resolve(__dirname, process.env.AUTH_DIR || './auth_info')`,
  // so AUTH_DIR is relative to whatsapp/. A typo like `./whatsapp/auth_info`
  // resolves to whatsapp/whatsapp/auth_info: the bot then starts with no
  // session, silently, and every shopkeeper has to re-scan the QR. Caught here
  // because nothing else would fail loudly.
  const example = readFileSync(join(root, '.env.example'), 'utf8');
  const declared = /^AUTH_DIR=(.*)$/m.exec(example);
  assert.ok(declared, '.env.example must document AUTH_DIR');

  const resolved = path.resolve(join(root, 'whatsapp'), declared[1].trim());
  assert.strictEqual(
    resolved,
    join(root, 'whatsapp', 'auth_info'),
    `AUTH_DIR must resolve to whatsapp/auth_info, but ${declared[1].trim()} resolves to ${resolved}`
  );

  const server = readFileSync(join(root, 'whatsapp/server.js'), 'utf8');
  assert.ok(
    /path\.resolve\(__dirname, process\.env\.AUTH_DIR \|\| '\.\/auth_info'\)/.test(server),
    'server.js resolves AUTH_DIR against its own directory — this test assumes that'
  );
  ok('AUTH_DIR resolves to the paired WhatsApp session, whatever cwd the bot starts in');
}

console.log('\n========================================');
console.log(`🎉 ALL ${n} ENV CONTRACT TESTS PASSED 🎉`);
console.log('========================================');
