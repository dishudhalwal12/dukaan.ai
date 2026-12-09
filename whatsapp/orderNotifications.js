/**
 * The messages a shopkeeper action sends to the customer.
 */
import {
  acceptedMessage,
  atPickupMessage,
  cancelledMessage,
  deliveredMessage,
  rejectedMessage,
} from './messages.js';

export const NOTIFICATION_KINDS = ['accepted', 'atPickup', 'delivered', 'rejected', 'cancelled'];

export function resolveCustomerWhatsappJid(order) {
  if (!order) return null;
  const direct = String(order.customerJid || '').trim();
  if (direct && direct.includes('@')) return direct;

  const rawPhone = String(order.customerPhone || order.customer?.whatsappNumber || '').trim();
  const digits = rawPhone.replace(/\D/g, '');
  if (digits.length >= 8) {
    return `${digits}@s.whatsapp.net`;
  }
  return null;
}

/**
 * The text for one order event. `extra.reason` is used by 'rejected'.
 * Returns '' for an unknown kind or a missing order.
 */
export function orderNotificationText(kind, order, extra = {}) {
  if (!order || !order.id) return '';
  switch (kind) {
    case 'accepted':
      return acceptedMessage(order);
    case 'atPickup':
      return atPickupMessage(order);
    case 'delivered':
      return deliveredMessage(order);
    case 'rejected':
      return rejectedMessage(order, extra.reason);
    case 'cancelled':
      return cancelledMessage(order);
    default:
      return '';
  }
}

/**
 * Sends the customer their notification for this order event.
 *
 * Resolves `order.customerJid`, falling back to `customerPhone` / `customer.whatsappNumber`
 * so cloud-synced or restarted orders notify reliably.
 */
export async function notifyCustomer(sock, order, kind, extra = {}) {
  if (!sock || !order) return null;
  const targetJid = resolveCustomerWhatsappJid(order);
  if (!targetJid) return null;
  const text = orderNotificationText(kind, order, extra);
  if (!text) return null;
  await sock.sendMessage(targetJid, { text });
  return text;
}
