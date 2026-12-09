/**
 * Reconciliation for the 2.5 s order poll.
 *
 * The SSE stream is the alerting path, but it can be slow or dropped behind a
 * proxy — when it is, the poll is the only thing that sees a new order. Letting
 * the poll raise the popup needs two guards, kept here so they can be reasoned
 * about (and tested) without React:
 *
 *   * the first poll of a session sees the whole backlog at once, so it must
 *     elect nobody (see `electPopupCandidates` — this is the "one chime per
 *     order" storm that the SSE-only path avoided);
 *   * an order is elected once, and the caller records it, so a later poll that
 *     keeps returning the same order cannot pop it again.
 *
 * It also owns the lifecycle rule for merges: status moves only forward
 * (NEW -> PREPARING -> READY -> COMPLETED), except that a backend
 * REJECTED/CANCELLED may land from any live status. Every status change the
 * merge makes is reported in `transitions` so the caller can run the stock
 * rule for remote arrivals too (see `stockTransitions.ts`) — a poll-side
 * customer cancellation of an accepted order must restore stock, and a
 * remote accept must deduct it, exactly once.
 *
 * Pure functions: no state, no clock, no network.
 */

import type { Order } from '../types.ts';
import { resolveMonotonicOrderStatus } from './stockTransitions.ts';

export interface PollTransition {
  orderId: string;
  /** Status before the merge, verbatim. */
  prevStatus: string;
  /** Status after the merge (monotonic-resolved), verbatim. */
  nextStatus: string;
  /** The merged order, for its items/total. */
  order: Order;
}

export interface PollMerge {
  /** The next list: newly discovered orders first, then the stored ones in order. */
  orders: Order[];
  /** The fresh rows the client had never seen — the popup candidates. */
  appeared: Order[];
  /** True when anything moved, so the caller can skip a pointless re-render. */
  changed: boolean;
  /** Status changes applied to already-known orders, in stored-list order. */
  transitions: PollTransition[];
}

/**
 * Fold a poll response into the stored list.
 *
 * A stored row is updated from its fresh twin, except that a fresh zero total or
 * an empty item list never blanks a value the client already knows, and the
 * status never regresses along the lifecycle (a fresh
 * REJECTED/CANCELLED from the backend may still land — see
 * `resolveMonotonicOrderStatus`).
 */
export const mergePolledOrders = (prev: Order[], fresh: Order[]): PollMerge => {
  const safePrev = Array.isArray(prev) ? prev : [];
  const safeFresh = Array.isArray(fresh) ? fresh : [];

  const prevById = new Map(safePrev.map((o) => [o.id, o]));
  const updates = new Map<string, Order>();
  const transitions: PollTransition[] = [];
  const appeared: Order[] = [];

  for (const next of safeFresh) {
    const existing = prevById.get(next.id);
    if (!existing) {
      appeared.push(next);
      continue;
    }

    const status = resolveMonotonicOrderStatus(existing.status, next.status);
    const total = next.total > 0 ? next.total : existing.total;
    const items = next.items && next.items.length > 0 ? next.items : existing.items;

    if (status !== existing.status || total !== existing.total || items !== existing.items) {
      const merged: Order = { ...existing, ...next, status: status as Order['status'], total, items };
      updates.set(next.id, merged);
      if (status !== existing.status) {
        transitions.push({
          orderId: next.id,
          prevStatus: String(existing.status),
          nextStatus: String(status),
          order: merged,
        });
      }
    }
  }

  const mergedPrev = safePrev.map((o) => updates.get(o.id) ?? o);

  return {
    orders: [...appeared, ...mergedPrev],
    appeared,
    changed: appeared.length > 0 || updates.size > 0,
    transitions,
  };
};

/**
 * Which of the orders a poll just discovered may raise a popup.
 *
 * `primed` is false until the first poll has been folded in. A poll that elects
 * nothing still primes the caller, so a fresh browser marks the whole backlog as
 * seen and only a genuinely new order pops afterwards.
 */
export const electPopupCandidates = (
  appeared: Order[],
  seenIds: Set<string>,
  primed: boolean,
): string[] => {
  if (!primed) return [];
  return (Array.isArray(appeared) ? appeared : [])
    .filter((order) => !seenIds.has(order.id))
    .map((order) => order.id);
};
