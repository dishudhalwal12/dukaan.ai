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
import { isFinalOrderStatus, isNewOrder } from './utils/orderStatus.ts';
import { normalizeQuantity } from './utils/stock.ts';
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

  const [, setInteractionDone] = useState(false);
  const [isOtherModalShowing, setIsOtherModalShowing] = useState(false);
  const { products, updateProduct, loadProducts } = useProducts();

  const ordersRef = useRef(orders);
  const productsRef = useRef(products);
  const statusUpdateInFlightRef = useRef(false);
  useEffect(() => { ordersRef.current = orders; }, [orders]);
  useEffect(() => { productsRef.current = products; }, [products]);

  const activeScreenRef = useRef<Screen>(Screen.DASHBOARD);
  const isOtherModalShowingRef = useRef(false);
  useEffect(() => { activeScreenRef.current = activeScreen; }, [activeScreen]);
  useEffect(() => { isOtherModalShowingRef.current = isOtherModalShowing; }, [isOtherModalShowing]);

  const seenOrderIds = useRef<Set<string>>(
    new Set(JSON.parse(localStorage.getItem('dukan-seen-order-ids') ?? '[]') as string[])
  );

  const [showOnboarding, setShowOnboarding] = useState(false);
  const [welcomeBackName, setWelcomeBackName] = useState<string | null>(null);
  const [showNotifPrompt, setShowNotifPrompt] = useState(false);
  const [focusedOrderId, setFocusedOrderId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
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
  const handleAddOrders = useCallback((newOrders: Order[]) => setOrders((prev) => [...newOrders, ...prev]), []);

  const applyStockDelta = useCallback(
    (items: OrderItem[], direction: 1 | -1) => {
      const perProduct = new Map<string, { product: Product; total: number }>();
      for (const item of items) {
        const product = products.find(
          (p) => p.id === item.productId || p.name.toLowerCase() === item.name.toLowerCase()
        );
        if (!product) continue;
        const quantity = normalizeQuantity(item.quantity);
        const existing = perProduct.get(product.id);
        if (existing) existing.total += quantity;
        else perProduct.set(product.id, { product, total: quantity });
      }
      for (const { product, total } of perProduct.values()) {
        updateProduct({ ...product, stock: product.stock + direction * total });
      }
    },
    [products, updateProduct]
  );

  const handleUpdateStatus = async (orderId: string, status: OrderStatus) => {
    if (statusUpdateInFlightRef.current) return;
    statusUpdateInFlightRef.current = true;
    try {
      const orderToUpdate = orders.find((o) => o.id === orderId);
      if (orderToUpdate && isFinalOrderStatus(orderToUpdate.status)) return;

      const isMcpOrder = orderId.startsWith('MCP-');
      if (isMcpOrder && orderToUpdate && orderToUpdate.status !== status) {
        const saved = await updateOrderStatusInCloud(orderId, status, orderToUpdate.status);
        if (!saved) {
          setError('This order changed elsewhere. Refresh and try again.');
          return;
        }
      }

      if (orderToUpdate && isNewOrder(orderToUpdate.status) && status === OrderStatus.PREPARING) {
        void triggerHaptic('success');
        applyStockDelta(orderToUpdate.items, -1);
        if (!isMcpOrder) whatsappService.acceptOrder(orderId).catch((e) => console.error('[WhatsAppService] accept:', e));
      } else if (orderToUpdate && status === OrderStatus.READY_FOR_PICKUP && !isMcpOrder) {
        whatsappService.readyOrder(orderId).catch((e) => console.error('[WhatsAppService] ready:', e));
      } else if (orderToUpdate && status === OrderStatus.COMPLETED && !isMcpOrder) {
        whatsappService.deliverOrder(orderId).catch((e) => console.error('[WhatsAppService] deliver:', e));
      } else if (orderToUpdate && status === OrderStatus.REJECTED && !isMcpOrder) {
        whatsappService.rejectOrder(orderId).catch((e) => console.error('[WhatsAppService] reject:', e));
      } else if (orderToUpdate && status === OrderStatus.CANCELLED) {
        applyStockDelta(orderToUpdate.items, 1);
      }

      setOrders((prev) => prev.map((o) => (o.id === orderId ? { ...o, status } : o)));
      if (newOrderForPopup?.id === orderId) setNewOrderForPopup(null);
    } finally {
      statusUpdateInFlightRef.current = false;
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
        {newOrderForPopup && (
          <NewOrderModal
            isOpen={!!newOrderForPopup}
            order={newOrderForPopup}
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
