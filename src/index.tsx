import React, { Suspense, lazy } from 'react';
import ReactDOM from 'react-dom/client';
import { getInstallId, instrumentRequestFailures } from './utils/telemetry.ts';
import './styles/tailwind.css';
import './styles/walkthrough.css';

const App = lazy(() => import('./App.tsx'));
const OAuthConsentScreen = lazy(() => import('./screens/OAuthConsentScreen.tsx'));
const ConnectScreen = lazy(() => import('./screens/ConnectScreen.tsx'));
const PrivacyScreen = lazy(() => import('./screens/public/PrivacyScreen.tsx'));
const TermsScreen = lazy(() => import('./screens/public/TermsScreen.tsx'));
const SupportScreen = lazy(() => import('./screens/public/SupportScreen.tsx'));

// Before React mounts: count failed requests for the session row, and make sure
// this device has an install id. Both are local-only — a guest's id is created
// but never sent anywhere.
instrumentRequestFailures();
getInstallId();

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error("Could not find root element to mount to");
}

// Check if a root has already been created for this element to avoid re-initialization.
// This is a common pattern to fix warnings in environments that might re-execute the script.
let root = (rootElement as any)._reactRootContainer;
if (!root) {
  root = ReactDOM.createRoot(rootElement);
  (rootElement as any)._reactRootContainer = root;
}

// Public pages mount outside the merchant app: they must render for a customer,
// a search crawler, and a reviewer who has never signed in.
const publicPath = window.location.pathname.replace(/\/+$/, '');
const publicPage =
  publicPath === '/oauth/consent' ? <OAuthConsentScreen />
    : publicPath === '/connect' ? <ConnectScreen />
      : publicPath === '/privacy' ? <PrivacyScreen />
        : publicPath === '/terms' ? <TermsScreen />
          : publicPath === '/support' ? <SupportScreen />
            : null;

root.render(
  <React.StrictMode>
    <Suspense fallback={<div className="min-h-[100dvh] bg-black" />}>
      {publicPage ?? <App />}
    </Suspense>
  </React.StrictMode>
);
