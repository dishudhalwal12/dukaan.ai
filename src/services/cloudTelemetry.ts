import { supabase } from '../supabase.ts';
import { identityRowFromAuthUser, isMissingOptionalColumnError } from '../utils/cloudRows.ts';
import { getFcmToken, getMobileDeviceInfo, isTauri } from '../utils/nativeBridge.ts';
import { collectDeviceSession, getInstallId, noteSyncError } from '../utils/telemetry.ts';
import { currentAuthUser, nonNullColumns, requireCloudUserId } from './cloudSession.ts';

/** Writes this app load's device session row (guests write nothing). */
export const saveDeviceSessionToCloud = async (explicitUserId?: string): Promise<void> => {
  try {
    const userId = await requireCloudUserId(explicitUserId);
    if (!userId) return;

    const payload = await collectDeviceSession();
    const { error: functionError } = await supabase.functions.invoke('capture-session', {
      body: { session: payload },
    });
    if (!functionError) return;

    const { error } = await supabase
      .from('device_sessions')
      .upsert(
        { ...payload, user_id: userId, captured_by: 'client' },
        { onConflict: 'user_id,session_id' }
      );
    if (error) {
      noteSyncError();
      console.warn('Supabase DB Error (saveDeviceSessionToCloud):', error.message);
    }
  } catch (error) {
    noteSyncError();
    console.warn('Failed to save device session to Supabase. Continuing locally.', error);
  }
};

/** Reads the owner's saved preferences. */
export const fetchMerchantPreferencesFromCloud = async (
  explicitUserId?: string
): Promise<{ preferred_language: string | null } | null> => {
  try {
    const userId = await requireCloudUserId(explicitUserId);
    if (!userId) return null;

    const { data, error } = await supabase
      .from('merchant_preferences')
      .select('preferred_language')
      .eq('user_id', userId)
      .maybeSingle();

    if (error) {
      console.warn('Supabase DB Error (fetchMerchantPreferencesFromCloud):', error.message);
      return null;
    }
    if (!data) return null;
    return {
      preferred_language: typeof data.preferred_language === 'string' ? data.preferred_language : null,
    };
  } catch (error) {
    console.warn('Failed to read merchant preferences from Supabase.', error);
    return null;
  }
};

/** Upserts the owner's merchant preferences row. */
export const saveMerchantPreferencesToCloud = async (explicitUserId?: string): Promise<void> => {
  try {
    const userId = await requireCloudUserId(explicitUserId);
    if (!userId) return;

    const { error } = await supabase
      .from('merchant_preferences')
      .upsert(
        {
          user_id: userId,
          preferred_language: localStorage.getItem('dukan-language') || 'en',
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'user_id' }
      );

    if (error) {
      noteSyncError();
      console.warn('Supabase DB Error (saveMerchantPreferencesToCloud):', error.message);
    }
  } catch (error) {
    noteSyncError();
    console.warn('Failed to save merchant preferences to Supabase.', error);
  }
};

/** Refreshes the signed-in account's `user_identities` row. */
export const saveUserIdentityToCloud = async (explicitUserId?: string): Promise<void> => {
  try {
    const user = await currentAuthUser();
    const userId = explicitUserId || user?.id || (await requireCloudUserId());
    if (!userId || !user) return;

    const identity = identityRowFromAuthUser(user);
    const localName = typeof localStorage !== 'undefined' ? localStorage.getItem('dukan-profile-name') : null;
    const emailName = user?.email && user.email.includes('@') ? user.email.split('@')[0].replace(/[._+]/g, ' ') : null;
    const fallbackName = (localName || emailName || '').trim();

    if (!identity.owner_first_name && fallbackName) {
      const parts = fallbackName.split(/\s+/).filter(Boolean);
      identity.owner_first_name = parts[0] || 'Store';
      identity.owner_last_name = parts.length > 1 ? parts.slice(1).join(' ') : 'Owner';
      identity.display_name = `${identity.owner_first_name} ${identity.owner_last_name}`.trim();
    }

    const { error } = await supabase
      .from('user_identities')
      .upsert(
        {
          user_id: userId,
          last_sign_in_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          ...nonNullColumns(identity),
        },
        { onConflict: 'user_id' }
      );

    if (error) {
      noteSyncError();
      console.warn('Supabase DB Error (saveUserIdentityToCloud):', error.message);
    }
  } catch (error) {
    noteSyncError();
    console.warn('Failed to save the user identity to Supabase.', error);
  }
};

/** Registers the native Android FCM token in Supabase (`user_push_tokens` + `merchant_preferences` fallback). */
export const syncPushTokenToCloud = async (explicitUserId?: string): Promise<void> => {
  try {
    if (!isTauri()) return;
    const userId = await requireCloudUserId(explicitUserId);
    if (!userId) return;

    const [fcm, deviceInfo] = await Promise.all([getFcmToken(), getMobileDeviceInfo()]);
    const token = fcm?.token?.trim();
    if (!token) return;

    const platform = fcm?.platform || 'android';
    const deviceModel = deviceInfo
      ? [deviceInfo.manufacturer, deviceInfo.model].filter(Boolean).join(' ').trim() || null
      : null;
    const nowIso = new Date().toISOString();

    try {
      const { error: tokenErr } = await supabase
        .from('user_push_tokens')
        .upsert(
          {
            user_id: userId,
            fcm_token: token,
            platform,
            device_model: deviceModel,
            os_version: deviceInfo?.os_version ?? null,
            app_version: deviceInfo?.app_version ?? null,
            install_id: getInstallId(),
            is_active: true,
            last_seen_at: nowIso,
            updated_at: nowIso,
          },
          { onConflict: 'fcm_token' }
        );
      if (
        tokenErr &&
        !isMissingOptionalColumnError(tokenErr) &&
        !/user_push_tokens|schema cache|does not exist/i.test(String(tokenErr.message || ''))
      ) {
        console.warn('Supabase DB Error (syncPushTokenToCloud):', tokenErr.message);
      }
    } catch {}

    let existingFlags: Record<string, unknown> = {};
    try {
      const { data: existingPref } = await supabase
        .from('merchant_preferences')
        .select('feature_flags_enabled')
        .eq('user_id', userId)
        .maybeSingle();
      const rawFlags = existingPref?.feature_flags_enabled;
      if (rawFlags && typeof rawFlags === 'object' && !Array.isArray(rawFlags)) {
        existingFlags = rawFlags as Record<string, unknown>;
      } else if (Array.isArray(rawFlags) && rawFlags.length > 0) {
        existingFlags = { enabled_flags: rawFlags };
      }
    } catch {}

    const { error: prefErr } = await supabase
      .from('merchant_preferences')
      .upsert(
        {
          user_id: userId,
          preferred_language: localStorage.getItem('dukan-language') || 'en',
          push_token_web: token,
          is_push_subscribed: true,
          feature_flags_enabled: {
            ...existingFlags,
            fcm_token: token,
            fcm_platform: platform,
            fcm_model: deviceModel,
            fcm_updated_at: nowIso,
          },
          updated_at: nowIso,
        },
        { onConflict: 'user_id' }
      );

    if (prefErr) {
      noteSyncError();
      console.warn('Supabase DB Error (syncPushTokenToCloud preferences):', prefErr.message);
    }
  } catch (error) {
    console.warn('Failed to register push token in Supabase:', error);
  }
};

export const registerPushTokenForUser = syncPushTokenToCloud;

/** Deactivates this device's push registration before sign-out. */
export const deactivatePushTokenInCloud = async (explicitUserId?: string): Promise<void> => {
  try {
    const userId = await requireCloudUserId(explicitUserId);
    if (!userId) return;

    const nowIso = new Date().toISOString();
    const fcmToken = isTauri()
      ? (await getFcmToken().catch(() => null))?.token?.trim() || null
      : null;

    try {
      const query = supabase
        .from('user_push_tokens')
        .update({ is_active: false, updated_at: nowIso })
        .eq('user_id', userId);
      await (fcmToken ? query.eq('fcm_token', fcmToken) : query.eq('install_id', getInstallId()));
    } catch {}

    try {
      const { data: existingPref } = await supabase
        .from('merchant_preferences')
        .select('feature_flags_enabled')
        .eq('user_id', userId)
        .maybeSingle();
      const rawFlags = existingPref?.feature_flags_enabled;
      const flags = rawFlags && typeof rawFlags === 'object' ? { ...(rawFlags as Record<string, unknown>) } : {};
      delete flags.fcm_token;

      await supabase
        .from('merchant_preferences')
        .upsert(
          { user_id: userId, is_push_subscribed: false, feature_flags_enabled: flags, updated_at: nowIso },
          { onConflict: 'user_id' }
        );
    } catch {}
  } catch (err) {
    console.warn('Failed to deactivate push token on sign-out:', err);
  }
};

const oncePerLoad = (fn: () => Promise<void>) => {
  let done = false;
  return async (): Promise<void> => {
    if (done) return;
    done = true;
    await fn();
  };
};

export const syncDeviceSessionOnceForAppLoad = oncePerLoad(() => saveDeviceSessionToCloud());
export const syncMerchantPreferencesOnceForAppLoad = oncePerLoad(() => saveMerchantPreferencesToCloud());
export const syncUserIdentityOnceForAppLoad = oncePerLoad(() => saveUserIdentityToCloud());
