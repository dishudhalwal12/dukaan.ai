/**
 * Pure helpers for binding an OAuth consent request to this browser session and
 * rendering the scopes the authorization server actually requested.
 */

export interface ConsentRequest {
  authorizationId: string;
  state: string;
}

export interface StoredConsentRequest extends ConsentRequest {
  storedAt: string;
}

export const CONSENT_REQUEST_STORAGE_KEY = 'dukan-oauth_state';

export const readConsentParams = (search: string): ConsentRequest => {
  const params = new URLSearchParams(String(search || ''));
  return {
    authorizationId: (params.get('authorization_id') || '').trim(),
    state: (params.get('state') || '').trim(),
  };
};

export const storeConsentRequest = (request: ConsentRequest): void => {
  try {
    sessionStorage.setItem(
      CONSENT_REQUEST_STORAGE_KEY,
      JSON.stringify({
        authorizationId: request.authorizationId,
        state: request.state || '',
        storedAt: new Date().toISOString(),
      }),
    );
  } catch {
    // Storage unavailable; verification still checks account identity.
  }
};

export const readStoredConsentRequest = (): StoredConsentRequest | null => {
  try {
    const raw = sessionStorage.getItem(CONSENT_REQUEST_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.authorizationId !== 'string') return null;
    return {
      authorizationId: parsed.authorizationId,
      state: typeof parsed.state === 'string' ? parsed.state : '',
      storedAt: typeof parsed.storedAt === 'string' ? parsed.storedAt : '',
    };
  } catch {
    return null;
  }
};

export const clearStoredConsentRequest = (): void => {
  try {
    sessionStorage.removeItem(CONSENT_REQUEST_STORAGE_KEY);
  } catch {
    // Ignore.
  }
};

/** The scopes requested by the client, from either API shape. */
export const scopesFromDetails = (details: any): string[] => {
  if (!details || typeof details !== 'object') return [];
  const raw = Array.isArray(details.scopes)
    ? details.scopes
    : Array.isArray(details.scope)
      ? details.scope
      : typeof details.scope === 'string'
        ? details.scope.split(/\s+/)
        : [];
  return Array.from(new Set(raw.map((scope: unknown) => String(scope || '').trim()).filter(Boolean)));
};

/**
 * Verifies that this exact request was started in this browser session and is
 * for the signed-in account. Any mismatch refuses the request.
 */
export const verifyConsentRequest = ({
  request,
  stored,
  detailsUserId,
  sessionUserId,
}: {
  request: ConsentRequest;
  stored: StoredConsentRequest | null;
  detailsUserId?: string | null;
  sessionUserId?: string | null;
}): { ok: boolean; error: string | null } => {
  if (!request.authorizationId) {
    return { ok: false, error: 'This consent link is missing its authorization id. Start again from your AI app.' };
  }
  if (detailsUserId && sessionUserId && String(detailsUserId) !== String(sessionUserId)) {
    return {
      ok: false,
      error: 'This consent request was started for a different account. Start the connection again from your AI app.',
    };
  }
  if (stored && stored.authorizationId && stored.authorizationId !== request.authorizationId) {
    return {
      ok: false,
      error: 'This consent request does not match the request started in this browser. Start again from your AI app.',
    };
  }
  if (request.state || (stored && stored.state)) {
    if (!request.state || !stored || !stored.state || stored.state !== request.state) {
      return {
        ok: false,
        error: 'This consent request failed its browser-session state check. Start again from your AI app.',
      };
    }
  }
  return { ok: true, error: null };
};
