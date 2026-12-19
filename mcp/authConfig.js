/**
 * OAuth discovery helpers for the MCP resource server.
 *
 * The authorization server is Supabase Auth. This module only builds the
 * RFC 9728 Protected Resource Metadata document and the matching challenge URL;
 * it never issues tokens.
 */

export const DEFAULT_MCP_SCOPES = ['dukan:read', 'dukan:write'];
export const READ_MCP_SCOPES = new Set(['dukan:read', 'dukan:write']);
export const WRITE_MCP_SCOPES = new Set(['dukan:write']);
export const MUTATING_MCP_TOOLS = new Set([
  'remember_location',
  'save_customer_profile',
  'save_address',
  'delete_address',
  'quote_order',
  'place_order',
  'cancel_order',
]);

/** True when an MCP JSON-RPC payload calls a state-changing tool. */
export function requiresWriteScope(rpcPayload) {
  const entries = Array.isArray(rpcPayload) ? rpcPayload : rpcPayload ? [rpcPayload] : [];
  for (const item of entries) {
    if (item?.method === 'tools/call') {
      const toolName = String(item?.params?.name || '');
      if (MUTATING_MCP_TOOLS.has(toolName)) return true;
    }
  }
  return false;
}

/** Whether the granted scopes satisfy a read or write tool call. */
export function hasRequiredScopes(grantedScopes, writeRequired = false) {
  const list = Array.isArray(grantedScopes) ? grantedScopes : [];
  const allowed = writeRequired ? WRITE_MCP_SCOPES : READ_MCP_SCOPES;
  return list.some((scope) => allowed.has(String(scope || '').trim()));
}

/** The scope a tool needs: writes require dukan:write, everything else read. */
export function requiredScopeForTool(toolName) {
  return MUTATING_MCP_TOOLS.has(String(toolName || '')) ? 'dukan:write' : 'dukan:read';
}

/** Strips one trailing slash; keeps the issuer path intact. */
export function normaliseIssuer(issuer) {
  return String(issuer || '').trim().replace(/\/+$/, '');
}

/**
 * Builds the RFC 9728 document.
 *
 * @param {object} options
 * @param {string} options.resourceUrl  canonical MCP server URL
 * @param {string} options.issuer       Supabase Auth issuer, e.g. https://<ref>.supabase.co/auth/v1
 * @param {string[]} [options.scopes]
 * @param {string} [options.documentationUrl]
 * @param {boolean} [options.allowInsecure] local testing only
 */
export function protectedResourceMetadata({
  resourceUrl,
  issuer,
  scopes = DEFAULT_MCP_SCOPES,
  documentationUrl,
  allowInsecure = false,
}) {
  const resource = String(resourceUrl || '').trim();
  const normalizedIssuer = normaliseIssuer(issuer);
  if (!resource || !normalizedIssuer) throw new Error('resourceUrl and issuer are required');

  if (!allowInsecure) {
    if (!resource.startsWith('https://')) {
      throw new Error('The MCP resource URL must use HTTPS.');
    }
    if (!normalizedIssuer.startsWith('https://')) {
      throw new Error('The OAuth issuer must use HTTPS. Set allowInsecure only for local testing.');
    }
  }

  return {
    resource,
    authorization_servers: [normalizedIssuer],
    bearer_methods_supported: ['header'],
    scopes_supported: scopes,
    resource_name: 'Dukaan AI Ordering',
    ...(documentationUrl ? { resource_documentation: documentationUrl } : {}),
  };
}

/** RFC 9728 path insertion: /mcp -> /.well-known/oauth-protected-resource/mcp. */
export function protectedResourceMetadataUrl(serverUrl) {
  const url = new URL(serverUrl);
  const path = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '');
  return `${url.origin}/.well-known/oauth-protected-resource${path}`;
}

/** Decodes a JWT payload without verifying it. Null on any malformed input. */
export function parseJwtPayload(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return null;
    const json = Buffer.from(parts[1], 'base64url').toString('utf8');
    const payload = JSON.parse(json);
    return payload && typeof payload === 'object' ? payload : null;
  } catch {
    return null;
  }
}
