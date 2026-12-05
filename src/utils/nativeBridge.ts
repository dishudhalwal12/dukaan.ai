/**
 * Native Tauri v2 mobile bridge.
 *
 * Every helper checks `isTauri()` first and uses lazy dynamic imports so:
 *   1. Web/Vercel builds keep their exact existing browser behavior;
 *   2. Node-based unit tests (`npm test`) can import modules that reference
 *      this bridge without loading Tauri runtime packages.
 */

export const isTauri = (): boolean =>
  typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

const ORDER_CHANNEL_ID = 'dukaan_orders_v3';
const DEALS_CHANNEL_ID = 'dukaan_deals_v3';
const GENERAL_CHANNEL_ID = 'dukaan_general_v3';

let channelReady = false;

export interface OrderNotificationPayload {
  id: string;
  customer?: { name?: string };
  customerName?: string;
  items?: Array<{ name?: string; quantity?: number }>;
  total?: number;
  totalAmount?: number;
}

export interface FcmTokenResult {
  token: string | null;
  platform: string;
}

export interface MobileDeviceInfo {
  manufacturer: string | null;
  model: string | null;
  brand: string | null;
  device: string | null;
  os_name: string;
  os_version: string | null;
  sdk_int: number | null;
  app_version: string | null;
  battery_level_percentage: number | null;
  is_device_charging: boolean | null;
  total_ram_gb: number | null;
  storage_total_bytes: number | null;
  storage_free_bytes: number | null;
  network_type: string | null;
  locale: string | null;
  timezone: string | null;
}

export interface NativeNotificationStatus {
  supported: boolean;
  platform: string;
  granted: boolean;
  notifications_enabled: boolean;
  sound_enabled: boolean;
  channel_blocked: boolean;
}

/**
 * Ensures the Android high-importance order, deals, and general alert channels exist
 * when permission has already been granted (never auto-nags before the in-app prompt).
 */
export async function ensureNotificationChannels(): Promise<void> {
  if (!isTauri() || channelReady) return;
  try {
    const notif = await import('@tauri-apps/plugin-notification');
    const granted = await notif.isPermissionGranted();
    if (!granted) return;
    channelReady = true;
    for (const ch of [
      {
        id: ORDER_CHANNEL_ID,
        name: 'Orders & Urgent Pings',
        description: 'Loud crisp chime for new orders and urgent alerts',
        sound: 'dukaan_order_chime',
      },
      {
        id: DEALS_CHANNEL_ID,
        name: 'Deals & Promos',
        description: 'Pleasant chime for Dukaan promotions and feature launches',
        sound: 'dukaan_deal_alert',
      },
      {
        id: GENERAL_CHANNEL_ID,
        name: 'General Updates',
        description: 'Standard system notification sound for general updates',
        sound: 'default',
      },
    ]) {
      try {
        await notif.createChannel({
          id: ch.id,
          name: ch.name,
          description: ch.description,
          importance: notif.Importance.High,
          visibility: notif.Visibility.Public,
          sound: ch.sound,
          vibration: true,
          lights: true,
        });
      } catch {
        // createChannel is Android-only; iOS/desktop ignore it cleanly.
      }
    }
  } catch (err) {
    console.warn('[NativeBridge] ensureNotificationChannels failed:', err);
  }
}

export async function initNativeNotifications(): Promise<void> {
  await ensureNotificationChannels();
}

export async function getNativeNotificationStatus(): Promise<NativeNotificationStatus | null> {
  if (!isTauri()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<NativeNotificationStatus>('plugin:dukaan-native|get_notification_status');
  } catch {
    try {
      const notif = await import('@tauri-apps/plugin-notification');
      const granted = await notif.isPermissionGranted();
      return {
        supported: true,
        platform: 'unknown',
        granted,
        notifications_enabled: granted,
        sound_enabled: granted,
        channel_blocked: false,
      };
    } catch {
      return null;
    }
  }
}

export async function requestNativeNotificationPermission(): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    const notif = await import('@tauri-apps/plugin-notification');
    let granted = await notif.isPermissionGranted();
    if (!granted) {
      const perm = await notif.requestPermission();
      granted = perm === 'granted';
    }
    if (granted) {
      await ensureNotificationChannels();
    }
    return granted;
  } catch (err) {
    console.warn('[NativeBridge] requestNativeNotificationPermission failed:', err);
    return false;
  }
}

export async function openNativeNotificationSettings(): Promise<void> {
  if (!isTauri()) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('plugin:dukaan-native|open_notification_settings');
  } catch (err) {
    console.warn('[NativeBridge] openNativeNotificationSettings failed:', err);
  }
}

/**
 * Triggers tactile haptic feedback on mobile devices. Safe no-op on Web/Vercel.
 */
export async function triggerHaptic(style: 'light' | 'medium' | 'success'): Promise<void> {
  if (!isTauri()) return;
  try {
    const haptics = await import('@tauri-apps/plugin-haptics');
    if (style === 'success') {
      await haptics.notificationFeedback('success');
    } else {
      await haptics.impactFeedback(style);
    }
  } catch (err) {
    console.warn('[NativeBridge] triggerHaptic failed:', err);
  }
}

/**
 * Fires an OS notification and haptic alert for a newly arrived order.
 */
export async function notifyNewOrder(order: OrderNotificationPayload): Promise<void> {
  if (!isTauri() || !order) return;

  void triggerHaptic('success');

  try {
    const notif = await import('@tauri-apps/plugin-notification');
    let granted = await notif.isPermissionGranted();
    if (!granted) {
      const perm = await notif.requestPermission();
      granted = perm === 'granted';
    }
    if (!granted) return;

    const customerName = order.customer?.name || order.customerName || order.id;
    const items = Array.isArray(order.items) ? order.items : [];
    const summaryParts = items.slice(0, 2).map((item) => {
      const qty = Number(item.quantity) || 1;
      const name = String(item.name || 'Item').trim();
      return `${qty}x ${name}`;
    });
    if (items.length > 2) {
      summaryParts.push(`+${items.length - 2} more`);
    }
    const itemSummary = summaryParts.length > 0 ? summaryParts.join(', ') : `Order ${order.id}`;
    const amount = Number(order.total ?? order.totalAmount ?? 0);

    notif.sendNotification({
      title: `New Order · ${customerName}`,
      body: `${itemSummary} · ₹${amount}`,
      channelId: ORDER_CHANNEL_ID,
    });
  } catch (err) {
    console.warn('[NativeBridge] notifyNewOrder failed:', err);
  }
}

/**
 * Reads the device's Firebase Cloud Messaging (FCM) token on Android.
 * Safe no-op returning null on Web, iOS, or desktop.
 */
export async function getFcmToken(): Promise<FcmTokenResult | null> {
  if (!isTauri()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<FcmTokenResult>('plugin:dukaan-native|get_fcm_token');
  } catch (err) {
    console.warn('[NativeBridge] getFcmToken failed:', err);
    return null;
  }
}

/**
 * Reads real native mobile hardware, OS, battery, RAM, storage, and network signals.
 * Safe no-op returning null on Web.
 */
export async function getMobileDeviceInfo(): Promise<MobileDeviceInfo | null> {
  if (!isTauri()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<MobileDeviceInfo>('plugin:dukaan-native|get_mobile_device_info');
  } catch (err) {
    console.warn('[NativeBridge] getMobileDeviceInfo failed:', err);
    return null;
  }
}

/**
 * Opens an external URL in the device's native app / system browser when
 * running under Tauri, or via window.open on the web.
 */
export async function openExternalUrl(url: string): Promise<void> {
  if (!url) return;
  if (isTauri()) {
    try {
      const { openUrl } = await import('@tauri-apps/plugin-opener');
      await openUrl(url);
      return;
    } catch (err) {
      console.warn('[NativeBridge] openUrl failed, falling back:', err);
    }
  }
  if (typeof window !== 'undefined') {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

/**
 * Subscribes to cold-start and warm deep-link events (`dukaan://auth/callback`).
 * Returns a cleanup function.
 */
export function registerDeepLinkListener(onUrl: (url: string) => void): () => void {
  if (!isTauri()) return () => {};

  let disposed = false;
  let unlisten: (() => void) | null = null;

  void (async () => {
    try {
      const deepLink = await import('@tauri-apps/plugin-deep-link');
      const initialUrls = await deepLink.getCurrent().catch(() => null);
      if (!disposed && Array.isArray(initialUrls)) {
        for (const u of initialUrls) {
          if (u) onUrl(u);
        }
      }
      if (disposed) return;
      unlisten = await deepLink.onOpenUrl((urls) => {
        if (disposed) return;
        for (const u of urls) {
          if (u) onUrl(u);
        }
      });
    } catch (err) {
      console.warn('[NativeBridge] registerDeepLinkListener failed:', err);
    }
  })();

  return () => {
    disposed = true;
    if (unlisten) {
      try {
        unlisten();
      } catch {
        // Ignore cleanup errors on teardown
      }
    }
  };
}
