import { useCallback, useEffect, useRef } from 'react';
import type { MutableRefObject, Dispatch, SetStateAction } from 'react';
import { Order, OrderItem, OrderStatus, Screen } from '../types.ts';
import type { User } from '../services/auth.ts';
import { fetchOrdersFromCloud } from '../services/cloudSync.ts';
import { whatsappService, WhatsAppEvent } from '../services/whatsappService.ts';
import { isSalesAlertSoundEnabled, playOrderChime } from '../utils/audioAlert.ts';
import { notifyNewOrder } from '../utils/nativeBridge.ts';
import { orderBelongsTo, ownedOrdersOnly } from '../utils/orderOwnership.ts';
import { electPopupCandidates, mergePolledOrders, selectPersistedSeenIds } from '../utils/orderPolling.ts';
import { resolveMonotonicOrderStatus } from '../utils/stockTransitions.ts';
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
  // Monotonic lifecycle, not just COMPLETED: a stale PREPARING poll must not
  // undo a READY order, while a backend REJECTED/CANCELLED still lands.
  const effectiveStatus = resolveMonotonicOrderStatus(existing.status, incoming.status) as OrderStatus;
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
  /**
   * Runs the central stock rule for a transition this hook merely observed
   * (poll/SSE/initial reconciliation), with the order as merged and the
   * status pair that produced it. The caller applies stock at most once
   * per pair, so overlapping paths cannot deduct or restore twice.
   */
  onOrderStatusTransition?: (order: Order, prevStatus: string, nextStatus: string) => void;
  /**
   * Reports transitions of the gateway-auth failure flag: true when the
   * backend rejected the session with 401 (it must not read as "no
   * orders"), false again once a fetch succeeds.
   */
  onSyncAuthErrorChange?: (hasAuthError: boolean) => void;
}

/**
 * Keeps orders synchronized with the WhatsApp gateway (SSE + 2.5s poll) and Supabase.
 *
 * Every async path carries a generation/sequence token checked after each
 * await: a poll that started for one account (or a slow fetch superseded by
 * a newer poll) must never fold its results — orders, popups or stock
 * transitions — into the list of whoever is signed in when it lands.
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
  onOrderStatusTransition,
  onSyncAuthErrorChange,
}: UseOrderSyncParams): void {
  const pollPrimedRef = useRef(false);
  const pollSequenceRef = useRef(0);
  const syncAuthErrorRef = useRef(false);

  // Latest-callback refs, so the long-lived poll/SSE closures always invoke
  // the caller's current handler without resubscribing on every render.
  const transitionCbRef = useRef(onOrderStatusTransition);
  useEffect(() => {
    transitionCbRef.current = onOrderStatusTransition;
  }, [onOrderStatusTransition]);
  const syncAuthCbRef = useRef(onSyncAuthErrorChange);
  useEffect(() => {
    syncAuthCbRef.current = onSyncAuthErrorChange;
  }, [onSyncAuthErrorChange]);

  const reportSyncAuthError = useCallback((hasAuthError: boolean) => {
    if (syncAuthErrorRef.current === hasAuthError) return;
    syncAuthErrorRef.current = hasAuthError;
    syncAuthCbRef.current?.(hasAuthError);
  }, []);

  // Persist only the seen ids still among the recent orders (capped), so
  // the stored set tracks the visible history instead of growing forever.
  const persistSeenOrderIds = useCallback(
    (recentOrders: Order[]) => {
      const persisted = selectPersistedSeenIds(
        seenOrderIds.current,
        (Array.isArray(recentOrders) ? recentOrders : []).map((o) => o?.id),
      );
      seenOrderIds.current = new Set(persisted);
      try {
        localStorage.setItem('dukan-seen-order-ids', JSON.stringify(persisted));
      } catch {
        // Storage unavailable/full: the in-memory set stays pruned anyway.
      }
    },
    [seenOrderIds],
  );

  const alertOrder = useCallback(
    (order: Order) => {
      // The one wired notification toggle: "Sales Alerts" gates the chime.
      // The native notification still fires either way.
      if (isSalesAlertSoundEnabled()) playOrderChime();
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
    let cancelled = false;
    const myId = currentUserRef.current?.id;
    if (!myId) return;

    whatsappService
      .fetchOrders()
      .then((res) => {
        if (cancelled || currentUserRef.current?.id !== myId) return;
        reportSyncAuthError(false);
        if (!res?.orders?.length) return;
        const backendOrders = ownedOrdersOnly(
          res.orders.map((o: any) => normalizeIncomingOrder(o)).filter((o: Order) => Boolean(o.id)),
          myId
        );
        // Remote transitions against the snapshot we hold now (stock rule
        // runs once per prev->next pair in the caller, so a poll repeating
        // the same move afterwards is a no-op there).
        for (const backendOrder of backendOrders) {
          const existing = ordersRef.current.find((o) => o.id === backendOrder.id);
          if (!existing) continue;
          const merged = mergeOrderRecord(existing, backendOrder);
          if (merged.status !== existing.status) {
            transitionCbRef.current?.(merged, String(existing.status), String(merged.status));
          }
        }
        setOrders((prev) => {
          if (cancelled || currentUserRef.current?.id !== myId) return prev;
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
        if (cancelled || currentUserRef.current?.id !== myId) return;
        if ((err as { status?: number })?.status === 401) {
          reportSyncAuthError(true);
          console.warn('[Dukan] Backend orders rejected with 401 on mount — session may have expired.');
        } else {
          console.warn('[Dukan] Failed to fetch backend orders on mount:', err);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [currentUser?.id, currentUserRef, ordersRef, reportSyncAuthError, setOrders]);

  // Real-time SSE listener + 2.5s fallback poll
  useEffect(() => {
    let cancelled = false;
    const activeUserId = currentUser?.id;
    if (!activeUserId) return;

    const unsubscribe = whatsappService.subscribeToEvents((event: WhatsAppEvent) => {
      if (cancelled || currentUserRef.current?.id !== activeUserId) return;
      if (event.type === 'dukan_new_order' && event.order) {
        const incomingOrder = normalizeIncomingOrder(event.order);
        if (!incomingOrder.id || !orderBelongsTo(incomingOrder, currentUserRef.current?.id)) return;
        if (seenOrderIds.current.has(incomingOrder.id)) return;

        alertOrder(incomingOrder);
        setOrders((prevOrders) => {
          if (cancelled || currentUserRef.current?.id !== activeUserId) return prevOrders;
          if (prevOrders.some((o) => o.id === incomingOrder.id)) return prevOrders;
          seenOrderIds.current.add(incomingOrder.id);
          persistSeenOrderIds([incomingOrder, ...prevOrders]);
          return [incomingOrder, ...prevOrders];
        });
      } else if (event.type === 'dukan_order_updated' && event.order) {
        const updated = normalizeIncomingOrder(event.order);
        if (updated.id && orderBelongsTo(updated, currentUserRef.current?.id)) {
          const existing = ordersRef.current.find((o) => o.id === updated.id);
          const merged = existing ? mergeOrderRecord(existing, updated) : null;
          if (existing && merged && merged.status !== existing.status) {
            transitionCbRef.current?.(merged, String(existing.status), String(merged.status));
          }
          setOrders((prev) => {
            if (cancelled || currentUserRef.current?.id !== activeUserId) return prev;
            return prev.map((o) => (o.id === updated.id ? mergeOrderRecord(o, updated) : o));
          });
        }
      }
    });

    pollPrimedRef.current = false;
    const refreshOrders = async () => {
      const seq = ++pollSequenceRef.current;
      const myId = currentUserRef.current?.id;
      if (!myId || myId !== activeUserId) return;

      let backendAuthError = false;
      const [backend, cloud] = await Promise.all([
        whatsappService.fetchOrders().catch((err) => {
          if ((err as { status?: number })?.status === 401) {
            backendAuthError = true;
          } else if (err) {
            console.warn('[Dukan] Order poll fetch failed:', err);
          }
          return { orders: [] as any[] };
        }),
        fetchOrdersFromCloud(50).catch(() => null),
      ]);

      // A newer poll started, the effect cleaned up, or the signed-in
      // account changed while this fetch was in flight: drop it entirely.
      if (cancelled || seq !== pollSequenceRef.current || currentUserRef.current?.id !== activeUserId) return;
      reportSyncAuthError(backendAuthError);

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

      const snapshotMerge = mergePolledOrders(ordersRef.current, freshOrders);
      const electedIds = electPopupCandidates(snapshotMerge.appeared, seenOrderIds.current, pollPrimedRef.current);
      pollPrimedRef.current = true;

      if (electedIds.length > 0) {
        for (const id of electedIds) seenOrderIds.current.add(id);
        persistSeenOrderIds(snapshotMerge.orders);
        const first = snapshotMerge.appeared.find((o) => electedIds.includes(o.id));
        if (first) alertOrder(first);
      }

      // Stock rule for remote arrivals (e.g. a customer-cancelled accepted
      // order): run each observed prev->next pair through the caller once.
      for (const transition of snapshotMerge.transitions) {
        transitionCbRef.current?.(transition.order, transition.prevStatus, transition.nextStatus);
      }

      setOrders((prev) => {
        if (cancelled || currentUserRef.current?.id !== activeUserId) return prev;
        const merged = mergePolledOrders(prev, freshOrders);
        return merged.changed ? merged.orders : prev;
      });
    };

    void refreshOrders();
    const pollInterval = setInterval(refreshOrders, 2500);
    return () => {
      cancelled = true;
      pollSequenceRef.current += 1;
      unsubscribe();
      clearInterval(pollInterval);
      if (syncAuthErrorRef.current) {
        syncAuthErrorRef.current = false;
        syncAuthCbRef.current?.(false);
      }
    };
  }, [activeScreenRef, alertOrder, currentUser?.id, currentUserRef, isOtherModalShowingRef, ordersRef, persistSeenOrderIds, reportSyncAuthError, seenOrderIds, setOrders]);
}
