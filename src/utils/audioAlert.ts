// Dual-tone doorbell chime synthesizer via Web Audio API (zero external assets)

/**
 * The Notifications screen's "Sales Alerts" switch, as the new-order sound
 * reads it. Stored by that screen as JSON under `dukan-notif-sales-alerts`;
 * default ON when unset or corrupt — an unreadable preference must not mute
 * a shop's order chime.
 */
export const SALES_ALERTS_STORAGE_KEY = 'dukan-notif-sales-alerts';

export function isSalesAlertSoundEnabled(
  storage: { getItem: (key: string) => string | null } | null | undefined =
    typeof window !== 'undefined' ? window.localStorage : null,
): boolean {
  try {
    const raw = storage?.getItem(SALES_ALERTS_STORAGE_KEY);
    return raw === null || raw === undefined ? true : JSON.parse(raw) !== false;
  } catch {
    return true;
  }
}

let audioCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  if (!audioCtx) {
    const AudioContextClass = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (AudioContextClass) {
      audioCtx = new AudioContextClass();
    }
  }
  if (audioCtx && audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

/**
 * Plays a pleasant, crisp dual-tone alert chime (A5 880Hz -> E5 659.25Hz)
 * designed for incoming production WhatsApp orders.
 */
export function playOrderChime(): void {
  try {
    const ctx = getAudioContext();
    if (!ctx) return;

    const now = ctx.currentTime;

    // Tone 1: 880 Hz (A5)
    const osc1 = ctx.createOscillator();
    const gain1 = ctx.createGain();
    osc1.type = 'sine';
    osc1.frequency.setValueAtTime(880, now);
    gain1.gain.setValueAtTime(0.35, now);
    gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.35);

    osc1.connect(gain1);
    gain1.connect(ctx.destination);

    osc1.start(now);
    osc1.stop(now + 0.35);

    // Tone 2: 659.25 Hz (E5) - starts slightly offset (ding-dong effect)
    const osc2 = ctx.createOscillator();
    const gain2 = ctx.createGain();
    osc2.type = 'sine';
    osc2.frequency.setValueAtTime(659.25, now + 0.16);
    gain2.gain.setValueAtTime(0.4, now + 0.16);
    gain2.gain.exponentialRampToValueAtTime(0.001, now + 0.65);

    osc2.connect(gain2);
    gain2.connect(ctx.destination);

    osc2.start(now + 0.16);
    osc2.stop(now + 0.65);
  } catch (err) {
    console.warn('[AudioAlert] Web Audio playback failed:', err);
  }
}
