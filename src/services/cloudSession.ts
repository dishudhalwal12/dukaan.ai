import { supabase, isSupabaseConfigured } from '../supabase.ts';
import type { User } from './auth.ts';

/**
 * Resolves the active user ID from explicit argument, Supabase session, or localStorage cache.
 */
export const resolveActiveUserId = async (explicitUserId?: string): Promise<string | null> => {
  if (explicitUserId) return explicitUserId;
  try {
    const { data: { session } } = await supabase.auth.getSession();
    if (session?.user?.id) return session.user.id;
  } catch {}
  try {
    const cached = localStorage.getItem('dukan-auth-user');
    if (cached) {
      const parsed = JSON.parse(cached);
      if (parsed?.id) return parsed.id;
    }
  } catch {}
  return null;
};

/** Returns null when Supabase is unconfigured or no authenticated user is present. */
export const requireCloudUserId = async (explicitUserId?: string): Promise<string | null> => {
  if (!isSupabaseConfigured()) return null;
  return resolveActiveUserId(explicitUserId);
};

/** Returns the signed-in auth user (metadata included), or null for guest/cached sessions. */
export const currentAuthUser = async (): Promise<User | null> => {
  try {
    const { data: { session } } = await supabase.auth.getSession();
    return session?.user ?? null;
  } catch {
    return null;
  }
};

/** Drops null/undefined values so upserts never overwrite populated columns with null. */
export const nonNullColumns = (columns: Record<string, unknown>): Record<string, unknown> => {
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(columns)) {
    if (value !== null && value !== undefined) kept[key] = value;
  }
  return kept;
};
