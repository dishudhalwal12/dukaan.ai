/**
 * Order-lifecycle and stock-delta rules shared by every transition path.
 *
 * Pure functions over status *strings* (no enum import), so this module runs
 * under node's type-stripping in tests, exactly like `orderStatus.ts`.
 *
 * Two vocabularies reach the UI: the UI enum (`NEW / PREPARING /
 * READY_FOR_PICKUP / COMPLETED / REJECTED / CANCELLED`) and the engine/cloud
 * one (`PENDING / ACCEPTED / OUT_FOR_DELIVERY / DELIVERED / CANCELLED`).
 * Both canonicalise onto the UI names below before any comparison, so a
 * transition detected via poll, SSE, cloud sync or a local tap is judged
 * identically.
 *
 * Stock rule (the single rule every path must use):
 *   * entering the PREPARING family (`PREPARING`/`ACCEPTED` through
 *     `READY_FOR_PICKUP`/`OUT_FOR_DELIVERY`) from `NEW` deducts stock (-1);
 *   * leaving the PREPARING family into `REJECTED`/`CANCELLED` restores it (+1);
 *   * every other move (within the family, onwards to `COMPLETED`, or a
 *     `NEW -> REJECTED/CANCELLED` that never deducted) changes nothing (0).
 *
 * MCP-channel exception (2026-12-10): `mcp_place_order` decrements stock
 * atomically at placement, so an MCP order is already deducted while still
 * NEW. Accepting it must NOT deduct again (0), and rejecting/cancelling it
 * from NEW or PREPARING-family must restore (+1).
 */

export type CanonicalOrderStatus =
  | 'NEW'
  | 'PREPARING'
  | 'READY_FOR_PICKUP'
  | 'COMPLETED'
  | 'REJECTED'
  | 'CANCELLED';

/** UI name <- every spelling either vocabulary uses for it. */
const CANONICAL_BY_RAW: Record<string, CanonicalOrderStatus> = {
  NEW: 'NEW',
  PENDING: 'NEW',
  PREPARING: 'PREPARING',
  ACCEPTED: 'PREPARING',
  READY_FOR_PICKUP: 'READY_FOR_PICKUP',
  OUT_FOR_DELIVERY: 'READY_FOR_PICKUP',
  COMPLETED: 'COMPLETED',
  DELIVERED: 'COMPLETED',
  REJECTED: 'REJECTED',
  CANCELLED: 'CANCELLED',
};

/** Canonical UI status for any raw spelling, or null when unrecognised. */
export const canonicalOrderStatus = (status: unknown): CanonicalOrderStatus | null =>
  CANONICAL_BY_RAW[String(status ?? '').trim().toUpperCase()] ?? null;

/** Forward lifecycle NEW -> PREPARING -> READY -> COMPLETED. Dead ends unranked. */
const LIFECYCLE_RANK: Record<CanonicalOrderStatus, number> = {
  NEW: 0,
  PREPARING: 1,
  READY_FOR_PICKUP: 2,
  COMPLETED: 3,
  REJECTED: -1,
  CANCELLED: -1,
};

/** Rank on the forward lifecycle; REJECTED/CANCELLED and unknowns rank below NEW. */
export const orderLifecycleRank = (status: unknown): number => {
  const canonical = canonicalOrderStatus(status);
  return canonical ? LIFECYCLE_RANK[canonical] : -1;
};

/** True for the dead ends a backend may impose from any live status. */
export const isDeadOrderStatus = (status: unknown): boolean => {
  const canonical = canonicalOrderStatus(status);
  return canonical === 'REJECTED' || canonical === 'CANCELLED';
};

/**
 * The status a merge must keep: the further-advanced of the two, except that
 * an incoming REJECTED/CANCELLED (a backend/customer final state) always wins
 * over a live one — that is how a customer-cancelled accepted order arrives.
 * A stored dead/completed order likewise never regresses to a live status
 * (an incoming dead state still wins, per the exception above).
 *
 * Returns one of the two input strings verbatim, so callers keep whichever
 * vocabulary the winning side spoke.
 */
export const resolveMonotonicOrderStatus = (existingStatus: unknown, incomingStatus: unknown): string => {
  const existing = String(existingStatus ?? '');
  const incoming = String(incomingStatus ?? '');
  if (!existing) return incoming;
  if (!incoming) return existing;
  if (incoming === existing) return existing;

  const existingCanonical = canonicalOrderStatus(existing);
  const incomingCanonical = canonicalOrderStatus(incoming);
  // An unrecognised incoming value must never overwrite a known one.
  if (!incomingCanonical) return existing;
  // Backend/customer final states may land from any live status.
  if (incomingCanonical === 'REJECTED' || incomingCanonical === 'CANCELLED') return incoming;
  // A stored final state (completed or dead) never regresses to a live one.
  if (
    existingCanonical === 'COMPLETED' ||
    existingCanonical === 'REJECTED' ||
    existingCanonical === 'CANCELLED'
  ) {
    return existing;
  }
  // Both live: keep whichever is further along the lifecycle.
  return orderLifecycleRank(incoming) >= orderLifecycleRank(existing) ? incoming : existing;
};

/** True while stock for this order is deducted: PREPARING family (incl. READY). */
export const isStockDeductedStatus = (status: unknown): boolean => {
  const canonical = canonicalOrderStatus(status);
  return canonical === 'PREPARING' || canonical === 'READY_FOR_PICKUP';
};

/**
 * Stock direction for a prev -> next transition: -1 deduct, +1 restore,
 * 0 no stock movement. See the module header for the rule.
 *
 * Note the guards that make this safe to run for *every* transition,
 * including remote ones: `NEW -> CANCELLED` restores nothing (nothing was
 * deducted), moves within the PREPARING family deduct nothing extra, and
 * `COMPLETED -> PREPARING` (a regression merges must block anyway) deducts
 * nothing.
 */
export const stockDeltaForTransition = (
  prevStatus: unknown,
  nextStatus: unknown,
  channel?: string | null
): -1 | 0 | 1 => {
  const prev = canonicalOrderStatus(prevStatus);
  const next = canonicalOrderStatus(nextStatus);
  if (!prev || !next || prev === next) return 0;

  const prevDeducted = prev === 'PREPARING' || prev === 'READY_FOR_PICKUP';
  const nextDeducted = next === 'PREPARING' || next === 'READY_FOR_PICKUP';
  const nextDead = next === 'REJECTED' || next === 'CANCELLED';

  // MCP orders: stock was decremented by mcp_place_order at placement
  // (while NEW), so accept moves nothing and death from NEW or from the
  // PREPARING family restores it. See module header.
  if (channel === 'mcp') {
    return nextDead && (prev === 'NEW' || prevDeducted) ? 1 : 0;
  }

  if (prevDeducted && nextDead) return 1;
  if (prev === 'NEW' && nextDeducted) return -1;
  return 0;
};
