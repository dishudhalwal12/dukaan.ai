import type { User, EmailOtpType } from '@supabase/supabase-js';
import { supabase, isSupabaseConfigured } from '../supabase.ts';
import { clearFreshSignIn, markFreshSignIn } from '../utils/authOutcome.ts';
import { CONFIRM_TYPES, parseConfirmationStatus } from '../utils/confirmLink.ts';
import { shouldAbandonPendingOAuth, shouldIgnoreFocusSession, urlCarriesOAuthCallback } from '../utils/oauthState.ts';
import { isTauri, openExternalUrl } from '../utils/nativeBridge.ts';

const PUBLIC_WEB_REDIRECT = 'https://dukaan-ai-hypnexis.vercel.app/';
const TAURI_OAUTH_REDIRECT = 'dukaan://auth/callback';

export type { User };

export interface AuthResult {
  user: User | null;
  /** Null when the project requires email confirmation \u2014 the account exists but is not signed in. */
  session?: unknown | null;
  error?: string | null;
  /**
   * Supabase's machine-readable reason and HTTP status, kept beside the message
   * so the UI can branch on `invalid_credentials` instead of matching English
   * text. Both are optional: a thrown exception has neither.
   */
  code?: string | null;
  status?: number | null;
}

/** The failure half of an `AuthResult`, with the provider's code kept. */
const failure = (error: { message?: string; code?: string; status?: number } | null | undefined): AuthResult => ({
  user: null,
  error: error?.message ?? null,
  code: error?.code ?? null,
  status: typeof error?.status === 'number' ? error.status : null,
});

/** Set while a Google sign-in has left the page and has not come back yet. */
export const OAUTH_IN_PROGRESS_KEY = 'dukan-oauth-in-progress';
const HANDLED_CODES_STORAGE_KEY = 'dukan-handled-oauth-codes';

let oauthExchangeInFlight = false;

export const setOAuthExchangeInFlight = (active: boolean): void => {
  oauthExchangeInFlight = active;
};

export const isOAuthExchangeInFlight = (): boolean => oauthExchangeInFlight;

export const hasHandledOAuthCode = (code: string): boolean => {
  if (!code) return false;
  try {
    const raw = sessionStorage.getItem(HANDLED_CODES_STORAGE_KEY);
    const list: string[] = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) && list.includes(code);
  } catch {
    return false;
  }
};

export const markHandledOAuthCode = (code: string): void => {
  if (!code) return;
  try {
    const raw = sessionStorage.getItem(HANDLED_CODES_STORAGE_KEY);
    const list: string[] = raw ? JSON.parse(raw) : [];
    const next = Array.from(new Set([...(Array.isArray(list) ? list : []), code])).slice(-10);
    sessionStorage.setItem(HANDLED_CODES_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage unavailable
  }
};

export const isOAuthPending = (): boolean => {
  try {
    return localStorage.getItem(OAUTH_IN_PROGRESS_KEY) === 'true';
  } catch {
    return false;
  }
};

export const clearOAuthPending = (): void => {
  try {
    localStorage.removeItem(OAUTH_IN_PROGRESS_KEY);
  } catch {
    // Storage unavailable — the marker simply was never set.
  }
};

/**
 * Writes off a Google sign-in that never returned, and says whether it did.
 *
 * Called when the app regains focus. Without it the marker stays set for the
 * rest of the session, the sign-in button keeps spinning, and every later load
 * has to guess whether a redirect is "still going".
 */
export const abandonPendingOAuth = (hasSession: boolean): boolean => {
  const pending = isOAuthPending();
  const callbackInUrl = typeof window !== 'undefined' && urlCarriesOAuthCallback(window.location.href);
  if (!shouldAbandonPendingOAuth({ pending, callbackInUrl, hasSession })) return false;
  clearOAuthPending();
  return true;
};

/**
 * Initiates Google OAuth sign-in via Supabase.
 * In a browser, this redirects to Google consent and returns to the current URL.
 */
export const signInWithGoogle = async (): Promise<AuthResult> => {
  try {
    if (!isSupabaseConfigured()) {
      return {
        user: null,
        error: 'Supabase credentials are not configured in your environment. You can continue as Guest.',
      };
    }

    // Set flag so App knows an OAuth redirect is underway and won't pop up the modal prematurely
    localStorage.setItem('dukan-oauth-in-progress', 'true');

    const inTauri = isTauri();
    const { data, error } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo: inTauri ? TAURI_OAUTH_REDIRECT : (window.location.origin + window.location.pathname),
        skipBrowserRedirect: inTauri,
        // Deliberately no `prompt: 'consent'`: forcing the consent screen on
        // every sign-in gave the shopkeeper one extra window to close, and
        // closing it is what used to leave the button spinning.
        queryParams: {
          access_type: 'offline',
        },
      },
    });

    if (error) {
      localStorage.removeItem('dukan-oauth-in-progress');
      console.warn('Supabase Google Auth Error:', error.message);
      return { user: null, error: error.message };
    }

    if (inTauri && data?.url) {
      await openExternalUrl(data.url);
    }

    return { user: null, error: null };
  } catch (error: any) {
    localStorage.removeItem('dukan-oauth-in-progress');
    console.warn('Supabase Google Auth Exception:', error);
    return { user: null, error: error?.message || 'Failed to initiate Google authentication.' };
  }
};

/**
 * Sign up a new user with email and password via Supabase Auth.
 */
export const signUpWithEmail = async (
  email: string, 
  password: string,
  fullName?: string
): Promise<AuthResult> => {
  try {
    if (!isSupabaseConfigured()) {
      return {
        user: null,
        error: 'Supabase credentials are not configured in your environment. You can continue as Guest.',
      };
    }

    // Marked before the request goes out: supabase-js notifies auth listeners
    // before the sign-in promise resolves, so marking afterwards can be too
    // late — and leaves the marker behind for a later reload to consume.
    markFreshSignIn();

    let derived = fullName?.trim();
    if (!derived && typeof localStorage !== 'undefined') {
      derived = localStorage.getItem('dukan-profile-name') || '';
    }
    if (!derived && email.includes('@')) {
      const userPart = email.split('@')[0].replace(/[._+]/g, ' ');
      derived = userPart.charAt(0).toUpperCase() + userPart.slice(1);
    }
    const parts = (derived || 'Store Owner').split(/\s+/).filter(Boolean);
    const firstName = parts[0] || 'Store';
    const lastName = parts.length > 1 ? parts.slice(1).join(' ') : 'Owner';
    const cleanFullName = `${firstName} ${lastName}`.trim();

    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('dukan-profile-name', cleanFullName);
    }

    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: {
        data: {
          full_name: cleanFullName,
          name: cleanFullName,
          first_name: firstName,
          last_name: lastName,
        },
        emailRedirectTo: isTauri() ? PUBLIC_WEB_REDIRECT : (window.location.origin + window.location.pathname),
      },
    });

    if (error) {
      console.warn('Supabase Auth Error (SignUp):', error.message);
      clearFreshSignIn();
      return failure(error);
    }

    // Only a session means the user is actually signed in. Without one the
    // project requires email confirmation, and caching an identity here would
    // make the app believe it is authenticated with no way to act.
    if (data.session) {
      if (data.user) {
        localStorage.setItem('dukan-auth-user', JSON.stringify({
          id: data.user.id,
          email: data.user.email,
        }));
        localStorage.removeItem('dukan-guest-mode');
      }
    } else {
      clearFreshSignIn();
    }

    return { user: data.user, error: null, session: data.session };
  } catch (error: any) {
    clearFreshSignIn();
    console.warn('Supabase Auth Exception (SignUp):', error);
    return { user: null, error: error?.message || 'An unexpected error occurred during sign up.' };
  }
};

/**
 * Sign in an existing user with email and password via Supabase Auth.
 */
export const signInWithEmail = async (
  email: string, 
  password: string
): Promise<AuthResult> => {
  try {
    if (!isSupabaseConfigured()) {
      return {
        user: null,
        error: 'Supabase credentials are not configured in your environment. You can continue as Guest.',
      };
    }

    markFreshSignIn();

    const { data, error } = await supabase.auth.signInWithPassword({
      email,
      password,
    });

    if (error) {
      console.warn('Supabase Auth Error (SignIn):', error.message);
      clearFreshSignIn();
      return failure(error);
    }

    if (data.session) {
      if (data.user) {
        localStorage.setItem('dukan-auth-user', JSON.stringify({
          id: data.user.id,
          email: data.user.email,
        }));
        localStorage.removeItem('dukan-guest-mode');
      }
    } else {
      clearFreshSignIn();
    }

    return { user: data.user, error: null, session: data.session };
  } catch (error: any) {
    clearFreshSignIn();
    console.warn('Supabase Auth Exception (SignIn):', error);
    return { user: null, error: error?.message || 'An unexpected error occurred during sign in.' };
  }
};

/**
 * Sign out the currently authenticated user.
 */
export const signOutUser = async (): Promise<boolean> => {
  try {
    localStorage.removeItem('dukan-auth-user');
    localStorage.removeItem('dukan-oauth-in-progress');

    if (!isSupabaseConfigured()) {
      return true;
    }

    const { error } = await supabase.auth.signOut();
    if (error) {
      console.warn('Supabase Auth Error (SignOut):', error.message);
      return false;
    }
    return true;
  } catch (error) {
    console.warn('Supabase Auth Exception (SignOut):', error);
    return false;
  }
};

/**
 * Get current authenticated user session if present.
 */
export const getCurrentUser = async (): Promise<User | null> => {
  try {
    if (!isSupabaseConfigured()) return null;
    const { data: { user } } = await supabase.auth.getUser();
    return user;
  } catch {
    return null;
  }
};

export interface AuthReport {
  /**
   * Whether this report is proof of who the user is.
   *
   * A `getSession()` answer of "no session" is NOT proof. The shell boots from
   * the cached identity, and that request can answer long after the page has
   * painted as signed in — or after a session it has not seen yet was stored by
   * a token refresh. Treating that answer as a sign-out made the app drop its
   * cache and hard-reload underneath an order popup. Only a session Supabase
   * accepted, or an explicit SIGNED_OUT, is proof.
   */
  confirmed: boolean;
}

/**
 * Listen to auth state changes in Supabase and notify callbacks.
 * Automatically cleans OAuth query/hash tokens from URL and caches active user.
 */
export const listenToAuthState = (
  callback: (user: User | null, report?: AuthReport) => void,
): (() => void) => {
  try {
    if (!isSupabaseConfigured()) {
      callback(null, { confirmed: true });
      return () => {};
    }

    const cleanOAuthUrl = () => {
      const hasCode = window.location.search.includes('code=');
      const hasHash = window.location.hash.includes('access_token=');
      const hasError = window.location.search.includes('error=') || window.location.hash.includes('error=');
      if (hasCode || hasHash || hasError) {
        const cleanUrl = window.location.origin + window.location.pathname;
        window.history.replaceState({}, document.title, cleanUrl);
      }
    };

    // The last identity handed to the callback. A foreground re-check compares
    // against it so it can report a real change without re-running the caller's
    // sign-in sync on every app switch.
    let lastUserId: string | null = null;
    let hasDelivered = false;
    let lastConfirmed = true;
    let disposed = false;

    /** Caches the identity, reports it, and remembers it. */
    const deliver = (user: User | null, confirmed = true) => {
      lastUserId = user?.id ?? null;
      lastConfirmed = confirmed;
      hasDelivered = true;
      if (user) {
        localStorage.setItem('dukan-auth-user', JSON.stringify({
          id: user.id,
          email: user.email,
        }));
        localStorage.removeItem('dukan-guest-mode');
        localStorage.removeItem('dukan-oauth-in-progress');
      } else if (confirmed) {
        // Only a confirmed sign-out may erase the cached identity. An
        // unconfirmed "no session yet" must leave it alone: it is what the
        // shell reads on the next boot, and wiping it made a signed-in
        // shopkeeper look like a guest.
        localStorage.removeItem('dukan-auth-user');
      }
      // Cleaned on both branches. A refused callback leaves `error=...` in the
      // URL, and leaving it there re-raised the same toast on every reload.
      cleanOAuthUrl();
      callback(user, { confirmed });
    };

    /**
     * Delivery dedupe. The callback's owner re-runs the whole login sync per
     * delivery, so a TOKEN_REFRESHED (or USER_UPDATED) for the user already
     * delivered, and the INITIAL_SESSION/getSession pair answering the same
     * initial question twice, must not re-deliver. Delivery happens on the
     * first answer, on an identity change, on SIGNED_IN/SIGNED_OUT, and when
     * a previously unconfirmed "no session" becomes a confirmed sign-out.
     */
    const maybeDeliver = (user: User | null, confirmed: boolean, event?: string) => {
      if (disposed) return;
      if (!hasDelivered) {
        deliver(user, confirmed);
        return;
      }
      if ((user?.id ?? null) !== lastUserId) {
        deliver(user, confirmed);
        return;
      }
      if (!user) {
        if (confirmed && !lastConfirmed) deliver(null, true);
        return;
      }
      if (event === 'SIGNED_IN') deliver(user, confirmed);
    };

    // 1. Initial session check. A stored session is only a cached claim, so
    //    when no OAuth exchange owns it right now, ask the server once
    //    (`getUser`): an explicit 401 means the claim is dead — deliver a
    //    confirmed sign-out (which clears the cached identity) instead of
    //    painting a phantom signed-in/synced shell. Any other outcome
    //    (server confirms, or the network simply cannot answer) keeps the
    //    cached-session behaviour exactly as before.
    supabase.auth.getSession().then(async ({ data: { session } }) => {
      if (disposed) return;
      if (session?.user) {
        const exchangeOwnsSession =
          isOAuthPending() ||
          isOAuthExchangeInFlight() ||
          urlCarriesOAuthCallback(window.location.href);
        if (!exchangeOwnsSession) {
          try {
            // Bounded check: a hung network must not delay (or lose) the
            // cached-session delivery — on timeout, fall through to it.
            let timer: ReturnType<typeof setTimeout> | undefined;
            const timeout = new Promise<'timeout'>((resolve) => {
              timer = setTimeout(() => resolve('timeout'), 3000);
            });
            const check = await Promise.race([supabase.auth.getUser(), timeout]);
            if (timer) clearTimeout(timer);
            if (disposed) return;
            if (check !== 'timeout') {
              const { data: { user }, error } = check;
              if (error && (error as { status?: number }).status === 401) {
                maybeDeliver(null, true, 'GET_USER_401');
                return;
              }
              if (user) {
                maybeDeliver(user, true, 'INITIAL_SESSION');
                return;
              }
            }
          } catch {
            // Offline/unreachable: fall through to the cached session.
          }
        }
        maybeDeliver(session.user, true, 'INITIAL_SESSION');
      } else {
        // If no active session and not in the middle of OAuth redirect, notify
        // null — unconfirmed, because this answer only says "not yet here".
        const isOAuth = window.location.search.includes('code=') || window.location.hash.includes('access_token=');
        if (!isOAuth) {
          maybeDeliver(null, false, 'INITIAL_SESSION');
        }
      }
    }).catch(() => {
      maybeDeliver(null, false, 'INITIAL_SESSION');
    });

    // 2. Realtime auth state listener
    const { data: { subscription } } = supabase.auth.onAuthStateChange(async (event, session) => {
      console.log('Supabase Auth Event:', event, session?.user?.email);

      if (session?.user) {
        maybeDeliver(session.user, true, event);
      } else if (event === 'SIGNED_OUT') {
        maybeDeliver(null, true, event);
      }
    });

    // 3. Re-check on the way back into the app. A backgrounded phone misses
    // token refreshes and sign-outs while it sleeps, and a confirmation finished
    // elsewhere lands on the server, not here — so the page that was painted
    // hours ago has to ask again. Only a real change is reported.
    const onForeground = () => {
      if (document.visibilityState !== 'visible') return;
      supabase.auth.getSession().then(({ data: { session } }) => {
        if (disposed) return;
        const user = session?.user ?? null;
        // Returning from Google is not a sign-out. While a redirect is pending
        // or its callback is still in the URL, the exchange owns the session and
        // a "no session yet" answer here is a race — one that used to drop the
        // cached account and hard-reload the page.
        if (shouldIgnoreFocusSession({
          pending: isOAuthPending(),
          callbackInUrl: urlCarriesOAuthCallback(window.location.href),
          hasSession: Boolean(user),
        })) {
          return;
        }
        if ((user?.id ?? null) === lastUserId) return;
        // Unconfirmed when there is no user: a foreground re-check that finds no
        // session may merely have raced a refresh, and must not be read as a
        // sign-out. A session it does find is proof.
        deliver(user, Boolean(user));
      }).catch(() => {});
    };
    document.addEventListener('visibilitychange', onForeground);
    window.addEventListener('focus', onForeground);

    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', onForeground);
      window.removeEventListener('focus', onForeground);
      subscription.unsubscribe();
    };
  } catch (error) {
    console.warn('Supabase Auth Error (Listen):', error);
    return () => {};
  }
};

/**
 * Resends the signup confirmation email for a pending user account.
 */
export const resendConfirmationEmail = async (
  email: string
): Promise<{ success: boolean; error?: string | null }> => {
  try {
    if (!isSupabaseConfigured()) {
      return {
        success: false,
        error: 'Supabase credentials are not configured in your environment.',
      };
    }

    const { error } = await supabase.auth.resend({
      type: 'signup',
      email,
      options: {
        emailRedirectTo: isTauri() ? PUBLIC_WEB_REDIRECT : (window.location.origin + window.location.pathname),
      },
    });

    if (error) {
      console.warn('Supabase Auth Resend Error:', error.message);
      return { success: false, error: error.message };
    }

    return { success: true, error: null };
  } catch (error: any) {
    console.warn('Supabase Auth Resend Exception:', error);
    return { success: false, error: error?.message || 'Failed to resend confirmation email.' };
  }
};

/**
 * Verifies an email-confirmation link, whichever browser or device opened it.
 *
 * The email points at our own route with `token_hash`, and `verifyOtp` needs no
 * PKCE `code_verifier` for it — unlike the default ConfirmationURL, whose
 * verifier lives in the browser that STARTED the signup. That is the whole
 * reason a link tapped inside Gmail's in-app webview (or on another device) can
 * complete here.
 *
 * A link type this app does not own (recovery, invite) is refused by name rather
 * than handed to Supabase, so a recovery link can never be spent as a signup
 * confirmation.
 */
export const confirmEmail = async (
  tokenHash: string,
  type: string
): Promise<{ user: User | null; error: string | null }> => {
  if (!(CONFIRM_TYPES as readonly string[]).includes(type)) {
    return {
      user: null,
      error: `This is a "${type || 'unknown'}" link, which this app does not handle.`,
    };
  }

  if (!tokenHash) {
    return { user: null, error: 'This confirmation link is missing its token.' };
  }

  try {
    if (!isSupabaseConfigured()) {
      return {
        user: null,
        error: 'Supabase credentials are not configured in your environment. You can continue as Guest.',
      };
    }

    const { data, error } = await supabase.auth.verifyOtp({
      type: type as EmailOtpType,
      token_hash: tokenHash,
    });

    if (error) {
      console.warn('Supabase Auth Error (ConfirmEmail):', error.message);
      return { user: null, error: error.message };
    }

    // The link landed here, so this browser now holds the session. Caching the
    // identity lets the shell pick the sign-in up without another round trip.
    if (data.user) {
      localStorage.setItem('dukan-auth-user', JSON.stringify({
        id: data.user.id,
        email: data.user.email,
      }));
      localStorage.removeItem('dukan-guest-mode');
    }

    return { user: data.user, error: null };
  } catch (error: any) {
    console.warn('Supabase Auth Exception (ConfirmEmail):', error);
    return { user: null, error: error?.message || 'Failed to confirm this email link.' };
  }
};

/**
 * Whether the account for `email` has confirmed, asked of the server rather than
 * of local storage.
 *
 * This is what makes a confirmation on one device visible on another: the
 * session the link created lives only in the browser that opened it, so a device
 * still waiting has to ask. A failure to ask is reported as "not confirmed yet"
 * and simply polled again — it is never surfaced as an error.
 *
 * Deliberately tokenless (Batch 4 restored the endpoint to an unauthenticated
 * one-bit answer: `{ confirmed: boolean }`): the device polling here has NO
 * session by definition — an unconfirmed user cannot sign in — so requiring a
 * bearer token made the intended caller always get false. supabase-js still
 * attaches the anon key/apikey header itself; the endpoint ignores identity
 * and answers only the one bit, throttled server-side.
 */
export const getEmailConfirmationStatus = async (email: string): Promise<boolean> => {
  try {
    if (!isSupabaseConfigured()) return false;
    const normalized = email?.trim().toLowerCase() || '';
    if (!normalized || !normalized.includes('@')) return false;

    const { data, error } = await supabase.functions.invoke('email-confirmation-status', {
      body: { email: normalized },
    });

    if (error) {
      console.warn('Supabase Status Error (email-confirmation-status):', error.message);
      return false;
    }

    return parseConfirmationStatus(data);
  } catch (error) {
    console.warn('Failed to read the email confirmation status.', error);
    return false;
  }
};

/**
 * Reads any error parameters left in the URL hash or query string after an auth callback (e.g. expired link).
 */
export const getAuthUrlError = (): string | null => {
  try {
    if (typeof window === 'undefined') return null;
    const searchParams = new URLSearchParams(window.location.search);
    const hashString = window.location.hash.startsWith('#')
      ? window.location.hash.substring(1)
      : window.location.hash;
    const hashParams = new URLSearchParams(hashString);

    const errorDesc = searchParams.get('error_description') || hashParams.get('error_description');
    if (errorDesc) {
      return decodeURIComponent(errorDesc.replace(/\+/g, ' '));
    }
    const errorMsg = searchParams.get('error') || hashParams.get('error');
    if (errorMsg) {
      return decodeURIComponent(errorMsg.replace(/\+/g, ' '));
    }
    return null;
  } catch {
    return null;
  }
};
