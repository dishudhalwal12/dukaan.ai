import React, { useCallback, useEffect, useRef, useState } from 'react';
import UseAnimations from 'react-useanimations';
import checkCircle from 'react-useanimations/lib/checkCircle';
import refresh from 'react-useanimations/lib/refresh';
import { playOrderChime } from '../../utils/audioAlert.ts';
import { notifyNewOrder } from '../../utils/nativeBridge.ts';
import { useLanguage } from '../../contexts/LanguageContext.tsx';
import { WhatsAppIcon } from '../Icons.tsx';
import { buildUpiQrUrl, DEMO_UPI_ID, DEMO_UPI_NAME } from '../../utils/upi.ts';

// Walkthrough only: the demo QR pays the clearly-demo account above, never a
// real shop's UPI ID (live orders build their QR from the shop's own details).
const DEMO_QR_URL = buildUpiQrUrl(
  { id: 'DKN-DEMO-0001', total: 580 },
  { upiId: DEMO_UPI_ID, upiPayeeName: DEMO_UPI_NAME },
);

export type DemoOrderStep = 'new_order' | 'order_details' | 'scan_to_pay' | 'completed';

interface VirtualDemoOrderCardProps {
  step: DemoOrderStep;
  onAdvance: (next: DemoOrderStep) => void;
  /** Only set for the manual replay: during the tour the close control is hidden. */
  onClose?: () => void;
}

export const VirtualDemoOrderCard: React.FC<VirtualDemoOrderCardProps> = ({
  step,
  onAdvance,
  onClose,
}) => {
  const { t } = useLanguage();
  const [isSwiping, setIsSwiping] = useState(false);
  const [swipeOffset, setSwipeOffset] = useState(0);

  const sliderRef = useRef<HTMLDivElement>(null);
  const startXRef = useRef(0);

  // A step coming from the tour resets any half-finished drag.
  useEffect(() => {
    setSwipeOffset(0);
    setIsSwiping(false);
  }, [step]);

  const demoNotifiedRef = useRef(false);
  useEffect(() => {
    if (step === 'new_order' && !demoNotifiedRef.current) {
      demoNotifiedRef.current = true;
      void notifyNewOrder({
        id: 'DKN-DEMO-0001',
        customerName: 'Pulkit Khowal',
        items: [{ name: 'Tata Tea Premium (500g)', quantity: 2 }],
        total: 580,
      });
    } else if (step === 'completed') {
      demoNotifiedRef.current = false;
    }
  }, [step]);

  const handleAcceptSwipe = useCallback(() => {
    if (step !== 'new_order') return;
    playOrderChime();
    setSwipeOffset(0);
    setIsSwiping(false);
    onAdvance('order_details');
  }, [onAdvance, step]);

  const handleAtPickup = useCallback(() => {
    if (step !== 'order_details') return;
    playOrderChime();
    onAdvance('scan_to_pay');
  }, [onAdvance, step]);

  const handlePaymentDone = useCallback(() => {
    if (step !== 'scan_to_pay') return;
    playOrderChime();
    onAdvance('completed');
  }, [onAdvance, step]);

  const getClientX = (e: React.TouchEvent | React.MouseEvent): number | null => {
    if ('touches' in e) {
      const point = e.touches[0] ?? e.changedTouches?.[0];
      return point ? point.clientX : null;
    }
    return e.clientX;
  };

  const handleTouchStart = (e: React.TouchEvent | React.MouseEvent) => {
    if (step !== 'new_order') return;
    const x = getClientX(e);
    if (x === null) return;
    setIsSwiping(true);
    startXRef.current = x;
  };

  const handleTouchMove = (e: React.TouchEvent | React.MouseEvent) => {
    if (!isSwiping || !sliderRef.current) return;
    const clientX = getClientX(e);
    if (clientX === null) return;
    const maxSwipe = Math.max(1, sliderRef.current.offsetWidth - 56);
    const delta = Math.max(0, Math.min(clientX - startXRef.current, maxSwipe));
    setSwipeOffset(delta);

    if (delta >= maxSwipe * 0.7) {
      handleAcceptSwipe();
    }
  };

  const handleTouchEnd = () => {
    if (!isSwiping) return;
    setIsSwiping(false);
    if (sliderRef.current && swipeOffset >= (sliderRef.current.offsetWidth - 56) * 0.7) {
      handleAcceptSwipe();
    } else {
      setSwipeOffset(0);
    }
  };

  const handleTouchCancel = () => {
    setIsSwiping(false);
    setSwipeOffset(0);
  };

  return (
    <div className="relative">
      {onClose && (
        <button
          type="button"
          onClick={onClose}
          aria-label={t('tour_demo_close')}
          className="absolute right-3 top-4 z-30 p-1 text-neutral-400 hover:text-white transition-colors"
        >
          <span className="material-symbols-outlined text-xl">close</span>
        </button>
      )}

      {step === 'new_order' && (
        <div className="bg-[#1A1A1A] text-white rounded-2xl p-5 pt-6 border border-neutral-800 relative overflow-hidden">
          <div className="absolute top-0 left-0 right-0 h-1 bg-[#2D2D2D]">
            <div className="h-full bg-[#E6E6FA] w-4/5 animate-pulse" />
          </div>

          <div className="mb-4 pr-8">
            <h3 className="text-lg font-bold text-white tracking-tight">
              {t('tour_demo_new_title')}
            </h3>
            <p className="text-sm font-normal text-neutral-400 truncate mt-0.5">
              {t('tour_demo_address')}
            </p>
          </div>

          <div className="space-y-3">
            <div>
              <p className="text-sm font-medium text-neutral-400 px-1 mb-2">{t('items')}</p>
              <div className="bg-[#2D2D2D] p-3.5 rounded-xl flex justify-between items-center">
                <div>
                  <p className="font-bold text-white text-sm">Tata Tea Premium (500g)</p>
                  <p className="text-xs text-neutral-400 mt-0.5">2 x ₹290</p>
                </div>
                <p className="font-bold text-white text-base">₹580.00</p>
              </div>
            </div>

            <div className="flex justify-between items-center bg-[#2D2D2D] p-3.5 rounded-xl">
              <div>
                <p className="font-bold text-white text-base">{t('total_bill')}</p>
                <p className="text-xs text-neutral-400 font-semibold mt-0.5">{t('tour_demo_cod')}</p>
              </div>
              <p className="font-bold text-xl text-white">₹580.00</p>
            </div>

            <div className="pt-2 space-y-2.5">
              <div
                ref={sliderRef}
                className="relative w-full bg-[#2D2D2D] rounded-full h-14 flex items-center justify-center overflow-hidden select-none touch-none"
                onMouseMove={handleTouchMove}
                onMouseUp={handleTouchEnd}
                onTouchMove={handleTouchMove}
                onTouchEnd={handleTouchEnd}
                onTouchCancel={handleTouchCancel}
              >
                <p
                  className="text-neutral-300 font-semibold z-10 pointer-events-none transition-opacity duration-200"
                  style={{ opacity: Math.max(0.1, 1 - swipeOffset / 100) }}
                >
                  {t('tour_demo_swipe')}
                </p>

                {swipeOffset === 0 && (
                  <div className="absolute right-6 top-1/2 -translate-y-1/2 pointer-events-none flex items-center gap-1 opacity-70 animate-pulse">
                    <span className="material-symbols-outlined text-lg text-neutral-400">arrow_forward</span>
                  </div>
                )}

                <div
                  onMouseDown={handleTouchStart}
                  onTouchStart={handleTouchStart}
                  style={{ transform: `translateX(${swipeOffset}px)` }}
                  className="absolute top-0 left-0 h-full w-14 bg-[#E6E6FA] rounded-full flex items-center justify-center z-20 cursor-grab active:cursor-grabbing shadow-[0_0_16px_rgba(230,230,250,0.3)] transition-transform duration-75"
                >
                  <span className="material-symbols-outlined text-black font-bold">chevron_right</span>
                </div>
              </div>

              <div className="flex items-center justify-between px-1">
                <button
                  type="button"
                  onClick={handleAcceptSwipe}
                  className="text-xs text-[#E6E6FA] hover:text-white font-semibold underline underline-offset-2"
                >
                  {t('tour_demo_tap')}
                </button>
                <button
                  type="button"
                  onClick={handleAcceptSwipe}
                  className="text-xs text-neutral-500 hover:text-neutral-400"
                >
                  {t('tour_demo_decline')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {step === 'order_details' && (
        <div className="bg-[#1A1A1A] text-white rounded-2xl p-5 border border-neutral-800 animate-fadeIn">
          <div className="mb-4 pr-8">
            <h3 className="text-lg font-bold text-white tracking-tight">
              {t('tour_demo_order_title', { id: 'DKN-1023' })}
            </h3>
          </div>

          <div className="space-y-4">
            <div className="bg-[#2D2D2D] p-3.5 rounded-xl">
              <p className="text-xs text-neutral-400 font-medium">{t('tour_demo_customer')}</p>
              <p className="font-bold text-white text-base mt-0.5">Pulkit Khowal</p>

              <div className="mt-2.5 flex items-center justify-between p-2.5 rounded-lg bg-[#202020] border border-neutral-700">
                <div className="flex items-start gap-2 flex-1 pr-2">
                  <span className="material-symbols-outlined text-red-400 text-lg mt-0.5">pin_drop</span>
                  <span className="text-xs text-neutral-200 line-clamp-2 leading-relaxed">
                    {t('tour_demo_address_full')}
                  </span>
                </div>
                <span className="text-[11px] font-bold bg-blue-500/20 text-blue-300 px-2 py-1 rounded-full whitespace-nowrap flex items-center gap-1 shrink-0">
                  {t('tour_demo_maps')} <span className="material-symbols-outlined text-[13px]">open_in_new</span>
                </span>
              </div>

              <div className="mt-3">
                <span className="inline-flex items-center gap-2 bg-[#25D366] text-white text-xs font-bold py-1.5 px-3 rounded-full">
                  <WhatsAppIcon className="w-4 h-4" />
                  {t('tour_demo_chat')}
                </span>
              </div>
            </div>

            <div>
              <p className="text-sm font-medium text-neutral-400 px-1 mb-2">{t('items')}</p>
              <div className="bg-[#2D2D2D] p-3.5 rounded-xl flex justify-between items-center">
                <div>
                  <p className="font-bold text-white text-sm">Tata Tea Premium (500g)</p>
                  <p className="text-xs text-neutral-400 mt-0.5">2 x ₹290</p>
                </div>
                <p className="font-bold text-white text-base">₹580.00</p>
              </div>
            </div>

            <div className="flex justify-between items-center bg-[#2D2D2D] p-3.5 rounded-xl">
              <div>
                <p className="font-bold text-white text-base">{t('total_bill')}</p>
                <p className="text-xs text-neutral-400 font-semibold mt-0.5">{t('tour_demo_cod')}</p>
              </div>
              <p className="font-bold text-xl text-white">₹580.00</p>
            </div>

            <button
              type="button"
              onClick={handleAtPickup}
              className="w-full bg-[#E6E6FA] text-black font-bold py-3.5 rounded-xl hover:opacity-90 active:scale-[0.98] transition-all flex items-center justify-center gap-2 shadow-[0_0_15px_rgba(230,230,250,0.3)]"
            >
              <span className="material-symbols-outlined text-xl">qr_code_scanner</span>
              {t('tour_demo_pickup')}
            </button>
          </div>
        </div>
      )}

      {step === 'scan_to_pay' && (
        <div className="bg-[#1A1A1A] text-white rounded-2xl p-6 border border-neutral-800 animate-scaleUp">
          <div className="mb-5 pr-8">
            <h3 className="text-lg font-bold text-white tracking-tight">{t('tour_demo_scan')}</h3>
          </div>

          <div className="flex flex-col items-center space-y-4">
            <div className="bg-white p-4 rounded-2xl shadow-inner w-56 h-56 flex flex-col items-center justify-center">
              <img src={DEMO_QR_URL} alt="UPI QR Code" className="w-full h-full object-contain" />
            </div>

            <div className="text-center space-y-1">
              <p className="text-sm font-normal text-neutral-400">{t('tour_demo_amount')}</p>
              <p className="text-3xl font-extrabold text-white tracking-tight">₹580.00</p>
              <p className="text-xs font-mono text-neutral-400">{t('tour_demo_upi')}: {DEMO_UPI_ID}</p>
            </div>

            <button
              type="button"
              onClick={handlePaymentDone}
              className="w-full bg-[#E6E6FA] text-black font-bold py-3.5 rounded-xl hover:opacity-90 active:scale-[0.98] transition-all shadow-[0_0_15px_rgba(230,230,250,0.3)]"
            >
              {t('tour_demo_done')}
            </button>
          </div>
        </div>
      )}

      {step === 'completed' && (
        <div className="bg-[#1A1A1A] text-white rounded-2xl p-6 border border-neutral-800 text-center space-y-3 animate-scaleUp">
          <div className="w-12 h-12 rounded-full bg-emerald-500/15 flex items-center justify-center mx-auto">
            <UseAnimations
              animation={checkCircle}
              interaction="loop"
              size={32}
              strokeColor="#4ADE80"
            />
          </div>
          <h4 className="font-bold text-base text-white">{t('tour_demo_delivered')}</h4>
          <p className="text-xs text-neutral-400 leading-relaxed">{t('tour_demo_delivered_body')}</p>
          <div className="flex items-center justify-center gap-3 pt-2">
            <button
              type="button"
              onClick={() => onAdvance('new_order')}
              className="text-xs font-semibold text-neutral-400 hover:text-white underline underline-offset-2 flex items-center gap-1.5"
            >
              <UseAnimations
                animation={refresh}
                interaction="loop"
                size={14}
                strokeColor="#9CA3AF"
              />
              {t('tour_demo_replay')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

export default VirtualDemoOrderCard;
