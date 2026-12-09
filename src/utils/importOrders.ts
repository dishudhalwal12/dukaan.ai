/**
 * Pure helpers for imported orders (CSV / photo bill / pasted WhatsApp text).
 *
 * The import paths used to mint `B2C-<4 digits>` ids, so two imports in the
 * same evening collided and the second order silently merged into — or was
 * indistinguishable from — the first; every imported order was stamped
 * "now" whatever the CSV said; and the optional AI "normalization" pass over
 * a CSV import could rewrite ids, items and amounts, and was trusted
 * wholesale (one `o.id.replace` away from throwing the whole import away).
 * These helpers give those paths collision-resistant ids, preserved CSV
 * dates, id-dedup on prepend, and a validate-or-drop rule for the AI pass.
 *
 * Kept free of browser/DOM access so they are node-testable like the other
 * utils.
 */

import type { Order, OrderItem } from '../types.ts';
import { normalizeQuantity } from './stock.ts';

/**
 * A collision-resistant import order id: base-36 timestamp + random suffix +
 * a monotonic counter, so ids minted in the same millisecond (or with a
 * mocked/weak random source) still differ. Replaces the 4-digit
 * `B2C-####` space (9,000 values, shared by every shop device).
 */
let importIdCounter = 0;
export const makeImportOrderId = (
  now: number = Date.now(),
  random: () => number = Math.random,
): string => {
  importIdCounter = (importIdCounter + 1) % 36 ** 4;
  const stamp = Math.floor(now).toString(36);
  const rand = Math.floor(Math.abs(random()) * 36 ** 6)
    .toString(36)
    .padStart(6, '0');
  const counter = importIdCounter.toString(36).padStart(3, '0');
  return `B2C-${stamp}-${rand}-${counter}`;
};

/**
 * The display id for a CSV `order id` cell: kept verbatim when the sheet
 * already used our `B2C-…` shape, prefixed otherwise (the historical
 * behaviour). Sheets with no id column get {@link makeImportOrderId} instead
 * of a per-file `generated-1, generated-2…` sequence that collides on every
 * re-import.
 */
export const normalizeImportOrderId = (raw: unknown): string => {
  const id = String(raw ?? '').trim();
  if (!id) return makeImportOrderId();
  return id.startsWith('B2C-') ? id : `B2C-${id}`;
};

/**
 * Prepend `incoming` orders ahead of `prev`, dropping any whose id is
 * already present — in `prev` or earlier in `incoming` itself. An existing
 * row wins over a re-import of the same id, so importing the same CSV twice
 * can never double-count a sale.
 */
export const prependOrdersUnique = (prev: Order[], incoming: Order[]): Order[] => {
  const seen = new Set((Array.isArray(prev) ? prev : []).map((o) => o?.id).filter(Boolean));
  const fresh = (Array.isArray(incoming) ? incoming : []).filter((o) => {
    if (!o?.id || seen.has(o.id)) return false;
    seen.add(o.id);
    return true;
  });
  return [...fresh, ...(Array.isArray(prev) ? prev : [])];
};

/**
 * A numeric price from an import cell, or 0 for anything unusable.
 *
 * The sign survives cleaning ("-5" is -5, not 5) so a negative amount clamps
 * to 0 rather than being laundered into a positive one by stripping the
 * minus. Currency symbols, thousands separators and spaces are removed.
 */
export const parseImportPrice = (value: unknown): number => {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : 0;
  const cleaned = String(value ?? '').replace(/[₹,\s]/g, '');
  const parsed = parseFloat(cleaned);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
};

/** Lines total under the same quantity rule stock uses: `<= 0` counts as 1. */
export const importOrderTotal = (items: OrderItem[]): number =>
  (Array.isArray(items) ? items : []).reduce((sum, item) => {
    return sum + parseImportPrice(item?.price) * normalizeQuantity(item?.quantity);
  }, 0);

/** Items with quantities forced through {@link normalizeQuantity}. */
export const normalizeImportItems = (items: OrderItem[]): OrderItem[] =>
  (Array.isArray(items) ? items : []).map((item) => ({
    ...item,
    quantity: normalizeQuantity(item?.quantity),
  }));

/**
 * Parse a CSV date/time cell to an ISO string, or null when the cell holds
 * nothing usable (the caller then stamps "now", as before).
 *
 * Indian sheets write day-first dates, so `05/01/2026` is 5 January — the
 * JS engine's US-first reading is overridden for the explicit
 * `DD/MM/YYYY`, `DD-MM-YYYY` and `YYYY-MM-DD` shapes (validated as real
 * calendar dates, so `31/02/2026` is refused). A trailing time is kept;
 * a bare `HH:MM` time is placed on today's date. Other strings fall back to
 * `Date.parse` (ISO timestamps, "Jan 5, 2026", …). Explicit components are
 * built in UTC so the preserved calendar date does not shift with the
 * device timezone.
 */
export const parseImportDate = (value: unknown): string | null => {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  // An 8-digit integer is a compact YYYYMMDD cell (handled with the string
  // shapes below), not an epoch timestamp from 1970.
  const compactNumber =
    typeof value === 'number' && /^\d{8}$/.test(String(Math.trunc(value))) ? String(Math.trunc(value)) : null;
  if (typeof value === 'number' && !compactNumber) {
    if (!Number.isFinite(value) || value <= 0) return null;
    // Epoch seconds (10 digits) or milliseconds (13 digits).
    const ms = value < 10_000_000_000 ? value * 1000 : value;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }

  const text = compactNumber ?? String(value ?? '').trim();
  if (!text) return null;

  const utcFromParts = (
    year: number, month: number, day: number,
    hour = 0, minute = 0, second = 0,
  ): string | null => {
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
    const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
    // Date.UTC rolls overflow into the next month; a mismatch means the
    // sheet claimed a date that does not exist (e.g. 31 Feb).
    if (
      date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day ||
      date.getUTCHours() !== hour || date.getUTCMinutes() !== minute || date.getUTCSeconds() !== second
    ) return null;
    return date.toISOString();
  };

  // Time only ("14:30", "2:30:05 PM" is left to Date.parse): today at HH:MM.
  const timeOnly = text.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (timeOnly) {
    const now = new Date();
    return utcFromParts(
      now.getUTCFullYear(), now.getUTCMonth() + 1, now.getUTCDate(),
      Number(timeOnly[1]), Number(timeOnly[2]), Number(timeOnly[3] ?? 0),
    );
  }

  // DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY with optional time.
  const dayFirst = text.match(
    /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/,
  );
  if (dayFirst) {
    return utcFromParts(
      Number(dayFirst[3]), Number(dayFirst[2]), Number(dayFirst[1]),
      Number(dayFirst[4] ?? 0), Number(dayFirst[5] ?? 0), Number(dayFirst[6] ?? 0),
    );
  }

  // YYYY-MM-DD with optional time.
  const yearFirst = text.match(
    /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/,
  );
  if (yearFirst) {
    return utcFromParts(
      Number(yearFirst[1]), Number(yearFirst[2]), Number(yearFirst[3]),
      Number(yearFirst[4] ?? 0), Number(yearFirst[5] ?? 0), Number(yearFirst[6] ?? 0),
    );
  }

  // Compact YYYYMMDD, as some exports write it.
  const compact = text.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (compact) {
    return utcFromParts(Number(compact[1]), Number(compact[2]), Number(compact[3]));
  }

  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
};

/**
 * Validate an AI model's "normalized" version of a parsed CSV import against
 * the parsed originals. Returns rebuilt orders, or null when the model's
 * output does not check out — the caller then keeps the parsed originals.
 *
 * The rule (validate-or-drop, never partially trust):
 *   * the output is an array with exactly one entry per parsed order;
 *   * every original order id is present exactly once (a missing, invented
 *     or duplicated id — or a non-string `id` — rejects the whole output);
 *   * each order keeps exactly its parsed item count;
 *   * item names may be reworded (typos fixed) but fall back to the parsed
 *     name when blank; quantities go through `normalizeQuantity`, so a
 *     model-supplied `-5` becomes 1 rather than a negative line; a
 *     non-positive/unparseable price falls back to the parsed price;
 *   * the total recomputed from those validated items must match the parsed
 *     order's total (within a paisa) — an AI pass that alters amounts is
 *     dropped whole instead of rewriting the shop's sales records;
 *   * customer, payment method, status and timestamp always come from the
 *     parsed original, never from the model.
 */
export const validateAiNormalizedOrders = (originals: Order[], modelOutput: unknown): Order[] | null => {
  const originalList = Array.isArray(originals) ? originals : [];
  if (!Array.isArray(modelOutput) || modelOutput.length !== originalList.length) return null;

  const originalById = new Map(originalList.map((o) => [o.id, o]));
  const validatedById = new Map<string, Order>();

  for (const rawOrder of modelOutput as any[]) {
    const id = typeof rawOrder?.id === 'string' ? rawOrder.id.trim() : '';
    if (!id || validatedById.has(id)) return null;
    const original = originalById.get(id);
    if (!original) return null;

    const originalItems = Array.isArray(original.items) ? original.items : [];
    const modelItems = rawOrder?.items;
    if (!Array.isArray(modelItems) || modelItems.length !== originalItems.length) return null;

    const items: OrderItem[] = modelItems.map((rawItem: any, index: number) => {
      const originalItem = originalItems[index];
      const modelName = typeof rawItem?.name === 'string' ? rawItem.name.trim() : '';
      const modelPrice = parseImportPrice(rawItem?.price);
      return {
        productId: originalItem.productId,
        name: modelName || originalItem.name,
        quantity: normalizeQuantity(rawItem?.quantity),
        price: modelPrice > 0 ? String(modelPrice) : String(parseImportPrice(originalItem.price)),
      };
    });

    const total = importOrderTotal(items);
    if (Math.abs(total - Number(original.total ?? 0)) > 0.01) return null;

    validatedById.set(id, { ...original, items, total: Number(total.toFixed(2)) });
  }

  if (validatedById.size !== originalList.length) return null;
  // Original order (the sheet's), with the validated items folded in.
  return originalList.map((o) => validatedById.get(o.id) as Order);
};
