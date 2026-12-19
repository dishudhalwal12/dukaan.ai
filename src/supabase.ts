import { createClient, SupabaseClient } from '@supabase/supabase-js';

// Values come from .env (see .env.example). Placeholders keep createClient()
// constructible when Supabase is not configured; every caller guards against
// that case with isSupabaseConfigured(), so the app falls back to local-only
// guest mode instead of touching the network.
const PLACEHOLDER_SUPABASE_URL = 'https://placeholder-project.supabase.co';
const PLACEHOLDER_SUPABASE_ANON_KEY = 'placeholder-anon-key';

// Optional chaining and a guard on window keep this module importable outside a
// browser (the AI fallback gate test loads it under plain node).
const supabaseUrl = import.meta.env?.VITE_SUPABASE_URL || PLACEHOLDER_SUPABASE_URL;
const supabaseAnonKey = import.meta.env?.VITE_SUPABASE_ANON_KEY || PLACEHOLDER_SUPABASE_ANON_KEY;

export const isSupabaseConfigured = (): boolean => {
  return (
    Boolean(supabaseUrl) &&
    Boolean(supabaseAnonKey) &&
    supabaseUrl !== PLACEHOLDER_SUPABASE_URL &&
    supabaseAnonKey !== PLACEHOLDER_SUPABASE_ANON_KEY
  );
};

/**
 * Build a Supabase client with its own auth storage.
 *
 * The merchant app and the OAuth consent page must not share a session:
 * signing in as a customer on /oauth/consent used to overwrite the
 * shopkeeper's session under the same localStorage key, which logged the
 * dashboard out of its own shop and hid that shop's MCP orders.
 */
const authStorage = (): Storage | undefined => {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) return window.sessionStorage;
  } catch {
    // Storage can be disabled (private mode / sandboxed iframe).
  }
  try {
    if (typeof globalThis !== 'undefined' && (globalThis as any).sessionStorage) {
      return (globalThis as any).sessionStorage as Storage;
    }
  } catch {
    // Ignore.
  }
  return undefined;
};

export const createIsolatedSupabaseClient = (storageKey: string): SupabaseClient =>
  createClient(supabaseUrl, supabaseAnonKey, {
    auth: {
      persistSession: true,
      // A refresh token is never persisted in localStorage: storage is
      // tab-scoped sessionStorage, and the CSP only allows same-origin scripts.
      autoRefreshToken: true,
      detectSessionInUrl: true,
      storage: authStorage(),
      storageKey,
      flowType: 'pkce',
    },
  });

// Initialize Supabase Client with tab-scoped storage and PKCE flow.
export const supabase: SupabaseClient = createIsolatedSupabaseClient('dukan_supabase_auth_token');
export const consentSupabase: SupabaseClient = createIsolatedSupabaseClient('dukan_oauth_consent_auth_token');
