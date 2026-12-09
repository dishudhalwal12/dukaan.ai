
import React, { useState, useEffect, useCallback } from 'react';
import SettingsSubHeader from '../../components/SettingsSubHeader.tsx';
import ToggleSwitch from '../../components/ToggleSwitch.tsx';
import { useLanguage } from '../../contexts/LanguageContext.tsx';
import {
  NativeNotificationStatus,
  getNativeNotificationStatus,
  isTauri,
  openNativeNotificationSettings,
  requestNativeNotificationPermission,
} from '../../utils/nativeBridge.ts';

interface NotificationItemProps {
    id: string;
    label: string;
    description: string;
    initialState: boolean;
}

/** A stored toggle survives corruption: anything that is not a JSON boolean
 * falls back to the row's default instead of throwing on first render. */
const readStoredToggle = (storageKey: string, fallback: boolean): boolean => {
    try {
        const saved = localStorage.getItem(storageKey);
        if (saved === null) return fallback;
        const parsed = JSON.parse(saved);
        return typeof parsed === 'boolean' ? parsed : fallback;
    } catch {
        return fallback;
    }
};

const NotificationItem: React.FC<NotificationItemProps> = ({ id, label, description, initialState }) => {
    const storageKey = `dukan-notif-${id}`;
    const [isEnabled, setIsEnabled] = useState(() => readStoredToggle(storageKey, initialState));

    useEffect(() => {
        try {
            localStorage.setItem(storageKey, JSON.stringify(isEnabled));
        } catch {
            // Storage unavailable/full: the toggle still works this session.
        }
    }, [isEnabled, storageKey]);

    return (
        <div className="flex items-center justify-between p-4 bg-[#1A1A1A] rounded-lg">
            <div className="flex-1 pr-4">
                <p className="font-semibold text-white">{label}</p>
                <p className="text-sm text-neutral-400">{description}</p>
            </div>
            <ToggleSwitch id={id} checked={isEnabled} onChange={setIsEnabled} />
        </div>
    );
};


const NotificationsScreen: React.FC<{ onBack: () => void }> = ({ onBack }) => {
    const { t } = useLanguage();
    const nativeMode = isTauri();
    const [nativeStatus, setNativeStatus] = useState<NativeNotificationStatus | null>(null);
    const [checking, setChecking] = useState(false);

    const refreshStatus = useCallback(async () => {
        if (!nativeMode) return;
        const st = await getNativeNotificationStatus();
        setNativeStatus(st);
    }, [nativeMode]);

    useEffect(() => {
        void refreshStatus();
        if (!nativeMode) return;
        const onVisible = () => {
            if (document.visibilityState === 'visible') void refreshStatus();
        };
        document.addEventListener('visibilitychange', onVisible);
        return () => document.removeEventListener('visibilitychange', onVisible);
    }, [nativeMode, refreshStatus]);

    const handleEnableAlerts = async () => {
        setChecking(true);
        const granted = await requestNativeNotificationPermission();
        await refreshStatus();
        setChecking(false);
        if (!granted) {
            await openNativeNotificationSettings();
        }
    };

    return (
        <div>
            <SettingsSubHeader title={t('notifications_title')} onBack={onBack} />
            <div className="p-4 space-y-3">
                {nativeMode && (
                    <div className="p-4 bg-[#1A1A1A] rounded-xl border border-neutral-800 space-y-3">
                        <div className="flex items-start justify-between gap-3">
                            <div>
                                <p className="font-semibold text-white">Device Alerts &amp; Sound</p>
                                <p className="text-xs text-neutral-400 mt-0.5">
                                    {nativeStatus?.granted && nativeStatus.sound_enabled && !nativeStatus.channel_blocked
                                        ? 'Notifications and custom Dukaan alert chimes are active.'
                                        : 'Enable OS notifications & sound so order alerts ring even when closed.'}
                                </p>
                            </div>
                            <span className={`px-2.5 py-1 rounded-full text-[11px] font-semibold ${
                                nativeStatus?.granted && nativeStatus.sound_enabled && !nativeStatus.channel_blocked
                                    ? 'bg-emerald-950/60 text-emerald-300 border border-emerald-700/50'
                                    : 'bg-amber-950/60 text-amber-300 border border-amber-700/50'
                            }`}>
                                {nativeStatus?.granted
                                    ? (nativeStatus.sound_enabled && !nativeStatus.channel_blocked ? 'Active' : 'Muted')
                                    : 'Off'}
                            </span>
                        </div>
                        <div className="flex gap-2">
                            {!nativeStatus?.granted && (
                                <button
                                    type="button"
                                    onClick={handleEnableAlerts}
                                    disabled={checking}
                                    className="flex-1 bg-[#E6E6FA] text-black font-semibold py-2 px-3 rounded-lg text-xs"
                                >
                                    {checking ? 'Checking...' : 'Allow Notifications'}
                                </button>
                            )}
                            <button
                                type="button"
                                onClick={() => void openNativeNotificationSettings()}
                                className="flex-1 bg-[#2D2D2D] text-white font-medium py-2 px-3 rounded-lg text-xs hover:bg-neutral-700"
                            >
                                Open Notification Settings
                            </button>
                        </div>
                    </div>
                )}
                {/* Only rows with a real path behind them stay:
                    - sales-alerts gates the new-order chime in useOrderSync
                      (isSalesAlertSoundEnabled), which also fires the native
                      notification;
                    - inventory-alerts, ai-insights and promotions had no
                      backend/alert path reading them at all (low stock only
                      appears as dashboard insights, there is no weekly
                      summary or promo sender), so those dead switches were
                      removed rather than left claiming to work. */}
                <NotificationItem
                    id="sales-alerts"
                    label="Sales Alerts"
                    description="Play the new-order sound when a sale arrives."
                    initialState={true}
                />
            </div>
        </div>
    );
};

export default NotificationsScreen;