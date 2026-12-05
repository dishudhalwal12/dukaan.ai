import { supabase, isSupabaseConfigured } from '../supabase.ts';
import { Order, Product } from '../types.ts';
import { staleExternalIds } from '../utils/catalogSync.js';
import {
  isMissingOptionalColumnError,
  orderRowFromOrder,
  ownerColumnsFromAuthUser,
  stripOptionalOrderColumns,
} from '../utils/cloudRows.ts';
import { getStoredStoreLocation, StoreLocation } from '../utils/location.ts';
import { isMcpOrderId } from '../utils/orderOwnership.ts';
import { noteSyncError } from '../utils/telemetry.ts';
import { isSignupAfterCutoff } from '../utils/walkthroughGate.js';
import type { User } from './auth.ts';
import { currentAuthUser, nonNullColumns, requireCloudUserId, resolveActiveUserId } from './cloudSession.ts';
import {
  fetchMerchantPreferencesFromCloud,
  saveMerchantPreferencesToCloud,
} from './cloudTelemetry.ts';

export { resolveActiveUserId } from './cloudSession.ts';
export {
  deactivatePushTokenInCloud,
  fetchMerchantPreferencesFromCloud,
  registerPushTokenForUser,
  saveDeviceSessionToCloud,
  saveMerchantPreferencesToCloud,
  saveUserIdentityToCloud,
  syncDeviceSessionOnceForAppLoad,
  syncMerchantPreferencesOnceForAppLoad,
  syncPushTokenToCloud,
  syncUserIdentityOnceForAppLoad,
} from './cloudTelemetry.ts';

/** Decides whether this session belongs to a post-walkthrough signup. */
export const isNewSignupForWalkthrough = async (): Promise<boolean> => {
  if (!isSupabaseConfigured()) return false;
  const user = await currentAuthUser();
  if (!user) return false;

  try {
    const { data, error } = await supabase
      .from('user_identities')
      .select('signup_at')
      .eq('user_id', user.id)
      .maybeSingle();
    if (error) return false;
    return isSignupAfterCutoff(data?.signup_at ?? user.created_at);
  } catch {
    return false;
  }
};

/** Saves the business profile to Supabase (guests write locally only). */
export const saveBusinessProfileToCloud = async (
  storeName: string,
  profileData?: any,
  explicitUserId?: string,
  onboarding?: any
): Promise<void> => {
  try {
    if (!storeName) return;
    const userId = await requireCloudUserId(explicitUserId);
    if (!userId) return;

    const effectiveProfile = profileData || {
      storeDetails: {
        storeName,
        category: localStorage.getItem('dukan-store-category') ?? 'Kirana / General Store',
      },
      ownerName: localStorage.getItem('dukan-profile-name') || undefined,
      preferredLanguage: localStorage.getItem('dukan-language') || 'en',
    };

    const storeLocation = getStoredStoreLocation();
    const localName = typeof localStorage !== 'undefined' ? localStorage.getItem('dukan-profile-name') : null;
    const authOwnerCols = ownerColumnsFromAuthUser(await currentAuthUser());
    if (!authOwnerCols.owner_first_name && localName) {
      const parts = localName.trim().split(/\s+/).filter(Boolean);
      authOwnerCols.owner_first_name = parts[0] || 'Store';
      authOwnerCols.owner_last_name = parts.length > 1 ? parts.slice(1).join(' ') : 'Owner';
    }

    const { error } = await supabase
      .from('business_profiles')
      .upsert(
        {
          user_id: userId,
          store_name: storeName,
          category:
            effectiveProfile?.storeDetails?.category ??
            localStorage.getItem('dukan-store-category') ??
            'Kirana / General Store',
          profile_data: effectiveProfile,
          onboarding: onboarding ?? {},
          ...nonNullColumns(authOwnerCols),
          preferred_language: localStorage.getItem('dukan-language') || effectiveProfile?.preferredLanguage || 'en',
          ...(storeLocation
            ? {
                store_lat: storeLocation.lat,
                store_lng: storeLocation.lng,
                store_location_accuracy_m: storeLocation.accuracy_m,
                store_location_source: storeLocation.source,
                store_location_captured_at: storeLocation.captured_at,
              }
            : {}),
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'user_id' }
      );

    if (error) {
      console.warn('Supabase DB Error (saveBusinessProfileToCloud):', error.message);
    } else {
      void saveMerchantPreferencesToCloud();
    }
  } catch (error) {
    console.warn('Failed to sync profile to Supabase cloud. Continuing with local data.', error);
  }
};

/** Synchronizes language preference across profile, preferences, and identity tables. */
export const saveLanguagePreferenceToCloud = async (lang: string, explicitUserId?: string): Promise<void> => {
  try {
    if (!lang) return;
    const userId = await requireCloudUserId(explicitUserId);
    if (!userId) return;

    const now = new Date().toISOString();
    const storeName = localStorage.getItem('dukan-store-name');
    const profilePatch = { preferred_language: lang, updated_at: now };

    await Promise.all([
      storeName
        ? supabase
            .from('business_profiles')
            .upsert({ user_id: userId, store_name: storeName, ...profilePatch }, { onConflict: 'user_id' })
        : supabase.from('business_profiles').update(profilePatch).eq('user_id', userId),
      supabase
        .from('merchant_preferences')
        .upsert({ user_id: userId, preferred_language: lang, updated_at: now }, { onConflict: 'user_id' }),
      supabase.from('user_identities').update({ preferred_language: lang, updated_at: now }).eq('user_id', userId),
    ]);
  } catch (error) {
    noteSyncError();
    console.warn('Failed to save preferred language to Supabase.', error);
  }
};

/** Synchronizes supplier details into `public.suppliers`. */
export const saveSupplierToCloud = async (
  name: string,
  whatsapp: string,
  notes?: string,
  explicitUserId?: string
): Promise<void> => {
  try {
    if (!name) return;
    const userId = await requireCloudUserId(explicitUserId);
    if (!userId) return;

    const now = new Date().toISOString();
    const { data: existing } = await supabase.from('suppliers').select('id').eq('user_id', userId).limit(1);

    if (existing && existing.length > 0) {
      await supabase
        .from('suppliers')
        .update({ supplier_name: name, supplier_whatsapp: whatsapp, notes: notes ?? null, updated_at: now })
        .eq('id', existing[0].id);
    } else {
      await supabase.from('suppliers').insert({
        user_id: userId,
        supplier_name: name,
        supplier_whatsapp: whatsapp,
        notes: notes ?? null,
        created_at: now,
        updated_at: now,
      });
    }
  } catch (error) {
    noteSyncError();
    console.warn('Failed to save supplier to Supabase.', error);
  }
};

/** Fetches the business profile and reports whether the read itself failed. */
export const fetchBusinessProfileStateFromCloud = async (
  _storeName?: string
): Promise<{ profile: any | null; failed: boolean }> => {
  try {
    const userId = await requireCloudUserId();
    if (!userId) return { profile: null, failed: false };

    const { data, error } = await supabase
      .from('business_profiles')
      .select(
        'profile_data, store_name, category, onboarding, owner_first_name, owner_last_name, preferred_language, store_lat, store_lng, store_location_accuracy_m, store_location_source, store_location_captured_at'
      )
      .eq('user_id', userId)
      .maybeSingle();

    if (error) {
      console.warn('Supabase error fetching business profile:', error.message);
      return { profile: null, failed: true };
    }

    if (data && (data.profile_data || data.store_name || data.category || data.owner_first_name || data.onboarding)) {
      const pd = data.profile_data && typeof data.profile_data === 'object' ? data.profile_data : {};
      const preferredLanguage = data.preferred_language ?? pd.preferredLanguage ?? null;
      if (preferredLanguage) localStorage.setItem('dukan-language', preferredLanguage);
      const fallbackOwner = [data.owner_first_name, data.owner_last_name].filter(Boolean).join(' ').trim() || undefined;
      return {
        failed: false,
        profile: {
          ...pd,
          storeDetails: {
            ...(pd.storeDetails || {}),
            ...(data.store_name ? { storeName: data.store_name } : {}),
            ...(data.category ? { category: data.category } : {}),
          },
          category: data.category ?? pd.category,
          onboarding: data.onboarding ?? pd.onboarding,
          ownerName: pd.ownerName || fallbackOwner,
          preferredLanguage,
          storeLocation:
            typeof data.store_lat === 'number' && typeof data.store_lng === 'number'
              ? {
                  lat: data.store_lat,
                  lng: data.store_lng,
                  accuracy_m: data.store_location_accuracy_m ?? null,
                  source: data.store_location_source ?? 'gps',
                  captured_at: data.store_location_captured_at ?? new Date().toISOString(),
                }
              : null,
        },
      };
    }

    return { profile: null, failed: false };
  } catch (error) {
    console.warn('Failed to fetch profile from Supabase cloud.', error);
    return { profile: null, failed: true };
  }
};

export const fetchBusinessProfileFromCloud = async (storeName?: string): Promise<any | null> => {
  const { profile } = await fetchBusinessProfileStateFromCloud(storeName);
  return profile;
};

/** Syncs the product catalog to Supabase and removes deleted products. */
export const syncProductsToCloud = async (products: Product[], explicitUserId?: string): Promise<void> => {
  try {
    if (!products?.length) return;
    const userId = await requireCloudUserId(explicitUserId);
    if (!userId) return;

    const now = new Date().toISOString();
    const rows = products.map((product) => ({
      external_id: product.id,
      user_id: userId,
      name: product.name,
      price: product.price,
      stock: product.stock,
      stock_unit: product.stockUnit,
      image_url: product.imageUrl,
      updated_at: now,
    }));

    const { error } = await supabase.from('products').upsert(rows, { onConflict: 'user_id,external_id' });
    if (error) {
      console.warn('Supabase DB Error (syncProductsToCloud):', error.message);
      return;
    }

    const { data: existingRows, error: readError } = await supabase
      .from('products')
      .select('external_id')
      .eq('user_id', userId);
    if (readError) return;

    const stale = staleExternalIds(existingRows, products);
    if (stale.length > 0) {
      await supabase.from('products').delete().eq('user_id', userId).in('external_id', stale);
    }
  } catch (error) {
    console.warn('Failed to sync products to Supabase database.', error);
  }
};

/** Deletes a single product from Supabase. */
export const deleteProductFromCloud = async (productId: string): Promise<void> => {
  try {
    if (!productId) return;
    const userId = await requireCloudUserId();
    if (!userId) return;
    await supabase.from('products').delete().eq('user_id', userId).eq('external_id', productId);
  } catch (error) {
    console.warn('Failed to delete product from Supabase database.', error);
  }
};

/** Fetches products from Supabase for the active user. */
export const fetchProductsFromCloud = async (): Promise<Product[] | null> => {
  try {
    const userId = await requireCloudUserId();
    if (!userId) return null;

    const { data, error } = await supabase.from('products').select('*').eq('user_id', userId);
    if (error || !data?.length) return null;

    return data.map((item: any) => ({
      id: item.external_id,
      name: item.name,
      price: item.price,
      stock: item.stock,
      stockUnit: item.stock_unit,
      imageUrl: item.image_url,
    }));
  } catch (error) {
    console.warn('Failed to fetch products from Supabase database.', error);
    return null;
  }
};

/** Syncs non-MCP orders to Supabase for the active user. */
export const syncOrdersToCloud = async (orders: Order[], explicitUserId?: string): Promise<void> => {
  try {
    const writable = (Array.isArray(orders) ? orders : []).filter((order) => !isMcpOrderId(order?.id));
    if (!writable.length) return;
    const userId = await requireCloudUserId(explicitUserId);
    if (!userId) return;

    const now = new Date().toISOString();
    const rows = writable.map((order) => orderRowFromOrder(order, userId, now));
    let { error } = await supabase.from('orders').upsert(rows, { onConflict: 'user_id,external_id' });
    if (isMissingOptionalColumnError(error)) {
      ({ error } = await supabase
        .from('orders')
        .upsert(stripOptionalOrderColumns(rows), { onConflict: 'user_id,external_id' }));
    }
    if (error) console.warn('Supabase DB Error (syncOrdersToCloud):', error.message);
  } catch (error) {
    console.warn('Failed to sync orders to Supabase database.', error);
  }
};

/** Fetches orders from Supabase for the active user. */
export const fetchOrdersFromCloud = async (limit = 200): Promise<Order[] | null> => {
  try {
    const userId = await requireCloudUserId();
    if (!userId) return null;

    const { data, error } = await supabase
      .from('orders')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(Math.max(1, Math.min(Number(limit) || 200, 500)));

    if (error || !data?.length) return null;

    return data.map((item: any) => ({
      id: item.external_id,
      customer: item.customer,
      items: item.items,
      total: Number(item.total),
      paymentMethod: item.payment_method,
      status: item.status,
      timestamp: item.created_at,
      userId: item.user_id,
      customerUserId: item.customer_user_id,
      channel: item.channel || 'whatsapp',
    }));
  } catch (error) {
    console.warn('Failed to fetch orders from Supabase database.', error);
    return null;
  }
};

/** Compare-and-set update for MCP/cloud order status scoped to owner. */
export const updateOrderStatusInCloud = async (
  externalId: string,
  status: string,
  expectedStatus?: string
): Promise<boolean> => {
  try {
    if (!externalId || !status) return false;
    const userId = await requireCloudUserId();
    if (!userId) return false;

    let query = supabase
      .from('orders')
      .update({ status, updated_at: new Date().toISOString() })
      .eq('user_id', userId)
      .eq('external_id', externalId);
    if (expectedStatus) query = query.eq('status', expectedStatus);
    const { data, error } = await query.select('external_id').maybeSingle();

    if (error) {
      noteSyncError();
      console.warn('Supabase DB Error (updateOrderStatusInCloud):', error.message);
      return false;
    }
    return Boolean(data);
  } catch (error) {
    noteSyncError();
    console.warn('Failed to update the order in Supabase.', error);
    return false;
  }
};

export interface McpSettings {
  mcpEnabled: boolean;
  deliveryRadiusKm: number;
  ordersPaused: boolean;
}

export const fetchMcpSettingsFromCloud = async (): Promise<McpSettings | null> => {
  try {
    const userId = await requireCloudUserId();
    if (!userId) return null;

    const { data, error } = await supabase
      .from('business_profiles')
      .select('mcp_enabled, delivery_radius_km, orders_paused')
      .eq('user_id', userId)
      .maybeSingle();

    if (error || !data) return null;
    return {
      mcpEnabled: Boolean(data.mcp_enabled),
      deliveryRadiusKm: Number(data.delivery_radius_km) || 5,
      ordersPaused: Boolean(data.orders_paused),
    };
  } catch {
    return null;
  }
};

export const saveMcpSettingsToCloud = async (settings: McpSettings): Promise<boolean> => {
  try {
    const userId = await requireCloudUserId();
    if (!userId) return false;

    const radius = Math.min(10, Math.max(1, Number(settings.deliveryRadiusKm) || 5));
    const { data, error } = await supabase
      .from('business_profiles')
      .update({
        mcp_enabled: Boolean(settings.mcpEnabled),
        delivery_radius_km: radius,
        orders_paused: Boolean(settings.ordersPaused),
        updated_at: new Date().toISOString(),
      })
      .eq('user_id', userId)
      .select('user_id')
      .maybeSingle();

    if (error) {
      noteSyncError();
      console.warn('Supabase DB Error (saveMcpSettingsToCloud):', error.message);
      return false;
    }
    return Boolean(data);
  } catch (error) {
    noteSyncError();
    console.warn('Failed to save AI-ordering settings.', error);
    return false;
  }
};

/** Pushes only the store location coordinates to `business_profiles`. */
export const saveStoreLocationToCloud = async (
  location: StoreLocation,
  explicitUserId?: string
): Promise<void> => {
  try {
    const userId = await requireCloudUserId(explicitUserId);
    if (!userId) return;

    const { error } = await supabase
      .from('business_profiles')
      .update({
        store_lat: location.lat,
        store_lng: location.lng,
        store_location_accuracy_m: location.accuracy_m,
        store_location_source: location.source,
        store_location_captured_at: location.captured_at,
      })
      .eq('user_id', userId);

    if (error) {
      noteSyncError();
      console.warn('Supabase DB Error (saveStoreLocationToCloud):', error.message);
    }
  } catch (error) {
    noteSyncError();
    console.warn('Failed to save the store location to Supabase.', error);
  }
};

/** Restores cloud data on login, or migrates local store data for a newly onboarded user. */
export const syncOnLogin = async (
  currentOrders: Order[],
  currentProducts: Product[],
  loggedInUser?: User | null
): Promise<{
  profile: any | null;
  products: Product[] | null;
  orders: Order[] | null;
  language: string | null;
  profileFetchFailed?: boolean;
}> => {
  try {
    if (!isSupabaseConfigured()) {
      return { profile: null, products: null, orders: null, language: null, profileFetchFailed: false };
    }

    const userId = await resolveActiveUserId(loggedInUser?.id);
    if (!userId) {
      return { profile: null, products: null, orders: null, language: null, profileFetchFailed: true };
    }

    const [{ profile: cloudProfile, failed: profileFetchFailed }, cloudProducts, cloudOrders, cloudPreferences] =
      await Promise.all([
        fetchBusinessProfileStateFromCloud(),
        fetchProductsFromCloud(),
        fetchOrdersFromCloud(),
        fetchMerchantPreferencesFromCloud(userId),
      ]);
    const language = cloudPreferences?.preferred_language ?? cloudProfile?.preferredLanguage ?? null;

    if (cloudProfile || cloudProducts?.length || cloudOrders?.length) {
      return { profile: cloudProfile, products: cloudProducts, orders: cloudOrders, language, profileFetchFailed };
    }
    if (profileFetchFailed) {
      return { profile: null, products: cloudProducts, orders: cloudOrders, language, profileFetchFailed: true };
    }

    const storeName = localStorage.getItem('dukan-store-name');
    if (storeName) {
      const storeContext = localStorage.getItem('dukan-store-context');
      const onboardingRaw = localStorage.getItem('dukan-business-intelligence-context');
      let onboarding: any;
      try {
        if (onboardingRaw) onboarding = JSON.parse(onboardingRaw);
      } catch {}
      await saveBusinessProfileToCloud(
        storeName,
        {
          storeDetails: {
            storeName,
            category: localStorage.getItem('dukan-store-category') || 'Kirana / General Store',
          },
          answers: storeContext ? JSON.parse(storeContext) : {},
          ownerName: localStorage.getItem('dukan-profile-name') || undefined,
          timestamp: new Date().toISOString(),
        },
        userId,
        onboarding
      );
    }

    if (currentProducts?.length) await syncProductsToCloud(currentProducts, userId);
    if (currentOrders?.length) await syncOrdersToCloud(currentOrders, userId);

    return { profile: null, products: null, orders: null, language };
  } catch (error) {
    console.warn('Error in syncOnLogin:', error);
    return { profile: null, products: null, orders: null, language: null };
  }
};
