import type { ShopUpiDetails } from '../types.ts';

export type { ShopUpiDetails };

/**
 * Clearly-demo payee for the walkthrough only. It must never be used for a
 * live order: real customers would pay a demo account. Live QRs are built
 * exclusively from the shop's own configured UPI details (see below).
 */
export const DEMO_UPI_ID = 'demo@upi';
export const DEMO_UPI_NAME = 'Demo Store';

/** localStorage keys for the shop's configured UPI details on this device. */
export const SHOP_UPI_ID_KEY = 'dukan-shop-upi-id';
export const SHOP_UPI_PAYEE_NAME_KEY = 'dukan-shop-upi-payee-name';

const MAX_UPI_ID_LENGTH = 64;
const MAX_UPI_PAYEE_NAME_LENGTH = 64;

/** The trimmed UPI handle, or '' when there is none. */
export const normalizeUpiId = (value: unknown): string =>
  typeof value === 'string' ? value.trim() : '';

/**
 * Basic UPI handle shape: 3–64 characters, no spaces, exactly one '@' with
 * something on both sides. Deliberately loose about the handle part itself
 * (banks differ); the database applies the same limits as a backstop.
 */
export const isValidUpiId = (value: unknown): boolean => {
  const upiId = normalizeUpiId(value);
  return (
    upiId.length >= 3 &&
    upiId.length <= MAX_UPI_ID_LENGTH &&
    !/\s/.test(upiId) &&
    /^[^@\s]+@[^@\s]+$/.test(upiId)
  );
};

/** The trimmed payee name within the accepted length, or '' when there is none. */
export const normalizeUpiPayeeName = (value: unknown): string => {
  const name = typeof value === 'string' ? value.trim() : '';
  return name.length <= MAX_UPI_PAYEE_NAME_LENGTH ? name : '';
};

/**
 * This shop's UPI details as saved on this device (Settings → Manage Store
 * writes these, and the cloud profile restores them on sign-in). Empty
 * strings mean the shop has not set that field up.
 */
export const getStoredShopUpiDetails = (): Required<ShopUpiDetails> => {
  try {
    return {
      upiId: normalizeUpiId(localStorage.getItem(SHOP_UPI_ID_KEY)),
      upiPayeeName: normalizeUpiPayeeName(localStorage.getItem(SHOP_UPI_PAYEE_NAME_KEY)),
    };
  } catch {
    return { upiId: '', upiPayeeName: '' };
  }
};

/**
 * A real, scannable UPI payment QR for an order, paid to a specific shop.
 *
 * The QR encodes a `upi://pay` intent, so a payment app opens with the payee,
 * amount and transaction id already filled in. The shop's UPI details are
 * explicit: there is no default payee, and a shop that has not configured a
 * valid UPI ID gets '' (no QR) rather than a QR paying anybody else.
 *
 * `shop` is the shop's own details (`{ upiId, upiPayeeName }`); a bare string
 * is accepted as its UPI ID for convenience. The walkthrough demo passes
 * DEMO_UPI_ID / DEMO_UPI_NAME explicitly — the only place they are used.
 */
export function buildUpiQrUrl(
  order: { id?: string; total?: number | string } | null,
  shop?: ShopUpiDetails | string | null,
  shopUpiPayeeName?: string | null,
): string {
  if (!order) return '';

  const upiId = normalizeUpiId(typeof shop === 'string' ? shop : shop?.upiId);
  if (!isValidUpiId(upiId)) return '';

  const payeeName = normalizeUpiPayeeName(
    shopUpiPayeeName ?? (typeof shop === 'string' ? undefined : shop?.upiPayeeName),
  );

  const params = new URLSearchParams({ pa: upiId });
  if (payeeName) params.set('pn', payeeName);
  params.set('am', Number(order.total ?? 0).toFixed(2));
  params.set('tid', String(order.id || '').replace(/[^a-zA-Z0-9]/g, ''));
  params.set('tn', `Payment for Order ${order.id || ''}`);
  params.set('cu', 'INR');

  return `https://api.qrserver.com/v1/create-qr-code/?size=250x250&data=${encodeURIComponent(`upi://pay?${params.toString()}`)}`;
}
