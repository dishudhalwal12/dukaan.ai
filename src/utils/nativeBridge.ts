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

const ORDER_CHANNEL_ID = 'dukan-orders';

let channelReady = false;

export interface OrderNotificationPayload {
  id: string;
  customer?: { name?: string };
  customerName?: string;
  items?: Array<{ name?: string; quantity?: number }>;
  total?: number;
  totalAmount?: number;
}

/**
 * Requests OS notification permission and ensures the Android high-importance
 * order alert channel exists. Safe no-op on Web/Vercel.
 */
export async function initNativeNotifications(): Promise<void> {
  if (!isTauri()) return;
  try {
    const notif = await import('@tauri-apps/plugin-notification');
    let granted = await notif.isPermissionGranted();
    if (!granted) {
      const perm = await notif.requestPermission();
      granted = perm === 'granted';
    }
    if (granted && !channelReady) {
      channelReady = true;
      try {
        await notif.createChannel({
          id: ORDER_CHANNEL_ID,
          name: 'New Orders',
          description: 'Incoming WhatsApp and AI customer orders',
          importance: notif.Importance.High,
          visibility: notif.Visibility.Public,
          vibration: true,
          lights: true,
        });
      } catch {
        // createChannel is Android-only; iOS/desktop ignore it cleanly.
      }
    }
  } catch (err) {
    console.warn('[NativeBridge] initNativeNotifications failed:', err);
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
