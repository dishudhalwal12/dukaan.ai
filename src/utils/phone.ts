/**
 * Phone-number normalization for WhatsApp links and supplier saves.
 *
 * One rule everywhere: strip punctuation (`+`, spaces, dashes, brackets),
 * drop an international `00` prefix or a trunk `0`, and treat a bare 10-digit
 * number as Indian by prepending `91`. Anything else (a full international
 * number) is passed through as digits.
 *
 * Imported / walk-in orders carry NO number (`whatsappNumber: ''`) — the old
 * `generateRandomPhoneNumber` fabricated a plausible-looking stranger for
 * every CSV/photo import, and the order modal then offered to chat with them.
 * That helper is gone on purpose; callers use `''` for "no real customer
 * number", and `isPlausibleWhatsAppNumber` decides whether a chat action may
 * be shown at all.
 */
export const toWhatsAppDigits = (raw: unknown): string => {
  let digits = String(raw ?? '').replace(/[^0-9]/g, '');
  if (!digits) return '';
  // International dialling prefix written out longhand: 0091…
  if (digits.startsWith('00')) digits = digits.slice(2);
  // Trunk prefix: 09876543210 is the same Indian number as 9876543210.
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  // Bare 10-digit Indian mobile.
  if (digits.length === 10) digits = `91${digits}`;
  return digits;
};

/**
 * Whether `raw` could be a real WhatsApp destination: 10–15 digits after
 * normalization (E.164 bounds). Empty, short or junk input is not — imported
 * walk-in orders, whose number is now `''`, correctly fail this check and
 * hide the chat action.
 */
export const isPlausibleWhatsAppNumber = (raw: unknown): boolean => {
  const digits = toWhatsAppDigits(raw);
  return digits.length >= 10 && digits.length <= 15;
};
