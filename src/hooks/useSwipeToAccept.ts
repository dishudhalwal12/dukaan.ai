import React, { useRef, useEffect, useCallback } from 'react';
import { triggerHaptic } from '../utils/nativeBridge.ts';

interface UseSwipeToAcceptOptions {
  enabled: boolean;
  resetKey: string | number | undefined;
  onAccept: () => void;
}

/**
 * Reusable horizontal swipe-to-accept controller for touch + mouse.
 * Handles touchcancel/touchend cleanup, safe touch coordinate reads,
 * haptic feedback, and resets handle transform when switching orders.
 */
export function useSwipeToAccept({ enabled, resetKey, onAccept }: UseSwipeToAcceptOptions) {
  const sliderRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<HTMLDivElement>(null);
  const isSwipingRef = useRef(false);
  const swipeStartXRef = useRef(0);
  const swipeDeltaRef = useRef(0);
  const onAcceptRef = useRef(onAccept);

  useEffect(() => {
    onAcceptRef.current = onAccept;
  }, [onAccept]);

  const resetVisuals = useCallback(() => {
    isSwipingRef.current = false;
    swipeDeltaRef.current = 0;
    if (handleRef.current) {
      handleRef.current.style.transition = 'none';
      handleRef.current.style.transform = 'translateX(0px)';
    }
    const label = sliderRef.current?.querySelector('p');
    if (label) {
      label.style.transition = 'none';
      label.style.opacity = '1';
    }
  }, []);

  useEffect(() => {
    resetVisuals();
  }, [resetKey, enabled, resetVisuals]);

  const getClientX = useCallback((e: MouseEvent | TouchEvent | React.MouseEvent | React.TouchEvent): number | null => {
    if ('touches' in e) {
      const point = e.touches[0] ?? e.changedTouches?.[0];
      return point ? point.clientX : null;
    }
    return e.clientX;
  }, []);

  const handleSwipeMove = useCallback((e: MouseEvent | TouchEvent) => {
    if (!isSwipingRef.current) return;
    if (e.cancelable) e.preventDefault();

    const currentX = getClientX(e);
    if (currentX === null) return;

    if (sliderRef.current && handleRef.current) {
      const sliderWidth = sliderRef.current.offsetWidth;
      const handleWidth = handleRef.current.offsetWidth;
      const maxSwipe = Math.max(1, sliderWidth - handleWidth);
      const delta = Math.max(0, Math.min(currentX - swipeStartXRef.current, maxSwipe));
      swipeDeltaRef.current = delta;
      handleRef.current.style.transform = `translateX(${delta}px)`;
      const textElement = sliderRef.current.querySelector('p');
      if (textElement) {
        const opacity = Math.max(0, 1 - delta / (sliderWidth * 0.6));
        textElement.style.opacity = `${opacity}`;
      }
    }
  }, [getClientX]);

  const onEndRef = useRef<() => void>(() => {});
  const onCancelRef = useRef<() => void>(() => {});

  const cleanupListeners = useCallback(() => {
    window.removeEventListener('mousemove', handleSwipeMove);
    window.removeEventListener('touchmove', handleSwipeMove);
    window.removeEventListener('mouseup', onEndRef.current);
    window.removeEventListener('touchend', onEndRef.current);
    window.removeEventListener('touchcancel', onCancelRef.current);
  }, [handleSwipeMove]);

  const finishSwipe = useCallback((cancelled: boolean) => {
    cleanupListeners();
    if (!isSwipingRef.current) return;
    isSwipingRef.current = false;

    if (sliderRef.current && handleRef.current) {
      const acceptanceThreshold = sliderRef.current.offsetWidth * 0.5;
      if (!cancelled && swipeDeltaRef.current > acceptanceThreshold) {
        const maxSwipe = Math.max(0, sliderRef.current.offsetWidth - handleRef.current.offsetWidth);
        handleRef.current.style.transition = 'transform 0.2s ease-out';
        handleRef.current.style.transform = `translateX(${maxSwipe}px)`;
        void triggerHaptic('success');
        window.setTimeout(() => {
          onAcceptRef.current();
        }, 200);
        return;
      }

      handleRef.current.style.transition = 'transform 0.3s cubic-bezier(0.25, 0.8, 0.25, 1)';
      handleRef.current.style.transform = 'translateX(0px)';
      const textElement = sliderRef.current.querySelector('p');
      if (textElement) {
        textElement.style.transition = 'opacity 0.3s cubic-bezier(0.25, 0.8, 0.25, 1)';
        textElement.style.opacity = '1';
      }
    }
  }, [cleanupListeners]);

  const handleSwipeEnd = useCallback(() => finishSwipe(false), [finishSwipe]);
  const handleSwipeCancel = useCallback(() => finishSwipe(true), [finishSwipe]);
  onEndRef.current = handleSwipeEnd;
  onCancelRef.current = handleSwipeCancel;

  const handleSwipeStart = useCallback((e: React.MouseEvent<HTMLDivElement> | React.TouchEvent<HTMLDivElement>) => {
    if (!enabled || isSwipingRef.current) return;
    const startX = getClientX(e);
    if (startX === null) return;

    if (handleRef.current) handleRef.current.style.transition = 'none';
    const textElement = sliderRef.current?.querySelector('p');
    if (textElement) textElement.style.transition = 'none';

    swipeStartXRef.current = startX;
    isSwipingRef.current = true;
    swipeDeltaRef.current = 0;
    void triggerHaptic('light');

    window.addEventListener('mousemove', handleSwipeMove);
    window.addEventListener('touchmove', handleSwipeMove, { passive: false });
    window.addEventListener('mouseup', handleSwipeEnd);
    window.addEventListener('touchend', handleSwipeEnd);
    window.addEventListener('touchcancel', handleSwipeCancel);
  }, [enabled, getClientX, handleSwipeMove, handleSwipeEnd, handleSwipeCancel]);

  useEffect(() => {
    return () => {
      cleanupListeners();
    };
  }, [cleanupListeners]);

  return {
    sliderRef,
    handleRef,
    handleSwipeStart,
  };
}
