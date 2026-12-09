#!/usr/bin/env node
/**
 * Build-time secret guard.
 *
 * The backend used to have its provider key injected into the browser bundle by
 * `vite.config.ts`, so the live key was served to every visitor. The build now
 * fails if that class of mistake returns. Three independent checks:
 *
 *   1. no secret is parked in the VITE_ namespace — VITE_* is public by
 *      definition, so a key named VITE_*_API_KEY is a leak waiting to happen;
 *   2. no server-only value from `.env` appears anywhere under dist/;
 *   3. no key-shaped string and no hardcoded loopback backend appears in dist/
 *      or in any tracked file;
 *   4. no JWT whose `role` claim is present and not `anon` (e.g. a service_role
 *      key) appears in dist/ or a tracked file, and a JWT pinned in
 *      vercel.json build.env must prove `role: anon` — a role-less or
 *      undecodable JWT there is rejected because it cannot prove it is the
 *      public key. New-format `sb_publishable_` keys are not JWTs and pass.
 *
 * Nothing here ever prints a secret value — only the variable name and the file
 * it was found in.
 *
 * Usage: node scripts/check-secrets.mjs [--env <file>] [--dist <dir>] [--quiet]
 */

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function arg(flag, fallback) {
  const i = process.argv.indexOf(flag);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const envFile = arg('--env', join(root, '.env'));
const distDir = arg('--dist', join(root, 'dist'));
const quiet = process.argv.includes('--quiet');

// Values declared public on purpose: they are designed to ship to browsers.
// (The anon key is only safe behind Row Level Security, which the schema sets.)
const PUBLIC_VALUES = new Set(['VITE_SUPABASE_ANON_KEY']);
const PUBLIC_NAMES = new Set(['VITE_SUPABASE_ANON_KEY']);

// Shapes that are always a leak inside the built bundle.
const FORBIDDEN_SHAPES = [
  { label: 'Supabase secret key', re: /sb_secret_[A-Za-z0-9_-]{12,}/ },
  { label: 'OpenCode API key', re: /\boc_[A-Za-z0-9_-]{20,}/ },
  { label: 'OpenRouter key', re: /sk-or-v1-[A-Za-z0-9]{20,}/ },
  { label: 'Groq key', re: /gsk_[A-Za-z0-9]{20,}/ },
  { label: 'private key block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  // The hardcoded loopback backend that made every browser dial its own machine.
  // Both spellings: `localhost:8080` is the same failure as `127.0.0.1:8080`, and
  // a shopkeeper's browser has no model server to reach either way.
  { label: 'hardcoded loopback backend', re: /(?:127\.0\.0\.1|localhost):8080/ },
];

// In tracked files only the credential shapes matter. A local model server
// genuinely lives on loopback, so its address appears legitimately in the
// local-AI scripts, their tests and the docs; a hardcoded *bundle* URL is still
// caught by the dist scan above.
const TRACKED_SHAPES = FORBIDDEN_SHAPES.filter((s) => s.label !== 'hardcoded loopback backend');

const findings = [];
const add = (check, detail) => findings.push({ check, detail });

// ── JWT role inspection (never prints the token, only its role claim) ───────
const JWT_RE = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;

function decodeJwtPayload(token) {
  const parts = String(token).split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return payload && typeof payload === 'object' ? payload : null;
  } catch {
    return null;
  }
}

// General rule: a decodable JWT carrying a role other than `anon` is a leaked
// credential shape (service_role, authenticated user tokens, ...). A JWT with
// no role claim cannot be a Supabase service key, so it passes here; the
// vercel.json build.env pin below is stricter and rejects it there.
function scanJwtInText(text, fileLabel) {
  for (const match of text.matchAll(JWT_RE)) {
    const payload = decodeJwtPayload(match[0]);
    if (!payload || payload.role === undefined || payload.role === null) continue;
    const role = String(payload.role);
    if (role !== 'anon') {
      add('non-anon JWT', `role=${role} → ${fileLabel}`);
    }
  }
}

function parseEnv(text) {
  const out = new Map();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out.set(m[1], value);
  }
  return out;
}

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const readText = (file) => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};

// ── 1 & 2: the .env contract and the dist scan ───────────────────────────────
if (!existsSync(envFile)) {
  if (!quiet) console.log(`(no env file at ${relative(root, envFile)} — skipping the value scan)`);
} else {
  const env = parseEnv(readText(envFile));

  // 1. a secret must not live in the public namespace
  for (const name of env.keys()) {
    if (/^VITE_/.test(name) && /(KEY|SECRET|TOKEN|PASSWORD)/i.test(name) && !PUBLIC_NAMES.has(name)) {
      add(
        'secret in the public VITE_ namespace',
        `${name} — rename it without the VITE_ prefix (VITE_* ships to every browser)`
      );
    }
  }

  // 2. no server-only value may appear under dist/
  const distFiles = walk(distDir);
  const secrets = [...env.entries()].filter(
    ([name, value]) =>
      value &&
      value.length >= 8 &&
      !PUBLIC_VALUES.has(name) &&
      /(KEY|SECRET|TOKEN|PASSWORD)/i.test(name)
  );

  for (const [name, value] of secrets) {
    for (const file of distFiles) {
      if (readText(file).includes(value)) {
        add('server-only value present in the bundle', `${name} → ${relative(root, file)}`);
        break;
      }
    }
  }
}

// ── 3: forbidden shapes + JWT roles in dist/ and in tracked files ───────────
{
  const distFiles = walk(distDir);
  for (const file of distFiles) {
    const text = readText(file);
    for (const { label, re } of FORBIDDEN_SHAPES) {
      if (re.test(text)) add('forbidden shape in dist/', `${label} → ${relative(root, file)}`);
    }
    scanJwtInText(text, relative(root, file));
  }

  let tracked = [];
  try {
    tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      .split('\n')
      .filter(Boolean)
      .map((f) => join(root, f));
  } catch {
    tracked = [];
  }
  if (tracked.length === 0) {
    // No .git (Docker build context excludes it, a tarball export, ...). The
    // tracked scan must not silently no-op there — postbuild runs in Docker,
    // which is exactly where a pinned service_role JWT would otherwise pass.
    // Fall back to the critical config files that can pin a public key.
    tracked = ['vercel.json', 'package.json', 'Dockerfile', 'docker-compose.yml']
      .map((f) => join(root, f))
      .filter((f) => existsSync(f));
    if (!quiet) {
      console.log('(no git tracked-file list — scanning critical config files: vercel.json, package.json, Dockerfile, docker-compose.yml)');
    }
  }

  for (const file of tracked) {
    const text = readText(file);
    for (const { label, re } of TRACKED_SHAPES) {
      if (re.test(text)) add('forbidden shape in a tracked file', `${label} → ${relative(root, file)}`);
    }
    scanJwtInText(text, relative(root, file));
  }

  // Stricter pin check: a JWT in vercel.json build.env ships to every browser
  // by design, so it must prove role=anon. Role-present non-anon values are
  // already reported by scanJwtInText above; this adds the role-less and
  // undecodable cases. `sb_publishable_` values are not JWTs and are allowed.
  const vercelPath = join(root, 'vercel.json');
  if (existsSync(vercelPath)) {
    try {
      const vercel = JSON.parse(readText(vercelPath));
      const buildEnv = vercel.build?.env || {};
      for (const [name, value] of Object.entries(buildEnv)) {
        const text = String(value || '');
        if (!/^\s*eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\s*$/.test(text)) continue;
        const payload = decodeJwtPayload(text.trim());
        if (!payload || String(payload.role ?? '') !== 'anon') {
          if (payload && payload.role !== undefined && payload.role !== null && String(payload.role) !== 'anon') {
            continue; // already reported by the general scan above
          }
          add('non-anon JWT in vercel.json build.env', `${name} → vercel.json (role is not anon)`);
        }
      }
    } catch {
      // Malformed vercel.json is Vercel's/build's problem to report; the
      // shape/JWT text scans above already covered its raw content.
    }
  }
}

// ── verdict ──────────────────────────────────────────────────────────────────
if (findings.length === 0) {
  if (!quiet) {
    console.log('✓ secret guard: no secret in the bundle, no key shape in dist/ or a tracked file');
  }
  process.exit(0);
}

console.error('\n✗ secret guard FAILED — the build must not ship this:\n');
for (const { check, detail } of findings) {
  console.error(`  [${check}] ${detail}`);
}
console.error(
  '\nRotate the exposed key in the provider dashboard, then fix the cause above.\n' +
    'Values are never printed here; the variable name and file are enough to find it.\n'
);
process.exit(1);
