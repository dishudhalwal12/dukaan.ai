import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVerifier } from '../mcp/auth.js';
import { readConfig } from '../mcp/config.js';
import { createFetchHandler } from '../mcp/server.js';
import { pickSessionColumns, createUserWindowLimiter } from '../supabase/functions/capture-session/logic.ts';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

console.log('--- RUNNING MCP & AUTH PENTEST REGRESSION TESTS ---');
let n = 0;
const ok = (m) => console.log(`✓ ${++n}: ${m}`);

// ── AUTH-03 + AUTH-04: MCP aud rejection, scope rejection, 5s TTL & write bypass
{
  const prodConfig = readConfig({
    SUPABASE_URL: 'https://project.supabase.co',
    SUPABASE_SERVICE_KEY: 'service',
    SUPABASE_ANON_KEY: 'anon',
    MCP_PUBLIC_URL: 'https://mcp.dukaan.ai/mcp',
    MCP_AUTH_ISSUER: 'https://project.supabase.co/auth/v1',
  });
  assert.equal(prodConfig.expectedResource, 'https://mcp.dukaan.ai/mcp', 'AUTH-03: production config enforces expectedResource');

  let nowMs = Date.now();
  let tokenValid = true;
  let verifyCalls = 0;
  const expSec = Math.floor(nowMs / 1000) + 3600;
  const mkJwt = (claims) =>
    `h.${Buffer.from(JSON.stringify({ iss: 'https://project.supabase.co/auth/v1', exp: expSec, ...claims })).toString('base64url')}.s`;

  const verifier = createVerifier(prodConfig, {
    now: () => nowMs,
    fetchImpl: async () => {
      verifyCalls++;
      return new Response(JSON.stringify(tokenValid ? { id: 'user-1', email: 'u@example.com' } : {}), {
        status: tokenValid ? 200 : 401,
      });
    },
  });

  const repo = {
    userId: 'user-1',
    loadEnabledShops: async () => [],
    getShop: async () => null,
    getShopByUserId: async () => null,
    getCatalog: async () => [],
    getProfile: async () => null,
    saveProfile: async () => ({}),
    listAddresses: async () => [],
    getAddressRow: async () => null,
    saveAddress: async () => ({}),
    deleteAddress: async () => ({}),
    createQuote: async () => ({}),
    getQuote: async () => null,
    usageCounts: async () => ({ quotesLastHour: 0, ordersLastHour: 0, activeOrdersForShop: 0 }),
    placeOrder: async () => null,
    getOrder: async () => null,
    listOrders: async () => [],
    cancelOrder: async () => ({}),
  };

  const handler = createFetchHandler(prodConfig, { verifier, repo });

  const mcpCall = (token, method, params = {}) =>
    handler.fetch(
      new Request('https://mcp.dukaan.ai/mcp', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2026-07-28',
          'Mcp-Method': method,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method,
          params: {
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientCapabilities': {},
            },
            ...params,
          },
        }),
      })
    );

  // 1. Generic Supabase JWT with aud:"authenticated" MUST fail 401
  const genericAudToken = mkJwt({ aud: 'authenticated', scope: 'dukan:read dukan:write' });
  const genericAudRes = await mcpCall(genericAudToken, 'tools/list');
  assert.equal(genericAudRes.status, 401, 'AUTH-03: generic aud:authenticated JWT must be rejected on /mcp');

  // 2. Matching aud with empty or identity-only scopes MUST fail 403 insufficient_scope
  const emptyScopeToken = mkJwt({ aud: 'https://mcp.dukaan.ai/mcp', scope: '' });
  const emptyScopeRes = await mcpCall(emptyScopeToken, 'tools/list');
  assert.equal(emptyScopeRes.status, 403, 'AUTH-03: empty scope fails closed with 403');
  assert.match(emptyScopeRes.headers.get('www-authenticate') || '', /error="insufficient_scope"/);

  const idOnlyToken = mkJwt({ aud: 'https://mcp.dukaan.ai/mcp', scope: 'openid profile email' });
  const idOnlyRes = await mcpCall(idOnlyToken, 'tools/list');
  assert.equal(idOnlyRes.status, 403, 'AUTH-03: openid profile email alone fails with 403');

  // 3. Read-only scope allows tools/list, rejects mutating place_order with 403 dukan:write
  const readOnlyToken = mkJwt({ aud: 'https://mcp.dukaan.ai/mcp', scope: 'dukan:read' });
  const readRes = await mcpCall(readOnlyToken, 'tools/list');
  assert.equal(readRes.status, 200, 'AUTH-03: dukan:read allows read operations');
  const writeDenied = await mcpCall(readOnlyToken, 'tools/call', { name: 'place_order', arguments: {} });
  assert.equal(writeDenied.status, 403, 'AUTH-03: dukan:read cannot invoke mutating place_order');
  assert.match(writeDenied.headers.get('www-authenticate') || '', /scope="dukan:write"/);

  // 4. Write token: short 5s cache TTL + mutating call bypasses cache immediately after revocation
  const writeToken = mkJwt({ aud: 'https://mcp.dukaan.ai/mcp', scope: 'dukan:read dukan:write' });
  verifyCalls = 0;
  const r1 = await mcpCall(writeToken, 'tools/list');
  assert.equal(r1.status, 200);
  assert.equal(verifyCalls, 1);

  nowMs += 4000;
  await mcpCall(writeToken, 'tools/list');
  assert.equal(verifyCalls, 1, 'AUTH-04: MCP read within 5s reuses cache');

  nowMs += 2000; // total 6000ms > 5000ms TTL
  await mcpCall(writeToken, 'tools/list');
  assert.equal(verifyCalls, 2, 'AUTH-04: MCP default cache TTL is 5s');

  // Revoke session inside cache window -> mutating place_order bypasses cache and fails 401 immediately
  tokenValid = false;
  const revokedWrite = await mcpCall(writeToken, 'tools/call', { name: 'place_order', arguments: {} });
  assert.equal(revokedWrite.status, 401, 'AUTH-04: revoked token is rejected immediately on mutating MCP call');

  await handler.close();
  ok('AUTH-03 & AUTH-04 (MCP): audience enforcement, scope enforcement, 5s TTL, and mutating cache bypass verified');
}

// ── AUTH-05: Client signup no longer emits account_exists identity oracle ─────
{
  const authSource = fs.readFileSync(join(root, 'src/services/auth.ts'), 'utf8');
  assert.ok(
    !authSource.includes('identities.length === 0') && !authSource.includes("code: 'account_exists'"),
    'AUTH-05: signUpWithEmail must not inspect dummy identities array or return account_exists'
  );
  assert.match(authSource, /getSession\(\)/, 'AUTH-05: getEmailConfirmationStatus checks active session');
  ok('AUTH-05 (Client): email account-existence oracle removed from signup & confirmation polling');
}

// ── Batch 4 (M8): capture-session coordinate ranges + per-user throttle ─────
{
  const kept = pickSessionColumns({ session_id: 's1', geo_lat: 26.91, geo_lng: 75.78, user_id: 'spoofed' });
  assert.equal(kept.geo_lat, 26.91, 'a valid coordinate pair is kept');
  assert.equal(kept.user_id, undefined, 'server-owned columns are still not client-settable');
  const bad = pickSessionColumns({ session_id: 's1', geo_lat: 999, geo_lng: 75.78 });
  assert.equal(bad.geo_lat, undefined, 'an out-of-range latitude drops the pair, not the row');
  assert.equal(bad.geo_lng, undefined, 'a half pair drops together');
  const half = pickSessionColumns({ session_id: 's1', geo_lat: 26.91 });
  assert.equal(half.geo_lat, undefined, 'a lone latitude is not a position');
  const textCoords = pickSessionColumns({ session_id: 's1', geo_lat: '26.91', geo_lng: '75.78' });
  assert.equal(textCoords.geo_lat, undefined, 'string coordinates are not numbers and are dropped');

  let nowMs = 1_000_000;
  const limited = createUserWindowLimiter({ maxPerWindow: 2, windowMs: 60_000, maxKeys: 2 }, () => nowMs);
  assert.equal(limited('user-1'), false);
  assert.equal(limited('user-1'), false);
  assert.equal(limited('user-1'), true, 'third write in the window is throttled');
  assert.equal(limited('user-2'), false, 'throttling is per verified user');
  limited('user-3');
  assert.equal(limited('user-1'), false, 'the capped map evicts the oldest user');
  ok('Batch 4 (M8): capture-session drops invalid coordinates and throttles per user');
}

console.log('\n========================================');
console.log(`🎉 ALL ${n} MCP & AUTH REGRESSION TESTS PASSED 🎉`);
console.log('========================================');
