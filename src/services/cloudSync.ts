import { supabase, isSupabaseConfigured } from '../supabase.ts';
import { Order, Product } from '../types.ts';
import { staleExternalIds } from '../utils/catalogSync.js';
import {
  isMissingOptionalColumnError,
  mergeCloudAndLocalOrders,
  mergeCloudAndLocalProducts,
  orderRowFromOrder,
  ownerColumnsFromAuthUser,
  stripOptionalOrderColumns,
} from '../utils/cloudRows.ts';
import { getStoredStoreLocation, StoreLocation } from '../utils/location.ts';
import {
  getStoredShopUpiDetails,
  isValidUpiId,
  normalizeUpiId,
  normalizeUpiPayeeName,
} from '../utils/upi.ts';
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

    // The shop's own UPI details (`upi_id` / `upi_payee_name` columns, mirrored
    // into `profile_data`). An explicit value from the caller wins — including
    // '' from Manage Store, which means the shop cleared it. When the caller
    // does not mention UPI at all (Edit Profile, supplier saves, …) the
    // device-stored value is carried forward, so those saves never clear a
    // UPI ID they know nothing about. An invalid handle is left out of the
    // payload rather than failing the whole profile save.
    const explicitUpiId =
      effectiveProfile?.upiId !== undefined ? effectiveProfile.upiId : effectiveProfile?.storeDetails?.upiId;
    const explicitUpiPayeeName =
      effectiveProfile?.upiPayeeName !== undefined
        ? effectiveProfile.upiPayeeName
        : effectiveProfile?.storeDetails?.upiPayeeName;
    const storedUpi = getStoredShopUpiDetails();
    const resolvedUpiId = normalizeUpiId(explicitUpiId !== undefined ? explicitUpiId : storedUpi.upiId);
    const upiIdUsable = !resolvedUpiId || isValidUpiId(resolvedUpiId);
    if (resolvedUpiId && !upiIdUsable) {
      console.warn('Not saving an invalid shop UPI ID:', resolvedUpiId);
    }
    const payeeNameSource = explicitUpiPayeeName !== undefined ? explicitUpiPayeeName : storedUpi.upiPayeeName;
    const payeeNameTrimmed = typeof payeeNameSource === 'string' ? payeeNameSource.trim() : '';
    const resolvedUpiPayeeName = normalizeUpiPayeeName(payeeNameSource);
    const payeeNameUsable = !(payeeNameTrimmed && !resolvedUpiPayeeName);
    if (payeeNameTrimmed && !payeeNameUsable) {
      console.warn('Not saving an over-long shop UPI payee name.');
    }
    // Ride along in `profile_data` too, so the value survives even against a
    // database that has not run the upi_id migration yet (see the retry below).
    const profileDataForSave =
      (resolvedUpiId && upiIdUsable) || resolvedUpiPayeeName
        ? {
            ...effectiveProfile,
            ...(resolvedUpiId && upiIdUsable ? { upiId: resolvedUpiId } : {}),
            ...(resolvedUpiPayeeName ? { upiPayeeName: resolvedUpiPayeeName } : {}),
          }
        : effectiveProfile;

    const payload: Record<string, any> = {
      user_id: userId,
      store_name: storeName,
      category:
        effectiveProfile?.storeDetails?.category ??
        localStorage.getItem('dukan-store-category') ??
        'Kirana / General Store',
      profile_data: profileDataForSave,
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
    };
    if ((explicitUpiId !== undefined || storedUpi.upiId) && upiIdUsable) {
      payload.upi_id = resolvedUpiId || null;
    }
    if ((explicitUpiPayeeName !== undefined || storedUpi.upiPayeeName) && payeeNameUsable) {
      payload.upi_payee_name = resolvedUpiPayeeName || null;
    }

    let { error } = await supabase.from('business_profiles').upsert(payload, { onConflict: 'user_id' });
    if (error && isMissingOptionalColumnError(error) && ('upi_id' in payload || 'upi_payee_name' in payload)) {
      // Pre-migration database: retry without the new columns. The rest of
      // the profile still saves, and the UPI details ride in `profile_data`.
      const { upi_id, upi_payee_name, ...payloadWithoutUpi } = payload;
      ({ error } = await supabase.from('business_profiles').upsert(payloadWithoutUpi, { onConflict: 'user_id' }));
    }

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

    const profileColumns =
      'profile_data, store_name, category, onboarding, owner_first_name, owner_last_name, preferred_language, store_lat, store_lng, store_location_accuracy_m, store_location_source, store_location_captured_at, upi_id, upi_payee_name';
    let { data, error } = await supabase
      .from('business_profiles')
      .select(profileColumns)
      .eq('user_id', userId)
      .maybeSingle();

    // A missing column surfaces differently on a read (SQLSTATE 42703 /
    // "column … does not exist") than on a write (PGRST204), so accept both.
    const missingUpiColumnError =
      error &&
      (isMissingOptionalColumnError(error) ||
        error.code === '42703' ||
        /upi_id|upi_payee_name/.test(error.message || ''));
    if (missingUpiColumnError) {
      // Pre-migration database without the UPI columns: read the profile as
      // before; any UPI details already saved ride in `profile_data` below.
      ({ data, error } = await supabase
        .from('business_profiles')
        .select(
          'profile_data, store_name, category, onboarding, owner_first_name, owner_last_name, preferred_language, store_lat, store_lng, store_location_accuracy_m, store_location_source, store_location_captured_at'
        )
        .eq('user_id', userId)
        .maybeSingle());
    }

    if (error) {
      console.warn('Supabase error fetching business profile:', error.message);
      return { profile: null, failed: true };
    }

    if (
      data &&
      (data.profile_data ||
        data.store_name ||
        data.category ||
        data.owner_first_name ||
        data.onboarding ||
        data.upi_id ||
        data.upi_payee_name)
    ) {
      const pd = data.profile_data && typeof data.profile_data === 'object' ? data.profile_data : {};
      const preferredLanguage = data.preferred_language ?? pd.preferredLanguage ?? null;
      if (preferredLanguage) localStorage.setItem('dukan-language', preferredLanguage);
      const fallbackOwner = [data.owner_first_name, data.owner_last_name].filter(Boolean).join(' ').trim() || undefined;
      // Shop UPI details: the dedicated columns win, then the `profile_data`
      // copies older saves wrote. `upi_id` <-> `upiId`, `upi_payee_name` <-> `upiPayeeName`.
      const firstUpiValue = (...values: unknown[]): string | null =>
        values.map((value) => (typeof value === 'string' ? value.trim() : '')).find(Boolean) ?? null;
      const upiId = firstUpiValue(data.upi_id, pd.upiId, pd.storeDetails?.upiId);
      const upiPayeeName = firstUpiValue(data.upi_payee_name, pd.upiPayeeName, pd.storeDetails?.upiPayeeName);
      return {
        failed: false,
        profile: {
          ...pd,
          storeDetails: {
            ...(pd.storeDetails || {}),
            ...(data.store_name ? { storeName: data.store_name } : {}),
            ...(data.category ? { category: data.category } : {}),
            ...(upiId ? { upiId } : {}),
            ...(upiPayeeName ? { upiPayeeName } : {}),
          },
          category: data.category ?? pd.category,
          onboarding: data.onboarding ?? pd.onboarding,
          ownerName: pd.ownerName || fallbackOwner,
          preferredLanguage,
          upiId,
          upiPayeeName,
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

/**
 * Catalog syncs are serialized on this chain and tagged with a generation.
 *
 * The product effect fires a sync on every catalog change, and the stale
 * phase compares the cloud rows against the snapshot that sync started
 * with. Run concurrently, an older sync could delete a product a newer sync
 * had just upserted (it is "stale" only against the older snapshot). The
 * chain makes runs execute one at a time in call order, each computing its
 * stale ids against the snapshot captured when it was *called*; the
 * generation check additionally makes every superseded run skip its delete
 * phase entirely, leaving it to the latest run.
 */
let catalogSyncChain: Promise<void> = Promise.resolve();
let catalogSyncGeneration = 0;

const runSyncProductsToCloud = async (
  snapshot: Product[],
  explicitUserId: string | undefined,
  generation: number,
): Promise<void> => {
  try {
    if (!snapshot.length) return;
    const userId = await requireCloudUserId(explicitUserId);
    if (!userId) return;

    const now = new Date().toISOString();
    const rows = snapshot.map((product) => ({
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

    // A newer sync was queued while this one ran: its own stale phase,
    // computed against its newer snapshot, owns the deletes now.
    if (generation !== catalogSyncGeneration) return;

    const { data: existingRows, error: readError } = await supabase
      .from('products')
      .select('external_id')
      .eq('user_id', userId);
    if (readError) return;

    const stale = staleExternalIds(existingRows, snapshot);
    if (stale.length > 0) {
      await supabase.from('products').delete().eq('user_id', userId).in('external_id', stale);
    }
  } catch (error) {
    console.warn('Failed to sync products to Supabase database.', error);
  }
};

/** Syncs the product catalog to Supabase and removes deleted products. */
export const syncProductsToCloud = async (products: Product[], explicitUserId?: string): Promise<void> => {
  if (!products?.length) return;
  const snapshot = [...products];
  const generation = ++catalogSyncGeneration;
  const run = catalogSyncChain.then(() => runSyncProductsToCloud(snapshot, explicitUserId, generation));
  // Keep the chain alive for the next caller even if this run fails.
  catalogSyncChain = run.catch(() => {});
  return run;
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
      updatedAt: item.updated_at,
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

const orderFromCloudRow = (item: any): Order => ({
  id: item.external_id,
  customer: item.customer,
  // Cloud JSON can hold a non-array here (legacy/corrupt rows); every
  // downstream `.items.map` assumes an array, so normalize at the boundary.
  items: Array.isArray(item.items) ? item.items : [],
  total: Number(item.total),
  paymentMethod: item.payment_method,
  status: item.status,
  timestamp: item.created_at,
  userId: item.user_id,
  customerUserId: item.customer_user_id,
  channel: item.channel || 'whatsapp',
  updatedAt: item.updated_at,
});

/** Fetches orders from Supabase for the active user (newest `limit` rows). */
export const fetchOrdersFromCloud = async (limit = 200): Promise<Order[] | null> => {
  try {
    const userId = await requireCloudUserId();
    if (!userId) return null;

    const capped = Math.max(1, Math.min(Number(limit) || 200, 500));
    const { data, error } = await supabase
      .from('orders')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .range(0, capped - 1);

    if (error || !data?.length) return null;

    return data.map(orderFromCloudRow);
  } catch (error) {
    console.warn('Failed to fetch orders from Supabase database.', error);
    return null;
  }
};

/**
 * Pages through the active user's whole order history, newest first.
 *
 * The login restore used the default-limited fetch, so a shop with more
 * than 200 orders lost everything older on this device. Pages of 200 are
 * fetched until a short page arrives, bounded at 20 pages (4,000 orders)
 * so a pathological table cannot loop forever; duplicates a shifting
 * window might produce are dropped by id. A failed later page returns what
 * was gathered — callers union-merge, so a partial page can never shrink
 * the local list.
 */
export const fetchAllOrdersFromCloud = async (pageSize = 200): Promise<Order[] | null> => {
  try {
    const userId = await requireCloudUserId();
    if (!userId) return null;

    const size = Math.max(1, Math.min(Number(pageSize) || 200, 500));
    const maxPages = 20;
    const rows: Order[] = [];
    const seen = new Set<string>();

    for (let page = 0; page < maxPages; page += 1) {
      const from = page * size;
      const { data, error } = await supabase
        .from('orders')
        .select('*')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        // Stable tie-break so equal timestamps cannot skip rows at a page edge.
        .order('external_id', { ascending: false })
        .range(from, from + size - 1);

      if (error) {
        if (page === 0) return null;
        console.warn('Supabase DB Error (fetchAllOrdersFromCloud page):', error.message);
        break;
      }
      if (!data?.length) break;

      for (const item of data) {
        const order = orderFromCloudRow(item);
        if (order.id && !seen.has(order.id)) {
          seen.add(order.id);
          rows.push(order);
        }
      }
      if (data.length < size) break;
    }

    return rows.length ? rows : null;
  } catch (error) {
    console.warn('Failed to fetch orders from Supabase database.', error);
    return null;
  }
};

/**
 * Compare-and-set update for MCP/cloud order status scoped to owner.
 *
 * `options.signal` lets the caller abort a hung update (the POS passes a
 * timeout signal so a status tap can never deadlock its per-order lock);
 * postgrest-js forwards it to the underlying fetch.
 */
export const updateOrderStatusInCloud = async (
  externalId: string,
  status: string,
  expectedStatus?: string,
  options?: { signal?: AbortSignal }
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
    if (options?.signal) query = query.abortSignal(options.signal);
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
        fetchAllOrdersFromCloud(),
        fetchMerchantPreferencesFromCloud(userId),
      ]);
    const language = cloudPreferences?.preferred_language ?? cloudProfile?.preferredLanguage ?? null;

    // Local rows belonging to a *different* account never migrate into this
    // one; ownerless (guest) and own rows do. Products carry no owner field,
    // so their cross-account guard remains the ownership reboot upstream.
    const localOrders = (Array.isArray(currentOrders) ? currentOrders : []).filter(
      (order) => order && (!order.userId || order.userId === userId)
    );
    const localProducts = Array.isArray(currentProducts) ? currentProducts : [];

    // Union-merge instead of replacing: a non-empty cloud snapshot must
    // never drop guest/local-only rows or shrink the list to one page.
    const mergedOrders = mergeCloudAndLocalOrders(localOrders, cloudOrders);
    const mergedProducts = mergeCloudAndLocalProducts(localProducts, cloudProducts);

    if (cloudProfile || cloudProducts?.length || cloudOrders?.length || profileFetchFailed) {
      if (!profileFetchFailed) {
        // Migrate local-only rows up now (the persist effects would also
        // carry them, but only for rows the caller actually applies).
        const cloudOrderIds = new Set((cloudOrders ?? []).map((order) => order.id));
        const localOnlyOrders = localOrders.filter((order) => order.id && !cloudOrderIds.has(order.id));
        if (localOnlyOrders.length) await syncOrdersToCloud(localOnlyOrders, userId);

        const cloudProductIds = new Set((cloudProducts ?? []).map((product) => product.id));
        if (localProducts.some((product) => product.id && !cloudProductIds.has(product.id))) {
          // Full merged snapshot: syncProductsToCloud's stale-delete phase
          // must never see a partial list or it would delete cloud rows.
          await syncProductsToCloud(mergedProducts, userId);
        }
      }
      return {
        profile: cloudProfile,
        products: mergedProducts.length ? mergedProducts : null,
        orders: mergedOrders.length ? mergedOrders : null,
        language,
        profileFetchFailed,
      };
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

    if (localProducts.length) await syncProductsToCloud(localProducts, userId);
    if (localOrders.length) await syncOrdersToCloud(localOrders, userId);

    return { profile: null, products: null, orders: null, language };
  } catch (error) {
    console.warn('Error in syncOnLogin:', error);
    return { profile: null, products: null, orders: null, language: null };
  }
};
