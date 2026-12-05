import { useCallback, useEffect, useRef } from 'react';
import type { MutableRefObject, Dispatch, SetStateAction } from 'react';
import { Order, OrderItem, OrderStatus, Screen } from '../types.ts';
import type { User } from '../services/auth.ts';
import { fetchOrdersFromCloud } from '../services/cloudSync.ts';
import { whatsappService, WhatsAppEvent } from '../services/whatsappService.ts';
import { playOrderChime } from '../utils/audioAlert.ts';
import { notifyNewOrder } from '../utils/nativeBridge.ts';
import { orderBelongsTo, ownedOrdersOnly } from '../utils/orderOwnership.ts';
import { electPopupCandidates, mergePolledOrders } from '../utils/orderPolling.ts';
import { normalizeQuantity } from '../utils/stock.ts';

/** Normalizes a backend/cloud order record into the POS `Order` shape. */
export function normalizeIncomingOrder(raw: Record<string, any>): Order {
  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items: OrderItem[] = rawItems.map((item: any) => {
    const rawPrice = item.price ?? 0;
    const priceNum =
      typeof rawPrice === 'number'
        ? rawPrice
        : parseFloat(String(rawPrice).replace(/[^\d.]/g, '') || '0');
    return {
      productId: String(item.id || item.productId || ''),
      name: String(item.name || 'Item'),
      quantity: normalizeQuantity(item.quantity),
      price: `₹${priceNum}`,
    };
  });

  const rawTotal =
    typeof raw.totalAmount === 'number'
      ? raw.totalAmount
      : typeof raw.total === 'number'
        ? raw.total
        : parseFloat(String(raw.totalAmount || raw.total || '0'));

  const computedTotal =
    rawTotal > 0
      ? rawTotal
      : items.reduce((sum, item) => sum + item.quantity * parseFloat(item.price.replace('₹', '') || '0'), 0);

  let mappedStatus = OrderStatus.NEW;
  if (raw.status === 'ACCEPTED' || raw.status === 'PREPARING') mappedStatus = OrderStatus.PREPARING;
  else if (raw.status === 'OUT_FOR_DELIVERY' || raw.status === 'READY_FOR_PICKUP') mappedStatus = OrderStatus.READY_FOR_PICKUP;
  else if (raw.status === 'DELIVERED' || raw.status === 'COMPLETED') mappedStatus = OrderStatus.COMPLETED;
  else if (raw.status === 'REJECTED') mappedStatus = OrderStatus.REJECTED;
  else if (raw.status === 'CANCELLED') mappedStatus = OrderStatus.CANCELLED;

  const customerPhone = String(raw.customer?.whatsappNumber || raw.customerPhone || raw.phone || '');
  const customerAddress = String(raw.customer?.address || raw.deliveryAddress || '—');
  const rawLoc = raw.location || raw.customer?.location || null;
  const urlMatch = customerAddress.match(/https?:\/\/[^\s)]+/);

  return {
    id: String(raw.id || ''),
    status: mappedStatus,
    paymentMethod: (raw.paymentMethod as 'COD' | 'UPI') || 'COD',
    total: computedTotal,
    timestamp: String(raw.createdAt || raw.timestamp || new Date().toISOString()),
    items,
    customer: {
      name: String(raw.customer?.name || raw.customerName || 'WhatsApp Customer'),
      address: customerAddress,
      whatsappNumber: customerPhone,
      mapsUrl: rawLoc?.mapsUrl || raw.mapsUrl || (urlMatch ? urlMatch[0] : undefined),
      latitude: typeof rawLoc?.latitude === 'number' ? rawLoc.latitude : undefined,
      longitude: typeof rawLoc?.longitude === 'number' ? rawLoc.longitude : undefined,
    },
    customerJid: raw.customerJid || (customerPhone ? `${customerPhone}@s.whatsapp.net` : undefined),
    userId: raw.userId ? String(raw.userId) : undefined,
  };
}

function mergeOrderRecord(existing: Order, incoming: Order): Order {
  const effectiveStatus =
    existing.status === OrderStatus.COMPLETED && incoming.status !== OrderStatus.COMPLETED
      ? OrderStatus.COMPLETED
      : incoming.status;
  return {
    ...existing,
    ...incoming,
    status: effectiveStatus,
    total: incoming.total > 0 ? incoming.total : existing.total,
    items: incoming.items.length > 0 ? incoming.items : existing.items,
  };
}

interface UseOrderSyncParams {
  currentUser: User | null;
  currentUserRef: MutableRefObject<User | null>;
  ordersRef: MutableRefObject<Order[]>;
  seenOrderIds: MutableRefObject<Set<string>>;
  activeScreenRef: MutableRefObject<Screen>;
  isOtherModalShowingRef: MutableRefObject<boolean>;
  setOrders: Dispatch<SetStateAction<Order[]>>;
  setNewOrderForPopup: Dispatch<SetStateAction<Order | null>>;
}

/**
 * Keeps orders synchronized with the WhatsApp gateway (SSE + 2.5s poll) and Supabase.
 */
export function useOrderSync({
  currentUser,
  currentUserRef,
  ordersRef,
  seenOrderIds,
  activeScreenRef,
  isOtherModalShowingRef,
  setOrders,
  setNewOrderForPopup,
}: UseOrderSyncParams): void {
  const pollPrimedRef = useRef(false);

  const alertOrder = useCallback(
    (order: Order) => {
      playOrderChime();
      void notifyNewOrder(order);
      if (activeScreenRef.current === Screen.SETTINGS || isOtherModalShowingRef.current) {
        console.log('[WhatsApp Order] Received new order, but popup suppressed due to active modal/screen.');
        return;
      }
      setTimeout(() => setNewOrderForPopup(order), 0);
    },
    [activeScreenRef, isOtherModalShowingRef, setNewOrderForPopup]
  );

  // Initial backend order reconciliation on account login/mount
  useEffect(() => {
    const myId = currentUserRef.current?.id;
    if (!myId) return;

    whatsappService
      .fetchOrders()
      .then((res) => {
        if (!res?.orders?.length) return;
        const backendOrders = ownedOrdersOnly(
          res.orders.map((o: any) => normalizeIncomingOrder(o)).filter((o: Order) => Boolean(o.id)),
          myId
        );
        setOrders((prev) => {
          const prevMap = new Map(prev.map((p) => [p.id, p]));
          const merged: Order[] = [];
          for (const b of backendOrders) {
            const existing = prevMap.get(b.id);
            if (existing) {
              merged.push(mergeOrderRecord(existing, b));
              prevMap.delete(b.id);
            } else {
              merged.push(b);
            }
          }
          for (const remaining of prevMap.values()) merged.push(remaining);
          return merged;
        });
      })
      .catch((err) => {
        console.warn('[Dukan] Failed to fetch backend orders on mount:', err);
      });
  }, [currentUser?.id, currentUserRef, setOrders]);

  // Real-time SSE listener + 2.5s fallback poll
  useEffect(() => {
    const activeUserId = currentUser?.id;
    if (!activeUserId) return;

    const unsubscribe = whatsappService.subscribeToEvents((event: WhatsAppEvent) => {
      if (event.type === 'dukan_new_order' && event.order) {
        const incomingOrder = normalizeIncomingOrder(event.order);
        if (!incomingOrder.id || !orderBelongsTo(incomingOrder, currentUserRef.current?.id)) return;
        if (seenOrderIds.current.has(incomingOrder.id)) return;

        alertOrder(incomingOrder);
        setOrders((prevOrders) => {
          if (prevOrders.some((o) => o.id === incomingOrder.id)) return prevOrders;
          seenOrderIds.current.add(incomingOrder.id);
          localStorage.setItem('dukan-seen-order-ids', JSON.stringify([...seenOrderIds.current]));
          return [incomingOrder, ...prevOrders];
        });
      } else if (event.type === 'dukan_order_updated' && event.order) {
        const updated = normalizeIncomingOrder(event.order);
        if (updated.id && orderBelongsTo(updated, currentUserRef.current?.id)) {
          setOrders((prev) => prev.map((o) => (o.id === updated.id ? mergeOrderRecord(o, updated) : o)));
        }
      }
    });

    pollPrimedRef.current = false;
    const refreshOrders = async () => {
      const myId = currentUserRef.current?.id;
      if (!myId) return;

      const [backend, cloud] = await Promise.all([
        whatsappService.fetchOrders().catch(() => ({ orders: [] })),
        fetchOrdersFromCloud(50).catch(() => null),
      ]);

      const byId = new Map<string, any>();
      for (const order of [
        ...(Array.isArray(backend?.orders) ? backend.orders : []),
        ...(Array.isArray(cloud) ? cloud : []),
      ]) {
        if (!order) continue;
        const id = String(order.id || '');
        if (id && !byId.has(id)) byId.set(id, order);
      }

      const freshOrders = ownedOrdersOnly(
        [...byId.values()].map((o: any) => normalizeIncomingOrder(o)).filter((o: Order) => Boolean(o.id)),
        myId
      );

      const { appeared } = mergePolledOrders(ordersRef.current, freshOrders);
      const electedIds = electPopupCandidates(appeared, seenOrderIds.current, pollPrimedRef.current);
      pollPrimedRef.current = true;

      if (electedIds.length > 0) {
        for (const id of electedIds) seenOrderIds.current.add(id);
        localStorage.setItem('dukan-seen-order-ids', JSON.stringify([...seenOrderIds.current]));
        const first = appeared.find((o) => electedIds.includes(o.id));
        if (first) alertOrder(first);
      }

      setOrders((prev) => {
        const merged = mergePolledOrders(prev, freshOrders);
        return merged.changed ? merged.orders : prev;
      });
    };

    void refreshOrders();
    const pollInterval = setInterval(refreshOrders, 2500);
    return () => {
      unsubscribe();
      clearInterval(pollInterval);
    };
  }, [activeScreenRef, alertOrder, currentUser?.id, currentUserRef, isOtherModalShowingRef, ordersRef, seenOrderIds, setOrders]);
}
