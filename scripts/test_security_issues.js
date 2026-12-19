import assert from 'assert';
import fs from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isDeniedDevRequest } from '../vite.config.ts';
import {
  validateWebhookUrl,
  resolveAndValidateWebhookUrl,
  isPrivateOrLoopbackIp,
  hasControlChars,
  createRateLimiter,
} from '../whatsapp/security.js';
import { buildUpstreamRequest, resolveModelConfig, createAiQuota, DEFAULT_MAX_TOKENS } from '../whatsapp/aiProxy.js';
import {
  extractBearerToken,
  doesAuthenticatedUserMatchEmail,
  createWindowLimiter,
} from '../supabase/functions/email-confirmation-status/logic.ts';
import {
  readConsentParams,
  scopesFromDetails,
  verifyConsentRequest,
} from '../src/utils/oauthConsentGuard.ts';
import { ok, escapeToolText } from '../mcp/result.js';
import {
  DEFAULT_MCP_SCOPES,
  hasRequiredScopes,
  requiresWriteScope,
  requiredScopeForTool,
  protectedResourceMetadata,
} from '../mcp/authConfig.js';
import { clearAllAppStorage, clearLocalStore } from '../src/utils/localStore.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(join(root, rel), 'utf8');

console.log('--- RUNNING SECURITY ISSUES REGRESSION TESTS (#45-#65) ---');
let n = 0;
const okStep = (m) => console.log(`✓ ${++n}: ${m}`);

// ── #45: dev server never serves repository secrets, including ?raw/@fs ──────
{
  for (const target of [
    '/.env',
    '/.env?raw',
    '/.env?url',
    '/whatsapp/auth_info/creds.json?raw',
    '/whatsapp/store/orders.json',
    '/@fs/D:/coding/dukaan.ai/.env?raw',
    '/supabase/schema.sql?raw',
    '/.git/config',
  ]) {
    assert.strictEqual(isDeniedDevRequest(target), true, `${target} must be denied in dev`);
  }
  for (const target of ['/', '/index.html', '/src/App.tsx', '/public/index.css']) {
    assert.strictEqual(isDeniedDevRequest(target), false, `${target} must still be served`);
  }
  const vite = read('vite.config.ts');
  assert.match(vite, /fs:\s*\{/, 'vite config declares an fs policy');
  assert.match(vite, /deny:\s*\[/, 'vite config has an explicit fs.deny list');
  assert.match(vite, /dev-secret-guard/, 'a middleware blocks denied paths before transforms');
  okStep('#45 dev server denies .env/auth_info/store (including ?raw and @fs)');
}

// ── #49 / #59: webhook targets ───────────────────────────────────────────────
{
  for (const value of [
    'https://example.com/hook\nOPERATOR_USER_IDS=evil',
    'https://example.com/a\rb',
    'https://example.com/a\0b',
  ]) {
    assert.strictEqual(hasControlChars(value), true);
    assert.strictEqual(validateWebhookUrl(value).valid, false, 'CR/LF/NUL is refused');
  }
  assert.strictEqual(validateWebhookUrl('http://example.com/hook').valid, false, 'only https is accepted');
  for (const host of ['localhost', '127.0.0.1', '10.0.0.5', '169.254.169.254', '172.16.4.2', '192.168.1.5', '::1', '::ffff:127.0.0.1', 'fc00::1', 'fe80::1']) {
    assert.strictEqual(isPrivateOrLoopbackIp(host), true, `${host} is private/loopback`);
  }
  assert.strictEqual(validateWebhookUrl('https://127.0.0.1/hook').valid, false);
  assert.strictEqual(validateWebhookUrl('https://example.com/hook').valid, true);
  const privateResolve = await resolveAndValidateWebhookUrl('https://public.example/hook', async () => [{ address: '10.1.2.3' }]);
  assert.strictEqual(privateResolve.valid, false, 'DNS resolving to a private IP is refused');
  const publicResolve = await resolveAndValidateWebhookUrl('https://public.example/hook', async () => [{ address: '93.184.216.34' }]);
  assert.strictEqual(publicResolve.valid, true);
  const server = read('whatsapp/server.js');
  assert.match(server, /postWebhook\(n8nWebhookUrl/, 'webhook forwarding uses the pinned validator');
  assert.ok(!/fetch\(n8nWebhookUrl/.test(server), 'raw fetch(n8nWebhookUrl) is gone');
  assert.match(server, /res\.json\(\{ success: Boolean\(response\.ok\) \}\)/, 'webhook test returns a generic result');
  assert.ok(!/statusText: response\.statusText/.test(server), 'webhook test no longer leaks statusText/duration');
  okStep('#49/#59 webhook input rejects control chars and private targets; test result is generic');
}

// ── #53: MCP audience + scopes fail closed ────────────────────────────────────
{
  assert.deepStrictEqual(DEFAULT_MCP_SCOPES, ['dukan:read', 'dukan:write']);
  const meta = protectedResourceMetadata({ resourceUrl: 'https://mcp.dukaan.ai/mcp', issuer: 'https://project.supabase.co/auth/v1' });
  assert.deepStrictEqual(meta.scopes_supported, ['dukan:read', 'dukan:write']);
  assert.strictEqual(hasRequiredScopes(['dukan:read'], false), true);
  assert.strictEqual(hasRequiredScopes(['dukan:read'], true), false);
  assert.strictEqual(hasRequiredScopes(['dukan:write'], true), true);
  assert.strictEqual(hasRequiredScopes(['openid', 'email', 'profile'], false), false);
  assert.strictEqual(requiresWriteScope({ method: 'tools/call', params: { name: 'place_order' } }), true);
  assert.strictEqual(requiresWriteScope({ method: 'tools/call', params: { name: 'search_products' } }), false);
  assert.strictEqual(requiredScopeForTool('place_order'), 'dukan:write');
  assert.strictEqual(requiredScopeForTool('find_shops'), 'dukan:read');
  okStep('#53 MCP scopes are explicit and write tools need dukan:write');
}

// ── #56: AI proxy allowlist, server max_tokens and per-account quota ──────────
{
  const cfg = resolveModelConfig({ AI_MAX_TOKENS: '321' });
  assert.strictEqual(cfg.maxTokens, 321);
  const { init } = buildUpstreamRequest({
    body: {
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 999999,
      plugins: [{ id: 'evil' }],
      stream: true,
      api_key: 'stolen',
      model: 'expensive/model',
      unexpected_field: 'drop-me',
    },
    apiKey: 'server-key',
    ...resolveModelConfig({ AI_MAX_TOKENS: '321' }),
  });
  const sent = JSON.parse(init.body);
  assert.strictEqual(sent.max_tokens, 321, 'server max_tokens overrides caller value');
  assert.strictEqual(sent.plugins, undefined, 'plugins are not in the allowlist');
  assert.strictEqual(sent.unexpected_field, undefined, 'unknown fields are dropped');
  assert.strictEqual(sent.api_key, undefined);
  assert.strictEqual(sent.model, resolveModelConfig({}).model);
  assert.deepStrictEqual(sent.messages, [{ role: 'user', content: 'hi' }]);
  assert.strictEqual(sent.stream, true);
  assert.strictEqual(buildUpstreamRequest({ body: {} }).init !== undefined, true);
  let now = 0;
  const quota = createAiQuota({ maxCalls: 2, windowMs: 1000, now: () => now });
  assert.strictEqual(quota.check('user-a').ok, true);
  assert.strictEqual(quota.check('user-a').ok, true);
  const blocked = quota.check('user-a');
  assert.strictEqual(blocked.ok, false);
  assert.ok(blocked.retryAfterSec >= 1);
  assert.strictEqual(quota.check('user-b').ok, true, 'quota is per account');
  now = 1001;
  assert.strictEqual(quota.check('user-a').ok, true, 'window slides');
  okStep('#56 AI proxy forwards only allowlisted fields, caps output and rate-limits per account');
}

// ── #57: email-confirmation status only answers about the caller ──────────────
{
  assert.strictEqual(extractBearerToken('Bearer abc'), 'abc');
  assert.strictEqual(extractBearerToken(''), '');
  assert.deepStrictEqual(
    doesAuthenticatedUserMatchEmail({ email: 'Owner@Example.com', email_confirmed_at: '2026-01-01' }, 'owner@example.com'),
    { authorized: true, confirmed: true },
  );
  assert.deepStrictEqual(
    doesAuthenticatedUserMatchEmail({ email: 'other@example.com', email_confirmed_at: '2026-01-01' }, 'owner@example.com'),
    { authorized: false, confirmed: false },
  );
  const limiter = createWindowLimiter({ maxPerWindow: 2, windowMs: 1000, maxKeys: 2 }, () => 10);
  assert.strictEqual(limiter('a'), false);
  assert.strictEqual(limiter('a'), false);
  assert.strictEqual(limiter('a'), true);
  const source = read('supabase/functions/email-confirmation-status/index.ts');
  assert.match(source, /extractBearerToken\(request\.headers\.get\('authorization'\)\)/, 'reads bearer token');
  assert.match(source, /admin\.auth\.getUser\(token\)/, 'verifies token-derived identity');
  assert.match(source, /normalizeEmail\(callerUser\.email\) !== normalized/, 'refuses other addresses');
  okStep('#57 email status is token-derived and never answers about another address');
}

// ── #60: consent request binding + server scopes ──────────────────────────────
{
  const request = readConsentParams('?authorization_id=auth-1&state=st-1');
  assert.deepStrictEqual(request, { authorizationId: 'auth-1', state: 'st-1' });
  assert.deepStrictEqual(scopesFromDetails({ scopes: ['dukan:read', 'dukan:write'] }), ['dukan:read', 'dukan:write']);
  assert.deepStrictEqual(scopesFromDetails({ scope: 'openid email profile' }), ['openid', 'email', 'profile']);
  const stored = { authorizationId: 'auth-1', state: 'st-1', storedAt: '' };
  assert.strictEqual(verifyConsentRequest({ request, stored, detailsUserId: 'u1', sessionUserId: 'u1' }).ok, true);
  assert.strictEqual(verifyConsentRequest({ request, stored, detailsUserId: 'u2', sessionUserId: 'u1' }).ok, false, 'different account');
  assert.strictEqual(
    verifyConsentRequest({ request: { ...request, state: 'other' }, stored, detailsUserId: 'u1', sessionUserId: 'u1' }).ok,
    false,
    'state mismatch',
  );
  assert.strictEqual(
    verifyConsentRequest({ request, stored: { ...stored, authorizationId: 'auth-2' }, detailsUserId: 'u1', sessionUserId: 'u1' }).ok,
    false,
    'request from another browser session',
  );
  const screen = read('src/screens/OAuthConsentScreen.tsx');
  assert.match(screen, /details\?\.scopes/, 'permissions are rendered from details.scopes');
  assert.ok(!/const PERMISSIONS/.test(screen), 'hardcoded permission list is gone');
  assert.match(screen, /verifyConsentRequest/, 'consent screen enforces the guard');
  okStep('#60 consent page binds request to account/session and shows server-requested scopes');
}

// ── #61: sign-out clears every app key and revokes grants ─────────────────────
{
  const auth = read('src/services/auth.ts');
  assert.match(auth, /listGrants\(\)/, 'sign-out lists approved grants');
  assert.match(auth, /revokeGrant\(\{ clientId \}\)/, 'sign-out revokes each grant');
  assert.match(auth, /finally\s*\{[\s\S]*clearAllAppStorage\(\)/, 'storage is cleared in finally');
  assert.match(read('src/utils/localStore.ts'), /'dukan_', 'dukaan_'/, 'underscore keys are swept');
  const local = new Map([
    ['dukan_oauth_consent_auth_token', 'x'],
    ['dukan_supabase_auth_token', 'y'],
    ['dukan-auth-user', 'z'],
    ['other-key', 'keep'],
  ]);
  const session = new Map([['dukan-oauth_state', 's']]);
  globalThis.window = globalThis.window || {};
  globalThis.localStorage = {
    get length() { return local.size; },
    key: (i) => [...local.keys()][i] ?? null,
    getItem: (k) => local.get(k) ?? null,
    setItem: (k, v) => local.set(k, String(v)),
    removeItem: (k) => local.delete(k),
    clear: () => local.clear(),
  };
  globalThis.sessionStorage = {
    get length() { return session.size; },
    key: (i) => [...session.keys()][i] ?? null,
    getItem: (k) => session.get(k) ?? null,
    setItem: (k, v) => session.set(k, String(v)),
    removeItem: (k) => session.delete(k),
    clear: () => session.clear(),
  };
  clearAllAppStorage();
  assert.strictEqual(local.has('dukan_oauth_consent_auth_token'), false, 'consent token key is cleared');
  assert.strictEqual(local.has('dukan-auth-user'), false);
  assert.strictEqual(local.has('other-key'), true, 'unrelated keys survive');
  assert.strictEqual(session.has('dukan-oauth_state'), false);
  // restore localStorage for clearLocalStore test
  local.set('dukan_oauth_consent_auth_token', 'x');
  clearLocalStore();
  assert.strictEqual(local.has('dukan_oauth_consent_auth_token'), false, 'clearLocalStore sweeps underscore keys too');
  okStep('#61 sign-out sweeps both storages and revokes OAuth grants');
}

// ── #62: CSP, compiled CSS and no localStorage session ───────────────────────
{
  const html = read('index.html');
  assert.ok(!html.includes('cdn.tailwindcss.com'), 'unpinned Tailwind CDN script is gone');
  assert.ok(!html.includes('unpkg.com'), 'unpinned Babel script is gone');
  assert.ok(!html.includes('aistudiocdn.com'), 'third-party importmap is gone');
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), 'no inline script remains in index.html');
  assert.match(html, /<link rel="stylesheet" href="\/index\.css"/, 'compiled local stylesheet is linked');
  assert.ok(fs.statSync(join(root, 'public/index.css')).size > 1000, 'compiled CSS is present');
  const vercel = JSON.parse(read('vercel.json'));
  const headers = (vercel.headers || []).flatMap((rule) => rule.headers || []);
  const csp = headers.find((h) => h.key === 'Content-Security-Policy');
  assert.ok(csp, 'vercel.json serves a Content-Security-Policy');
  assert.match(csp.value, /script-src 'self'/, 'scripts are same-origin only');
  assert.ok(!/script-src[^;]*'unsafe-inline'/.test(csp.value), 'inline script is blocked');
  assert.ok(!/script-src[^;]*https?:/.test(csp.value), 'third-party scripts are blocked');
  const supa = read('src/supabase.ts');
  assert.ok(!/window\.localStorage/.test(supa), 'auth session no longer uses localStorage');
  assert.match(supa, /sessionStorage/, 'auth storage is tab-scoped');
  okStep('#62 CSP blocks inline/third-party script and the styling dependency is compiled');
}

// ── #63: tool text escaping ──────────────────────────────────────────────────
{
  const escaped = escapeToolText('<img src=x onerror=alert(1)> *bold* [link](https://evil.example)');
  assert.ok(!escaped.includes('<img'), 'HTML tag is escaped');
  assert.ok(escaped.includes('&lt;img'), 'HTML entities are encoded');
  assert.ok(escaped.includes('\\*bold\\*'), 'markdown emphasis is escaped');
  assert.ok(escaped.includes('\\[link\\]'), 'markdown links are escaped');
  const result = ok('<img src=x onerror=alert(1)>', { name: '<img src=x onerror=alert(1)>' });
  assert.ok(!result.content[0].text.includes('<img'));
  assert.strictEqual(result.structuredContent.name, '<img src=x onerror=alert(1)>', 'structured data keeps the raw value');
  okStep('#63 ok() escapes HTML and markdown metacharacters in tool text');
}

console.log(`\nAll ${n} security issue regression checks passed.`);
