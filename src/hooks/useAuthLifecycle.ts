import { useEffect, useRef } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import { Order, Product, Screen } from '../types.ts';
import { supabase, isSupabaseConfigured } from '../supabase.ts';
import {
  abandonPendingOAuth,
  clearOAuthPending,
  hasHandledOAuthCode,
  isOAuthExchangeInFlight,
  isOAuthPending,
  listenToAuthState,
  markHandledOAuthCode,
  setOAuthExchangeInFlight,
  User,
} from '../services/auth.ts';
import {
  syncDeviceSessionOnceForAppLoad,
  syncMerchantPreferencesOnceForAppLoad,
  syncOnLogin,
  syncPushTokenToCloud,
  syncUserIdentityOnceForAppLoad,
} from '../services/cloudSync.ts';
import { NOTIF_PROMPT_DISMISSED_KEY } from '../components/NotificationPermissionModal.tsx';
import { markFreshSignIn, consumeFreshSignIn } from '../utils/authOutcome.ts';
import { readEmailConfirmParams, type ConfirmParams } from '../utils/confirmLink.ts';
import { PROFILE_NAME_KEY, resolveGreetingName } from '../utils/greetingName.ts';
import { claimOwnershipReboot, enforceDataOwnership } from '../utils/localStore.ts';
import { hasStoreLocation, saveStoreLocation } from '../utils/location.ts';
import {
  initNativeNotifications,
  registerDeepLinkListener,
  registerNotificationPermissionListener,
  registerNotificationTapListener,
} from '../utils/nativeBridge.ts';
import { hasCompletedOnboarding, ONBOARDING_COMPLETE_KEY } from '../utils/onboardingStatus.ts';
import { SHOP_UPI_ID_KEY, SHOP_UPI_PAYEE_NAME_KEY } from '../utils/upi.ts';
import { resolveTabsFromBusinessType, TabConfig } from '../utils/tabResolver.ts';

function applyCloudProfileToStorage(profile: any): void {
  if (!profile) return;
  const setIf = (key: string, val?: string | null) => {
    if (val) localStorage.setItem(key, val);
  };
  const setIfEmpty = (key: string, val?: string | null) => {
    if (val && !localStorage.getItem(key)) localStorage.setItem(key, val);
  };

  setIf('dukan-language', profile.preferredLanguage);
  setIf('dukan-store-name', profile.storeDetails?.storeName);
  setIf('dukan-store-category', profile.storeDetails?.category);
  setIf(SHOP_UPI_ID_KEY, profile.upiId ?? profile.storeDetails?.upiId);
  setIf(SHOP_UPI_PAYEE_NAME_KEY, profile.upiPayeeName ?? profile.storeDetails?.upiPayeeName);
  setIfEmpty('dukan-store-address', profile.storeDetails?.storeAddress);
  setIfEmpty('dukan-supplier-name', profile.storeDetails?.supplierName);
  if (profile.storeDetails?.supplierWhatsapp && !localStorage.getItem('dukan-supplier-whatsapp')) {
    localStorage.setItem('dukan-supplier-whatsapp', profile.storeDetails.supplierWhatsapp);
    localStorage.setItem('dukan-supplier-whatsapp-display', profile.storeDetails.supplierWhatsapp);
  }
  if (profile.answers) localStorage.setItem('dukan-store-context', JSON.stringify(profile.answers));
  if (profile.onboarding) localStorage.setItem('dukan-business-intelligence-context', JSON.stringify(profile.onboarding));
  setIfEmpty('dukan-profile-name', profile.ownerName);
  if (profile.storeLocation && !hasStoreLocation()) saveStoreLocation(profile.storeLocation);
}

interface UseAuthLifecycleParams {
  currentUserRef: MutableRefObject<User | null>;
  ordersRef: MutableRefObject<Order[]>;
  productsRef: MutableRefObject<Product[]>;
  newOrderForPopupRef: MutableRefObject<Order | null>;
  loadProducts: (products: Product[]) => void;
  t: (key: string, options?: any) => string;
  applyRemoteLanguage: (lang: string | null) => void;
  markLanguageResolved: () => void;
  setCurrentUser: Dispatch<SetStateAction<User | null>>;
  setOrders: Dispatch<SetStateAction<Order[]>>;
  setTabs: Dispatch<SetStateAction<TabConfig[]>>;
  setActiveScreen: Dispatch<SetStateAction<Screen>>;
  setFocusedOrderId: Dispatch<SetStateAction<string | null>>;
  setSettingsSubScreen: Dispatch<SetStateAction<string | null>>;
  setShowAuthModal: Dispatch<SetStateAction<boolean>>;
  setShowOnboarding: Dispatch<SetStateAction<boolean>>;
  setWelcomeBackName: Dispatch<SetStateAction<string | null>>;
  setShowNotifPrompt: Dispatch<SetStateAction<boolean>>;
  setShowPrivacy: Dispatch<SetStateAction<boolean>>;
  setEmailConfirmParams: Dispatch<SetStateAction<ConfirmParams | null>>;
  setError: Dispatch<SetStateAction<string | null>>;
  setInteractionDone: Dispatch<SetStateAction<boolean>>;
}

/**
 * Manages OAuth/deep-link callbacks, notification listeners, Supabase auth sync, and hash routes.
 */
export function useAuthLifecycle({
  currentUserRef,
  ordersRef,
  productsRef,
  newOrderForPopupRef,
  loadProducts,
  t,
  applyRemoteLanguage,
  markLanguageResolved,
  setCurrentUser,
  setOrders,
  setTabs,
  setActiveScreen,
  setFocusedOrderId,
  setSettingsSubScreen,
  setShowAuthModal,
  setShowOnboarding,
  setWelcomeBackName,
  setShowNotifPrompt,
  setShowPrivacy,
  setEmailConfirmParams,
  setError,
  setInteractionDone,
}: UseAuthLifecycleParams): void {
  const authChecked = useRef(false);
  // The user id this session's login sync already ran for. Auth delivery is
  // deduped at the source, but a genuine second SIGNED_IN for the same
  // account must still not re-run syncOnLogin and overwrite local work.
  const syncedForUserRef = useRef<string | null>(null);

  // Native notification channels, OAuth resume recovery, deep links, and notification taps
  useEffect(() => {
    void initNativeNotifications();

    const onResumeCheck = () => {
      if (document.visibilityState !== 'visible' || !isOAuthPending()) return;
      window.setTimeout(async () => {
        if (!isOAuthPending() || isOAuthExchangeInFlight()) return;
        let hasSession = false;
        try {
          const { data } = await supabase.auth.getSession();
          hasSession = Boolean(data?.session?.user);
        } catch {
          hasSession = false;
        }
        if (!isOAuthExchangeInFlight()) abandonPendingOAuth(hasSession);
      }, 3500);
    };
    document.addEventListener('visibilitychange', onResumeCheck);

    const handledAuthCodes = new Set<string>();
    const finishDeepLinkExchange = async (runExchange: () => Promise<{ data: any; error: any }>) => {
      setOAuthExchangeInFlight(true);
      try {
        markFreshSignIn();
        const { data, error: exchangeError } = await runExchange();
        clearOAuthPending();
        if (exchangeError) {
          const { data: sessData } = await supabase.auth.getSession().catch(() => ({ data: { session: null } }));
          if (!sessData?.session?.user && !currentUserRef.current) setError(exchangeError.message);
        } else if (data?.session?.user) {
          setError(null);
          void syncDeviceSessionOnceForAppLoad();
          void syncPushTokenToCloud(data.session.user.id);
        }
      } finally {
        setOAuthExchangeInFlight(false);
      }
    };

    const unlistenDeepLink = registerDeepLinkListener(async (rawUrl) => {
      try {
        const parsed = new URL(rawUrl);
        const code = parsed.searchParams.get('code');
        const hashParams = new URLSearchParams(parsed.hash.startsWith('#') ? parsed.hash.slice(1) : parsed.hash);
        const errorDesc =
          parsed.searchParams.get('error_description') ||
          hashParams.get('error_description') ||
          parsed.searchParams.get('error') ||
          hashParams.get('error');

        if (errorDesc) {
          clearOAuthPending();
          const { data: sessData } = await supabase.auth.getSession().catch(() => ({ data: { session: null } }));
          if (!sessData?.session?.user && !currentUserRef.current) {
            setError(decodeURIComponent(errorDesc.replace(/\+/g, ' ')));
          }
          return;
        }

        if (code && isSupabaseConfigured()) {
          if (handledAuthCodes.has(code) || hasHandledOAuthCode(code)) return;
          handledAuthCodes.add(code);
          markHandledOAuthCode(code);
          await finishDeepLinkExchange(() => supabase.auth.exchangeCodeForSession(code));
          return;
        }

        const accessToken = hashParams.get('access_token');
        const refreshToken = hashParams.get('refresh_token');
        if (accessToken && refreshToken && isSupabaseConfigured()) {
          await finishDeepLinkExchange(() =>
            supabase.auth.setSession({ access_token: accessToken, refresh_token: refreshToken })
          );
          return;
        }

        const confirm = readEmailConfirmParams(rawUrl);
        if (confirm) setEmailConfirmParams(confirm);
      } catch (err) {
        console.warn('[DeepLink] Failed to process callback URL:', err);
      }
    });

    const unlistenNotifTap = registerNotificationTapListener(({ tab, orderId }) => {
      const normalizedTab = String(tab || '').trim().toLowerCase();
      setShowPrivacy(false);
      setShowNotifPrompt(false);
      setSettingsSubScreen(null);

      if (normalizedTab === 'orders' || (!normalizedTab && orderId)) {
        setActiveScreen(Screen.ORDERS);
        if (orderId) setFocusedOrderId(orderId);
      } else if (normalizedTab === 'dashboard') {
        setActiveScreen(Screen.DASHBOARD);
      } else if (normalizedTab === 'catalog') {
        setActiveScreen(Screen.CATALOG);
      } else if (normalizedTab === 'sales') {
        setActiveScreen(Screen.SALES);
      } else if (normalizedTab === 'settings') {
        setActiveScreen(Screen.SETTINGS);
      } else if (normalizedTab === 'insights') {
        setActiveScreen(Screen.DASHBOARD);
        window.setTimeout(() => {
          document.querySelector('[data-tour="dashboard-insights"]')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 160);
      }
    });

    const unlistenNotifPerm = registerNotificationPermissionListener(
      (granted) => {
        if (granted) {
          setShowNotifPrompt(false);
          if (currentUserRef.current?.id) void syncPushTokenToCloud(currentUserRef.current.id);
        } else if (
          currentUserRef.current &&
          localStorage.getItem(NOTIF_PROMPT_DISMISSED_KEY) !== 'true'
        ) {
          setShowNotifPrompt(true);
        }
      },
      () => {
        if (currentUserRef.current?.id) void syncPushTokenToCloud(currentUserRef.current.id);
      }
    );

    return () => {
      document.removeEventListener('visibilitychange', onResumeCheck);
      unlistenDeepLink();
      unlistenNotifTap();
      unlistenNotifPerm();
    };
  }, []);

  // Auth listener & cloud restore
  useEffect(() => {
    return listenToAuthState(async (user, report) => {
      const confirmed = report?.confirmed !== false;
      if (!user && !confirmed) return;

      setCurrentUser(user);
      currentUserRef.current = user;
      if (!user) {
        markLanguageResolved();
        syncedForUserRef.current = null;
        // A confirmed sign-out (explicit SIGNED_OUT, or the initial
        // server check rejecting the cached session with 401) clears the
        // cached identity upstream; show sign-in instead of leaving a
        // phantom signed-in shell. Unconfirmed "no session yet" answers
        // returned above and never reach this.
        if (confirmed) setShowAuthModal(true);
      }

      const droppedForeignData = enforceDataOwnership(user?.id ?? 'guest');
      if (user) {
        localStorage.setItem('dukan-auth-user', JSON.stringify({ id: user.id, email: user.email }));
      }
      if (droppedForeignData) {
        setOrders([]);
        loadProducts([]);
        const signInInFlight = isOAuthPending() || window.location.search.includes('code=');
        if (!signInInFlight && claimOwnershipReboot()) {
          if (newOrderForPopupRef.current) {
            console.warn('[auth-flow] ownership drop while an order popup is open — deferring reload');
          } else {
            window.location.reload();
            return;
          }
        }
      }

      if (!user) return;

      setError(null);
      setShowAuthModal(false);
      localStorage.removeItem('dukan-guest-mode');
      localStorage.removeItem('dukan-oauth-in-progress');

      void syncDeviceSessionOnceForAppLoad();
      void syncUserIdentityOnceForAppLoad();
      void syncPushTokenToCloud(user.id);

      // Per-user, per-session sync guard: mark before the await so a
      // duplicate delivery racing this one cannot start a second sync.
      if (syncedForUserRef.current === user.id) return;
      syncedForUserRef.current = user.id;

      const cloudData = await syncOnLogin(ordersRef.current, productsRef.current, user);
      // The account changed (or signed out) while the restore was in
      // flight: never apply one user's cloud snapshot to another's shell.
      if (currentUserRef.current?.id !== user.id) return;
      applyRemoteLanguage(cloudData.language ?? cloudData.profile?.preferredLanguage ?? null);
      void syncMerchantPreferencesOnceForAppLoad();

      if (cloudData.orders?.length) setOrders(cloudData.orders);
      if (cloudData.products?.length) loadProducts(cloudData.products);
      if (cloudData.profile) {
        applyCloudProfileToStorage(cloudData.profile);
        setTabs(
          resolveTabsFromBusinessType(
            localStorage.getItem('dukan-store-category'),
            localStorage.getItem('dukan-business-intelligence-context'),
            t
          )
        );
      }

      markLanguageResolved();

      const freshSignIn = consumeFreshSignIn();
      const onboardingDone = hasCompletedOnboarding(cloudData.profile, {
        productsCount: cloudData.products?.length ?? 0,
        ordersCount: cloudData.orders?.length ?? 0,
        profileFetchFailed: cloudData.profileFetchFailed,
      });
      if (onboardingDone) {
        localStorage.setItem(ONBOARDING_COMPLETE_KEY, 'true');
        setShowOnboarding(false);
        if (freshSignIn) {
          setWelcomeBackName(
            resolveGreetingName({
              localName: localStorage.getItem(PROFILE_NAME_KEY),
              cloudName: cloudData.profile?.ownerName,
              user,
            })
          );
        }
      } else {
        setWelcomeBackName(null);
        setShowOnboarding(true);
      }
    });
  }, [loadProducts]);

  // Safety net for stalled language resolution
  useEffect(() => {
    const id = setTimeout(markLanguageResolved, 10000);
    return () => clearTimeout(id);
  }, [markLanguageResolved]);

  // Hash route sync
  useEffect(() => {
    const handleHash = () => {
      const hash = window.location.hash.toLowerCase().replace('#', '');
      if (hash === 'orders') setActiveScreen(Screen.ORDERS);
      else if (hash === 'sales') setActiveScreen(Screen.SALES);
      else if (hash === 'catalog') setActiveScreen(Screen.CATALOG);
      else if (hash === 'settings') setActiveScreen(Screen.SETTINGS);
      else if (hash === 'dashboard') setActiveScreen(Screen.DASHBOARD);
    };
    window.addEventListener('hashchange', handleHash);
    return () => window.removeEventListener('hashchange', handleHash);
  }, [setActiveScreen]);

  // Initial mount auth gate
  useEffect(() => {
    try {
      const isOrdersRoute =
        typeof window !== 'undefined' &&
        (window.location.hash.toLowerCase().includes('orders') ||
          window.location.search.toLowerCase().includes('orders'));
      const hasOAuthParams =
        window.location.search.includes('code=') || window.location.hash.includes('access_token=');
      let isOAuthInProgress = isOAuthPending();
      if (isOAuthInProgress && !hasOAuthParams) {
        clearOAuthPending();
        isOAuthInProgress = false;
      }

      const isAuthenticated = Boolean(currentUserRef.current || localStorage.getItem('dukan-auth-user'));
      if (hasOAuthParams || isOAuthInProgress) markFreshSignIn();

      if (isOrdersRoute || hasOAuthParams || isOAuthInProgress) {
        if (!hasOAuthParams && !isOAuthInProgress) markLanguageResolved();
        setInteractionDone(true);
        return;
      }

      if (isAuthenticated) {
        setInteractionDone(true);
        return;
      }

      markLanguageResolved();
      if (!authChecked.current) {
        authChecked.current = true;
        setShowAuthModal(true);
      }
    } catch (err) {
      console.error('Failed to check onboarding status from localStorage', err);
      markLanguageResolved();
      setError('Failed to load onboarding status.');
      setShowAuthModal(true);
    }
  }, []);
}
