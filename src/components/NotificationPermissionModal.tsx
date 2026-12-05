import React, { useEffect, useState } from 'react';
import {
  NativeNotificationStatus,
  getNativeNotificationStatus,
  openNativeNotificationSettings,
  requestNativeNotificationPermission,
} from '../utils/nativeBridge.ts';

export const NOTIF_PROMPT_DISMISSED_KEY = 'dukan-notif-prompt-dismissed';

interface NotificationPermissionModalProps {
  isOpen: boolean;
  onGranted: () => void;
  onDismiss: () => void;
}

const NotificationPermissionModal: React.FC<NotificationPermissionModalProps> = ({
  isOpen,
  onGranted,
  onDismiss,
}) => {
  const [status, setStatus] = useState<NativeNotificationStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [needsSettings, setNeedsSettings] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setNeedsSettings(false);
    void getNativeNotificationStatus().then((st) => {
      setStatus(st);
      if (st && (!st.granted || st.channel_blocked || !st.sound_enabled)) {
        setNeedsSettings(st.channel_blocked || (st.granted && !st.sound_enabled));
      }
    });
  }, [isOpen]);

  if (!isOpen) return null;

  const handleAllow = async () => {
    setBusy(true);
    const granted = await requestNativeNotificationPermission();
    const fresh = await getNativeNotificationStatus();
    setStatus(fresh);
    setBusy(false);

    if (granted && (!fresh || (fresh.granted && !fresh.channel_blocked))) {
      try {
        localStorage.removeItem(NOTIF_PROMPT_DISMISSED_KEY);
      } catch {
        // Ignore storage unavailable
      }
      onGranted();
      return;
    }

    setNeedsSettings(true);
  };

  const handleOpenSettings = async () => {
    await openNativeNotificationSettings();
  };

  const isMutedByOs = Boolean(status?.granted && (!status.sound_enabled || status.channel_blocked));

  return (
    <div className="fixed inset-0 bg-black bg-opacity-60 backdrop-blur-sm flex items-center justify-center p-4 pt-[max(1rem,env(safe-area-inset-top))] z-50 overflow-y-auto overscroll-contain">
      <div className="bg-[#1A1A1A] rounded-2xl p-6 max-w-sm w-full text-center shadow-lg max-h-[calc(100dvh-env(safe-area-inset-top)-24px)] overflow-y-auto overscroll-contain border border-neutral-800">
        <div className="flex justify-center mb-4">
          <div className="flex h-14 w-14 items-center justify-center rounded-full bg-[#2D2D2D]">
            <span className="material-symbols-outlined text-3xl text-[#E6E6FA]">notifications_active</span>
          </div>
        </div>

        <h2 className="text-white text-xl font-bold mb-2">
          {isMutedByOs ? 'Turn on alert sounds?' : 'Allow notifications?'}
        </h2>

        <p className="text-neutral-300 text-sm mb-5 leading-relaxed">
          {isMutedByOs
            ? 'Android currently has Dukaan order alerts muted or silent. Enable sound & lock-screen popups so you never miss a customer order.'
            : 'Get instant sound & lock-screen alerts whenever a WhatsApp order arrives or an important shop deal goes live.'}
        </p>

        {needsSettings && (
          <p className="text-neutral-400 text-xs mb-4 leading-relaxed">
            If Android did not show a popup or kept sound silent, tap Open App Notification Settings and turn on sound & pop-up alerts.
          </p>
        )}

        <button
          type="button"
          onClick={handleAllow}
          disabled={busy}
          className="w-full bg-[#E6E6FA] text-black font-semibold py-3 rounded-full text-base hover:bg-opacity-90 transition-opacity disabled:opacity-50"
        >
          {busy ? 'Checking permission...' : needsSettings ? 'Recheck permission' : 'Allow notifications'}
        </button>

        {needsSettings && (
          <button
            type="button"
            onClick={handleOpenSettings}
            className="w-full mt-3 bg-[#2D2D2D] text-white font-semibold py-3 rounded-full text-sm hover:bg-neutral-700 transition-colors"
          >
            Open App Notification Settings
          </button>
        )}

        <button
          type="button"
          onClick={onDismiss}
          className="w-full text-neutral-400 text-sm font-medium py-3 mt-1 hover:text-neutral-200 transition-colors"
        >
          Not now
        </button>
      </div>
    </div>
  );
};

export default NotificationPermissionModal;
