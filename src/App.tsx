import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import BottomNav from './components/BottomNav.tsx';
import NewOrderModal from './components/NewOrderModal.tsx';
import NotificationPermissionModal, { NOTIF_PROMPT_DISMISSED_KEY } from './components/NotificationPermissionModal.tsx';
import Toast from './components/Toast.tsx';
import WelcomeBackModal from './components/WelcomeBackModal.tsx';
import type { DemoOrderStep } from './components/Walkthrough/VirtualDemoOrderCard.tsx';
import type { WalkthroughTourHandle } from './components/Walkthrough/WalkthroughTour.tsx';
import { tourStepForDemoState, demoStateForTourStep } from './components/Walkthrough/tourSteps.js';
import { LanguageProvider, LANGUAGE_STORAGE_KEY, useLanguage } from './contexts/LanguageContext.tsx';
import { ProductProvider, useProducts } from './contexts/ProductContext.tsx';
import { useAuthLifecycle } from './hooks/useAuthLifecycle.ts';
import { useOrderSync } from './hooks/useOrderSync.ts';
import DashboardScreen from './screens/DashboardScreen.tsx';
import { getAuthUrlError, signOutUser, User } from './services/auth.ts';
import {
  deactivatePushTokenInCloud,
  isNewSignupForWalkthrough,
  syncOrdersToCloud,
  syncPushTokenToCloud,
  updateOrderStatusInCloud,
} from './services/cloudSync.ts';
import { whatsappService } from './services/whatsappService.ts';
import { Order, OrderItem, OrderStatus, Product, Screen } from './types.ts';
import { captureEmailConfirmParams, type ConfirmParams } from './utils/confirmLink.ts';
import { clearLocalStore, currentIdentity, enforceDataOwnership } from './utils/localStore.ts';
import { installMobileViewport } from './utils/mobileViewport.ts';
import { getNativeNotificationStatus, isTauri, triggerHaptic } from './utils/nativeBridge.ts';
import { isMcpOrderId } from './utils/orderOwnership.ts';
import { isFinalOrderStatus, isNewOrder } from './utils/orderStatus.ts';
import { prependOrdersUnique } from './utils/importOrders.ts';
import { parseSeenOrderIds } from './utils/orderPolling.ts';
import { normalizeQuantity } from './utils/stock.ts';
import { canonicalOrderStatus, stockDeltaForTransition } from './utils/stockTransitions.ts';
import { resolveTabsFromBusinessType, TabConfig } from './utils/tabResolver.ts';
import { getInstallId } from './utils/telemetry.ts';

const SalesScreen = lazy(() => import('./screens/SalesScreen.tsx'));
const OrdersScreen = lazy(() => import('./screens/OrdersScreen.tsx'));
const CatalogScreen = lazy(() => import('./screens/CatalogScreen.tsx'));
const SettingsScreen = lazy(() => import('./screens/SettingsScreen.tsx'));
const PrivacyPolicyScreen = lazy(() => import('./screens/settings/PrivacyPolicyScreen.tsx'));
const OnboardingFlow = lazy(() => import('./screens/OnboardingFlow.tsx'));
const AuthModal = lazy(() => import('./components/AuthModal.tsx'));
const EmailConfirmScreen = lazy(() => import('./components/EmailConfirmScreen.tsx'));
const WalkthroughTour = lazy(() => import('./components/Walkthrough/WalkthroughTour.tsx'));

const WALKTHROUGH_STORAGE_KEY = 'dukan-walkthrough-completed';

const getInitialScreen = (): Screen => {
  if (typeof window !== 'undefined') {
    const hash = window.location.hash.toLowerCase().replace('#', '');
    const tab = new URLSearchParams(window.location.search).get('tab')?.toLowerCase();
    const target = hash || tab;
    if (target === 'orders') return Screen.ORDERS;
    if (target === 'sales') return Screen.SALES;
    if (target === 'catalog') return Screen.CATALOG;
    if (target === 'settings') return Screen.SETTINGS;
    if (target === 'dashboard') return Screen.DASHBOARD;
  }
  return Screen.DASHBOARD;
};

const AppContent: React.FC = () => {
  const { t, applyRemoteLanguage, markLanguageResolved } = useLanguage();
  const [activeScreen, setActiveScreen] = useState<Screen>(getInitialScreen);
  const [orders, setOrders] = useState<Order[]>(() => {
    enforceDataOwnership(currentIdentity());
    try {
      const stored = localStorage.getItem('dukaan-sales-data') || localStorage.getItem('dukan-orders');
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed)) return parsed;
      }
      return [];
    } catch (err) {
      console.error('Failed to load orders from localStorage', err);
      return [];
    }
  });

  const [newOrderForPopup, setNewOrderForPopup] = useState<Order | null>(null);
  const newOrderForPopupRef = useRef<Order | null>(null);
  useEffect(() => {
    newOrderForPopupRef.current = newOrderForPopup;
  }, [newOrderForPopup]);

  // The popup must show the live row, not the snapshot taken when it
  // alerted: if the order moved on elsewhere, the popup closes instead
  // of offering actions (or an auto-reject) against a stale NEW.
  const liveNewOrderForPopup = newOrderForPopup
    ? orders.find((o) => o.id === newOrderForPopup.id) ?? newOrderForPopup
    : null;
  useEffect(() => {
    if (liveNewOrderForPopup && !isNewOrder(liveNewOrderForPopup.status)) {
      setNewOrderForPopup(null);
    }
  }, [liveNewOrderForPopup]);

  const [, setInteractionDone] = useState(false);
  const [isOtherModalShowing, setIsOtherModalShowing] = useState(false);
  const { products, updateProduct, loadProducts } = useProducts();

  const ordersRef = useRef(orders);
  const productsRef = useRef(products);
  // Per-order locks (a busy order never blocks another order's tap), and
  // the prev->next stock transitions already applied this session, keyed
  // per account so overlapping local/remote paths — and a later account
  // reusing the same order id — can never deduct or restore twice.
  const statusUpdateInFlightRef = useRef<Set<string>>(new Set());
  const appliedStockTransitionsRef = useRef<Set<string>>(new Set());
  useEffect(() => { ordersRef.current = orders; }, [orders]);
  useEffect(() => { productsRef.current = products; }, [products]);

  const activeScreenRef = useRef<Screen>(Screen.DASHBOARD);
  const isOtherModalShowingRef = useRef(false);
  useEffect(() => { activeScreenRef.current = activeScreen; }, [activeScreen]);
  useEffect(() => { isOtherModalShowingRef.current = isOtherModalShowing; }, [isOtherModalShowing]);

  // Guarded parse: a corrupt/legacy payload (non-array, non-string entries)
  // must boot to an empty set, not crash the shell on the first render.
  const seenOrderIds = useRef<Set<string>>(
    new Set(parseSeenOrderIds(localStorage.getItem('dukan-seen-order-ids')))
  );

  const [showOnboarding, setShowOnboarding] = useState(false);
  const [welcomeBackName, setWelcomeBackName] = useState<string | null>(null);
  const [showNotifPrompt, setShowNotifPrompt] = useState(false);
  const [focusedOrderId, setFocusedOrderId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // True while the WhatsApp gateway is rejecting this session with 401:
  // Settings must not claim "Synced" for a session the backend refuses.
  const [syncAuthError, setSyncAuthError] = useState(false);
  const syncAuthErrorToastShownRef = useRef(false);
  const handleSyncAuthErrorChange = useCallback((hasAuthError: boolean) => {
    setSyncAuthError(hasAuthError);
    if (hasAuthError) {
      if (!syncAuthErrorToastShownRef.current) {
        syncAuthErrorToastShownRef.current = true;
        setError('Session expired — sign in again to keep syncing.');
      }
    } else {
      syncAuthErrorToastShownRef.current = false;
    }
  }, []);
  const [showAuthModal, setShowAuthModal] = useState(false);
  const [settingsSubScreen, setSettingsSubScreen] = useState<string | null>(null);
  const [isWalkthroughActive, setIsWalkthroughActive] = useState(false);
  const [demoStep, setDemoStep] = useState<DemoOrderStep>('new_order');
  const walkthroughRef = useRef<WalkthroughTourHandle>(null);
  const walkthroughGateRef = useRef<'idle' | 'checking' | 'started'>('idle');

  const [emailConfirmParams, setEmailConfirmParams] = useState<ConfirmParams | null>(captureEmailConfirmParams);
  const [authUrlError] = useState<string | null>(() =>
    typeof window === 'undefined' ? null : getAuthUrlError()
  );
  useEffect(() => {
    const authError = getAuthUrlError();
    if (authError) setError(authError);
  }, []);

  const [showPrivacy, setShowPrivacy] = useState(false);
  const showPrivacyRef = useRef(showPrivacy);
  useEffect(() => { showPrivacyRef.current = showPrivacy; }, [showPrivacy]);

  useEffect(() => {
    return installMobileViewport(() => {
      if (showPrivacyRef.current) {
        setShowPrivacy(false);
        return true;
      }
      if (activeScreenRef.current !== Screen.DASHBOARD) {
        setActiveScreen(Screen.DASHBOARD);
        return true;
      }
      return false;
    });
  }, []);

  const [currentUser, setCurrentUser] = useState<User | null>(() => {
    try {
      const cached = localStorage.getItem('dukan-auth-user');
      return cached ? JSON.parse(cached) : null;
    } catch {
      return null;
    }
  });
  const currentUserRef = useRef<User | null>(currentUser);
  useEffect(() => { currentUserRef.current = currentUser; }, [currentUser]);

  const [tabs, setTabs] = useState<TabConfig[]>(() =>
    resolveTabsFromBusinessType(
      localStorage.getItem('dukan-store-category'),
      localStorage.getItem('dukan-business-intelligence-context'),
      t
    )
  );
  useEffect(() => {
    setTabs(
      resolveTabsFromBusinessType(
        localStorage.getItem('dukan-store-category'),
        localStorage.getItem('dukan-business-intelligence-context'),
        t
      )
    );
  }, [showOnboarding, t]);

  // The one place stock moves for an order transition. Local taps and
  // remote arrivals (poll/SSE/reconciliation via `useOrderSync`) all funnel
  // through here with their prev->next pair; `stockDeltaForTransition`
  // decides deduct/restore/nothing, and the applied-set makes the pair
  // run at most once per account even if several paths observe it.
  const applyStockDelta = useCallback(
    (items: OrderItem[], direction: 1 | -1) => {
      const perProduct = new Map<string, { product: Product; total: number }>();
      for (const item of Array.isArray(items) ? items : []) {
        const product = productsRef.current.find(
          (p) => p.id === item.productId || p.name.toLowerCase() === item.name.toLowerCase()
        );
        if (!product) continue;
        const quantity = normalizeQuantity(item.quantity);
        const existing = perProduct.get(product.id);
        if (existing) existing.total += quantity;
        else perProduct.set(product.id, { product, total: quantity });
      }
      for (const { product, total } of perProduct.values()) {
        // Re-read through the ref (kept in step below) so several
        // transitions in the same tick accumulate instead of overwriting
        // each other from one stale snapshot.
        const current = productsRef.current.find((p) => p.id === product.id) ?? product;
        const updated = { ...current, stock: current.stock + direction * total };
        productsRef.current = productsRef.current.map((p) => (p.id === updated.id ? updated : p));
        updateProduct(updated);
      }
    },
    [updateProduct]
  );

  const applyStockTransition = useCallback(
    (order: Order, prevStatus: string, nextStatus: string) => {
      const delta = stockDeltaForTransition(prevStatus, nextStatus, order.channel);
      if (delta === 0) return;
      const key = [
        currentUserRef.current?.id ?? 'guest',
        order.id,
        canonicalOrderStatus(prevStatus) ?? prevStatus,
        canonicalOrderStatus(nextStatus) ?? nextStatus,
      ].join('|');
      if (appliedStockTransitionsRef.current.has(key)) return;
      appliedStockTransitionsRef.current.add(key);
      applyStockDelta(order.items, delta);
    },
    [applyStockDelta]
  );

  useAuthLifecycle({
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
  });

  useOrderSync({
    currentUser,
    currentUserRef,
    ordersRef,
    seenOrderIds,
    activeScreenRef,
    isOtherModalShowingRef,
    setOrders,
    setNewOrderForPopup,
    onOrderStatusTransition: applyStockTransition,
    onSyncAuthErrorChange: handleSyncAuthErrorChange,
  });

  useEffect(() => {
    try {
      localStorage.setItem('dukaan-sales-data', JSON.stringify(orders));
      syncOrdersToCloud(orders);
    } catch (err) {
      console.error('Failed to save orders to localStorage', err);
      setError('Failed to save orders.');
    }
  }, [orders]);

  const newOrderCount = orders.filter((o) => isNewOrder(o.status)).length;
  const handleNavigation = useCallback((screen: Screen) => setActiveScreen(screen), []);
  const handleModalStateChange = useCallback((isOpen: boolean) => setIsOtherModalShowing(isOpen), []);
  // Imports prepend, deduped by id: re-importing a file (or an id collision)
  // can never double-count a sale or render duplicate keys.
  const handleAddOrders = useCallback(
    (newOrders: Order[]) => setOrders((prev) => prependOrdersUnique(prev, newOrders)),
    [],
  );

  /**
   * Await-then-mutate status transition.
   *
   * The backend/cloud transition completes *before* stock or local status
   * moves, so a failure leaves local state untouched (there is no optimistic
   * mutation to roll back) and surfaces through the toast. The lock is
   * per-order: a second tap on the same order tells the user it is busy,
   * while other orders stay responsive; a 10s abort bounds every backend
   * call so a hung request can never wedge the lock. Stock moves only via
   * `applyStockTransition(prev -> next)`, the same rule remote arrivals use.
   */
  const handleUpdateStatus = async (orderId: string, status: OrderStatus) => {
    if (statusUpdateInFlightRef.current.has(orderId)) {
      setError('This order is already being updated. Please wait a moment.');
      return;
    }
    const orderToUpdate = ordersRef.current.find((o) => o.id === orderId);
    if (!orderToUpdate) return;
    const prevStatus = String(orderToUpdate.status);
    if (prevStatus === status || isFinalOrderStatus(prevStatus)) return;
    // Accepting is only meaningful from NEW, and a reject (manual decline
    // or a modal's auto-reject timer) may only ever fire from NEW against
    // the *current* row — never against a stale snapshot.
    if (status === OrderStatus.PREPARING && !isNewOrder(prevStatus)) return;
    if (status === OrderStatus.REJECTED && !isNewOrder(prevStatus)) return;

    statusUpdateInFlightRef.current.add(orderId);
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 10_000);
    try {
      const isMcpOrder = isMcpOrderId(orderId);
      let saved = true;
      if (isMcpOrder) {
        saved = await updateOrderStatusInCloud(orderId, status, prevStatus, { signal: controller.signal });
      } else if (status === OrderStatus.PREPARING) {
        await whatsappService.acceptOrder(orderId, controller.signal);
      } else if (status === OrderStatus.READY_FOR_PICKUP) {
        await whatsappService.readyOrder(orderId, controller.signal);
      } else if (status === OrderStatus.COMPLETED) {
        await whatsappService.deliverOrder(orderId, controller.signal);
      } else if (status === OrderStatus.REJECTED) {
        await whatsappService.rejectOrder(orderId, undefined, controller.signal);
      } else if (status === OrderStatus.CANCELLED) {
        // The gateway exposes no cancel endpoint; the cloud row (written
        // by the orders persist effect when the order arrived) is the
        // backend of record for a POS-side cancellation.
        saved = await updateOrderStatusInCloud(orderId, status, prevStatus, { signal: controller.signal });
      }

      if (!saved) {
        setError('This order changed elsewhere. Refresh and try again.');
        return;
      }

      if (status === OrderStatus.PREPARING) void triggerHaptic('success');
      applyStockTransition(orderToUpdate, prevStatus, status);
      setOrders((prev) => prev.map((o) => (o.id === orderId ? { ...o, status } : o)));
      if (newOrderForPopupRef.current?.id === orderId) setNewOrderForPopup(null);
    } catch (err) {
      console.error('[Order] Status update failed:', err);
      setError(
        controller.signal.aborted
          ? 'Updating this order timed out. Please check its status and try again.'
          : 'Could not update this order. Please try again.'
      );
    } finally {
      window.clearTimeout(timeout);
      statusUpdateInFlightRef.current.delete(orderId);
    }
  };

  const handleDemoAdvance = useCallback(
    (next: DemoOrderStep) => {
      setDemoStep(next);
      if (!isWalkthroughActive) return;
      const stepIndex = tourStepForDemoState(next);
      if (stepIndex === null) return;
      if (next === 'completed') {
        window.setTimeout(() => walkthroughRef.current?.goToStep(stepIndex), 500);
      } else {
        walkthroughRef.current?.goToStep(stepIndex);
      }
    },
    [isWalkthroughActive]
  );

  const handleTourStepChange = useCallback((index: number) => {
    setDemoStep(demoStateForTourStep(index));
  }, []);

  const startWalkthrough = useCallback(() => {
    try { localStorage.removeItem(WALKTHROUGH_STORAGE_KEY); } catch {}
    setSettingsSubScreen(null);
    setDemoStep('new_order');
    setActiveScreen(Screen.DASHBOARD);
    window.setTimeout(() => setIsWalkthroughActive(true), 150);
  }, []);

  const maybeStartWalkthrough = useCallback(async () => {
    const done = (() => {
      try { return localStorage.getItem(WALKTHROUGH_STORAGE_KEY) === 'true'; } catch { return true; }
    })();
    if (isTauri() || done) return;
    if (!(await isNewSignupForWalkthrough())) return;
    walkthroughGateRef.current = 'started';
    setDemoStep('new_order');
    window.setTimeout(() => setIsWalkthroughActive(true), 500);
  }, []);

  useEffect(() => {
    if (!isTauri() || !currentUser || showOnboarding || showAuthModal || welcomeBackName || newOrderForPopup) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      const st = await getNativeNotificationStatus();
      if (cancelled || !st || !st.supported) return;
      if (st.granted && !st.channel_blocked) {
        if (currentUser.id) void syncPushTokenToCloud(currentUser.id);
        if (st.sound_enabled) return;
      }
      try {
        if (localStorage.getItem(NOTIF_PROMPT_DISMISSED_KEY) === 'true') return;
      } catch {
        return;
      }
      setShowNotifPrompt(true);
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [currentUser, showOnboarding, showAuthModal, welcomeBackName, newOrderForPopup]);

  useEffect(() => {
    const tourDone = (() => {
      try { return localStorage.getItem(WALKTHROUGH_STORAGE_KEY) === 'true'; } catch { return true; }
    })();
    if (isTauri() || !currentUser || localStorage.getItem('dukan-onboarding-complete') !== 'true') return;
    if (showOnboarding || isWalkthroughActive || tourDone || walkthroughGateRef.current !== 'idle') return;
    walkthroughGateRef.current = 'checking';
    void maybeStartWalkthrough();
  }, [currentUser, showOnboarding, isWalkthroughActive, maybeStartWalkthrough]);

  const handleOnboardingComplete = () => {
    setShowOnboarding(false);
    setWelcomeBackName(null);
    setInteractionDone(true);
    setTabs(
      resolveTabsFromBusinessType(
        localStorage.getItem('dukan-store-category'),
        localStorage.getItem('dukan-business-intelligence-context'),
        t
      )
    );
  };

  const handleLogout = useCallback(async () => {
    await deactivatePushTokenInCloud(currentUserRef.current?.id);
    await signOutUser();
    const installId = getInstallId();
    let language = 'en';
    try { language = localStorage.getItem(LANGUAGE_STORAGE_KEY) || 'en'; } catch {}
    clearLocalStore();
    localStorage.setItem('dukan-install-id', installId);
    try { localStorage.setItem(LANGUAGE_STORAGE_KEY, language); } catch {}
    seenOrderIds.current.clear();
    statusUpdateInFlightRef.current.clear();
    appliedStockTransitionsRef.current.clear();
    syncAuthErrorToastShownRef.current = false;
    setSyncAuthError(false);
    setOrders([]);
    loadProducts([]);
    setNewOrderForPopup(null);
    setWelcomeBackName(null);
    setShowOnboarding(false);
    setSettingsSubScreen(null);
    setActiveScreen(Screen.DASHBOARD);
    setCurrentUser(null);
    currentUserRef.current = null;
    setShowAuthModal(true);
  }, [loadProducts]);

  const renderScreen = () => {
    switch (activeScreen) {
      case Screen.SALES:
        return <SalesScreen orders={orders} />;
      case Screen.ORDERS:
        return (
          <OrdersScreen
            orders={orders}
            onUpdateStatus={handleUpdateStatus}
            onModalStateChange={handleModalStateChange}
            isWalkthroughActive={isWalkthroughActive}
            demoStep={demoStep}
            onDemoAdvance={handleDemoAdvance}
            focusedOrderId={focusedOrderId}
            onConsumeFocusedOrder={() => setFocusedOrderId(null)}
          />
        );
      case Screen.CATALOG:
        return <CatalogScreen onModalStateChange={handleModalStateChange} />;
      case Screen.SETTINGS:
        return (
          <SettingsScreen
            onModalStateChange={handleModalStateChange}
            onLogout={handleLogout}
            currentUser={currentUser}
            syncAuthError={syncAuthError}
            onOpenAuth={() => setShowAuthModal(true)}
            initialSubScreen={settingsSubScreen}
            onStartWalkthrough={startWalkthrough}
          />
        );
      default:
        return <DashboardScreen orders={orders} onModalStateChange={handleModalStateChange} onAddOrders={handleAddOrders} />;
    }
  };

  if (emailConfirmParams) {
    return (
      <Suspense fallback={<div className="min-h-[100dvh] bg-black" />}>
        <EmailConfirmScreen
          params={emailConfirmParams}
          authError={authUrlError}
          onContinue={() => {
            window.history.replaceState({}, document.title, window.location.origin + window.location.pathname);
            setEmailConfirmParams(null);
          }}
        />
      </Suspense>
    );
  }

  return (
    <div className="min-h-[100dvh] bg-black flex justify-center">
      <div className="w-full max-w-[460px] relative bg-black text-white shadow-[#ffffff1a] shadow-2xl flex flex-col min-h-[100dvh]">
        <main className="pb-[calc(4rem+env(safe-area-inset-bottom))] flex-1 overflow-y-auto hide-scrollbar">
          <Suspense fallback={null}>{renderScreen()}</Suspense>
        </main>
        <BottomNav activeScreen={activeScreen} onNavigate={handleNavigation} newOrderCount={newOrderCount} tabs={tabs} />
        {liveNewOrderForPopup && (
          <NewOrderModal
            isOpen={!!liveNewOrderForPopup}
            order={liveNewOrderForPopup}
            onUpdateStatus={handleUpdateStatus}
          />
        )}
        <Suspense fallback={null}>
          {showOnboarding && <OnboardingFlow onComplete={handleOnboardingComplete} />}
          {welcomeBackName && (
            <WelcomeBackModal name={welcomeBackName} onContinue={() => setWelcomeBackName(null)} />
          )}
          <NotificationPermissionModal
            isOpen={showNotifPrompt}
            onGranted={() => {
              setShowNotifPrompt(false);
              if (currentUser?.id) void syncPushTokenToCloud(currentUser.id);
            }}
            onDismiss={() => {
              setShowNotifPrompt(false);
              try { localStorage.setItem(NOTIF_PROMPT_DISMISSED_KEY, 'true'); } catch {}
            }}
          />
          {showAuthModal && (
            <AuthModal
              onSuccess={() => {
                setError(null);
                setShowAuthModal(false);
              }}
              onOpenPrivacy={() => setShowPrivacy(true)}
            />
          )}
          {showPrivacy && (
            <div className="fixed inset-0 z-[110] bg-black overflow-y-auto">
              <PrivacyPolicyScreen onBack={() => setShowPrivacy(false)} />
            </div>
          )}
          {error && <Toast message={error} onClose={() => setError(null)} />}
          {!isTauri() && (
            <WalkthroughTour
              ref={walkthroughRef}
              activeScreen={activeScreen}
              onNavigate={handleNavigation}
              isTourActive={isWalkthroughActive && !showOnboarding && !showAuthModal && !newOrderForPopup && !welcomeBackName}
              onTourEnd={() => {
                setIsWalkthroughActive(false);
                setSettingsSubScreen(null);
                setDemoStep('new_order');
              }}
              onStepChange={handleTourStepChange}
              onSetSettingsSubScreen={setSettingsSubScreen}
            />
          )}
        </Suspense>
      </div>
    </div>
  );
};

const App: React.FC = () => (
  <LanguageProvider>
    <ProductProvider>
      <AppContent />
    </ProductProvider>
  </LanguageProvider>
);

export default App;
