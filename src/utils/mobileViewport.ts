import { useEffect } from 'react';

const KEYBOARD_OPEN_THRESHOLD_PX = 100;

declare global {
  interface Window {
    __dukaanHandleBack?: () => boolean;
  }
}

/**
 * Tracks mobile soft-keyboard height via VisualViewport, hides fixed bottom nav
 * while typing, and smoothly centers focused inputs above the keyboard.
 */
export function installMobileViewport(onHardwareBackFallback?: () => boolean): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => {};
  }

  let baselineHeight = window.innerHeight;
  let lastWidth = window.innerWidth;
  let focusTimer: number | null = null;

  const updateKeyboardState = () => {
    const vv = window.visualViewport;
    if (Math.abs(window.innerWidth - lastWidth) > 20) {
      lastWidth = window.innerWidth;
      baselineHeight = window.innerHeight;
    } else if (window.innerHeight > baselineHeight) {
      baselineHeight = window.innerHeight;
    }

    const visibleHeight = vv ? vv.height + vv.offsetTop : window.innerHeight;
    const totalShrink = Math.max(0, Math.round(baselineHeight - visibleHeight));
    const isKeyboardOpen = totalShrink > KEYBOARD_OPEN_THRESHOLD_PX;

    // Single source of truth for bottom padding:
    // If Android IME inset padding or interactive-widget=resizes-content ALREADY
    // shrank `window.innerHeight`, `window.innerHeight - visibleHeight` is ~0, so
    // `--kb-height` stays 0px (no double offset). On platforms that do not shrink
    // the layout viewport (iOS WKWebView), `--kb-height` applies the difference once.
    const unresizedOverlap = vv
      ? Math.max(0, Math.round(window.innerHeight - visibleHeight))
      : 0;
    const kbHeight = unresizedOverlap > 40 ? unresizedOverlap : 0;

    document.documentElement.style.setProperty('--kb-height', `${kbHeight}px`);
    document.body.classList.toggle('keyboard-open', isKeyboardOpen);
  };

  const handleFocusIn = (e: FocusEvent) => {
    const el = e.target as HTMLElement | null;
    if (!el || !/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return;
    if ((el as HTMLInputElement).type === 'file') return;

    updateKeyboardState();
    if (focusTimer) window.clearTimeout(focusTimer);
    focusTimer = window.setTimeout(() => {
      updateKeyboardState();
      try {
        el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      } catch {
        el.scrollIntoView();
      }
    }, 180);
  };

  const handleFocusOut = () => {
    window.setTimeout(updateKeyboardState, 80);
  };

  window.__dukaanHandleBack = () => {
    const evt = new CustomEvent('dukaan-back', { cancelable: true });
    window.dispatchEvent(evt);
    if (evt.defaultPrevented) return true;
    return onHardwareBackFallback ? onHardwareBackFallback() : false;
  };

  updateKeyboardState();
  const vv = window.visualViewport;
  vv?.addEventListener('resize', updateKeyboardState);
  vv?.addEventListener('scroll', updateKeyboardState);
  window.addEventListener('resize', updateKeyboardState);
  document.addEventListener('focusin', handleFocusIn);
  document.addEventListener('focusout', handleFocusOut);

  return () => {
    if (focusTimer) window.clearTimeout(focusTimer);
    vv?.removeEventListener('resize', updateKeyboardState);
    vv?.removeEventListener('scroll', updateKeyboardState);
    window.removeEventListener('resize', updateKeyboardState);
    document.removeEventListener('focusin', handleFocusIn);
    document.removeEventListener('focusout', handleFocusOut);
    document.body.classList.remove('keyboard-open');
    document.documentElement.style.removeProperty('--kb-height');
    delete window.__dukaanHandleBack;
  };
}

/**
 * Registers an active modal or sub-screen with Android hardware Back press.
 */
export function useAndroidBackClose(isOpen: boolean, onClose: () => void): void {
  useEffect(() => {
    if (!isOpen) return;
    const onBack = (e: Event) => {
      if (e.defaultPrevented) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener('dukaan-back', onBack);
    return () => window.removeEventListener('dukaan-back', onBack);
  }, [isOpen, onClose]);
}
