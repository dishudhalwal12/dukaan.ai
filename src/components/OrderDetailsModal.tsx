
import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Order, OrderStatus } from '../types.ts';
import { XIcon, WhatsAppIcon } from './Icons.tsx';
import { useLanguage } from '../contexts/LanguageContext.tsx';
import UpiQrCodeModal from './UpiQrCodeModal.tsx';
import { whatsappService } from '../services/whatsappService.ts';

interface OrderDetailsModalProps {
  isOpen: boolean;
  onClose: () => void;
  order: Order;
  onUpdateStatus: (orderId: string, status: OrderStatus) => void;
}

const OrderDetailsModal: React.FC<OrderDetailsModalProps> = ({ isOpen, onClose, order, onUpdateStatus }) => {
  const [timeLeft, setTimeLeft] = useState(600); 
  const [showQrModal, setShowQrModal] = useState(false);
  const [statusEvents, setStatusEvents] = useState<Array<Record<string, any>>>([]);
  const timerIntervalRef = useRef<number | null>(null);
  const { t } = useLanguage();

  // Swipe refs to avoid re-renders during swipe gesture
  const isSwipingRef = useRef(false);
  const swipeStartXRef = useRef(0);
  const swipeDeltaRef = useRef(0);
  const sliderRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<HTMLDivElement>(null);
  const onUpdateStatusRef = useRef(onUpdateStatus);
  useEffect(() => {
    onUpdateStatusRef.current = onUpdateStatus;
  }, [onUpdateStatus]);

  useEffect(() => {
    if (!isOpen || !order?.id) return;
    let cancelled = false;
    whatsappService.fetchOrderEvents(String(order.id)).then((result) => {
      if (!cancelled) setStatusEvents(result.events);
    });
    return () => {
      cancelled = true;
    };
  }, [isOpen, order?.id, order?.status]);

  useEffect(() => {
    const mainElement = document.querySelector('main');
    if (isOpen) {
      mainElement?.classList.add('overflow-hidden');
      document.body.style.overscrollBehavior = 'contain';
    } else {
      mainElement?.classList.remove('overflow-hidden');
      document.body.style.overscrollBehavior = 'auto';
    }
    return () => {
      mainElement?.classList.remove('overflow-hidden');
      document.body.style.overscrollBehavior = 'auto';
    };
  }, [isOpen]);

  useEffect(() => {
    if (isOpen && order.status === OrderStatus.NEW) {
      setTimeLeft(600); // Reset timer to 60 seconds

      if (timerIntervalRef.current) clearInterval(timerIntervalRef.current);

      timerIntervalRef.current = window.setInterval(() => {
        setTimeLeft(prev => {
          if (prev <= 1) {
            clearInterval(timerIntervalRef.current!);
            onUpdateStatusRef.current(order.id, OrderStatus.REJECTED);
            return 0;
          }
          return prev - 1;
        });
      }, 100);
    }

    return () => {
      if (timerIntervalRef.current) {
        clearInterval(timerIntervalRef.current);
      }
    };
  }, [isOpen, order.id, order.status]);

  const getClientX = useCallback((e: MouseEvent | TouchEvent | React.MouseEvent | React.TouchEvent): number =>
    'touches' in e ? e.touches[0].clientX : e.clientX, []);

  const handleSwipeMove = useCallback((e: MouseEvent | TouchEvent) => {
    if (!isSwipingRef.current) return;
    if (e.cancelable) e.preventDefault();

    const currentX = getClientX(e);
    let delta = currentX - swipeStartXRef.current;

    if (sliderRef.current && handleRef.current) {
        const sliderWidth = sliderRef.current.offsetWidth;
        const handleWidth = handleRef.current.offsetWidth;
        const maxSwipe = sliderWidth - handleWidth;
        delta = Math.max(0, Math.min(delta, maxSwipe));
        swipeDeltaRef.current = delta;
        handleRef.current.style.transform = `translateX(${delta}px)`;
        const textElement = sliderRef.current.querySelector('p');
        if (textElement) {
            const opacity = Math.max(0, 1 - (delta / (sliderWidth * 0.6)));
            textElement.style.opacity = `${opacity}`;
        }
    }
  }, [getClientX]);

  const handleSwipeEnd = useCallback(() => {
    window.removeEventListener('mousemove', handleSwipeMove);
    window.removeEventListener('touchmove', handleSwipeMove);
    window.removeEventListener('mouseup', handleSwipeEnd);
    window.removeEventListener('touchend', handleSwipeEnd);

    if (!isSwipingRef.current) return;
    isSwipingRef.current = false;

    if (sliderRef.current && handleRef.current) {
        const acceptanceThreshold = sliderRef.current.offsetWidth * 0.5;
        if (swipeDeltaRef.current > acceptanceThreshold) {
            // Animate success then update
            if (handleRef.current && sliderRef.current) {
                const maxSwipe = sliderRef.current.offsetWidth - handleRef.current.offsetWidth;
                handleRef.current.style.transition = 'transform 0.2s ease-out';
                handleRef.current.style.transform = `translateX(${maxSwipe}px)`;
            }
            setTimeout(() => {
                onUpdateStatusRef.current(order.id, OrderStatus.PREPARING);
            }, 200);
        } else {
            // Animate back to start
            if (handleRef.current) {
                handleRef.current.style.transition = 'transform 0.3s cubic-bezier(0.25, 0.8, 0.25, 1)';
                handleRef.current.style.transform = 'translateX(0px)';
            }
            const textElement = sliderRef.current.querySelector('p');
            if (textElement) {
                textElement.style.transition = 'opacity 0.3s cubic-bezier(0.25, 0.8, 0.25, 1)';
                textElement.style.opacity = '1';
            }
        }
    }
  }, [order.id, handleSwipeMove]);

  const handleSwipeStart = useCallback((e: React.MouseEvent<HTMLDivElement> | React.TouchEvent<HTMLDivElement>) => {
    if (order.status !== OrderStatus.NEW || isSwipingRef.current) return;
    
    if (handleRef.current) {
        handleRef.current.style.transition = 'none';
    }
    if (sliderRef.current) {
        const textElement = sliderRef.current.querySelector('p');
        if (textElement) {
            textElement.style.transition = 'none';
        }
    }

    swipeStartXRef.current = getClientX(e);
    isSwipingRef.current = true;
    swipeDeltaRef.current = 0;

    window.addEventListener('mousemove', handleSwipeMove);
    window.addEventListener('touchmove', handleSwipeMove, { passive: false });
    window.addEventListener('mouseup', handleSwipeEnd);
    window.addEventListener('touchend', handleSwipeEnd);
  }, [order.status, getClientX, handleSwipeMove, handleSwipeEnd]);

  useEffect(() => {
    return () => {
        if (isSwipingRef.current) {
            window.removeEventListener('mousemove', handleSwipeMove);
            window.removeEventListener('touchmove', handleSwipeMove);
            window.removeEventListener('mouseup', handleSwipeEnd);
            window.removeEventListener('touchend', handleSwipeEnd);
        }
    };
  }, [handleSwipeMove, handleSwipeEnd]);

  const handlePaymentDone = () => {
    setShowQrModal(false);
    onUpdateStatus(order.id, OrderStatus.COMPLETED);
  };

  if (!isOpen) return null;

  const getWhatsAppUrl = () => {
      const number = (order.customer?.whatsappNumber ?? '').replace(/[^0-9]/g, '');
      if (!number) return 'https://wa.me/'; // no number, link won't open
      return `https://wa.me/${number}`;
  };

  const getMapsUrl = () => {
    if (order.customer?.mapsUrl) return order.customer.mapsUrl;
    if (typeof order.customer?.latitude === 'number' && typeof order.customer?.longitude === 'number') {
      return `https://www.google.com/maps/search/?api=1&query=${order.customer.latitude},${order.customer.longitude}`;
    }
    const addr = order.customer?.address;
    if (!addr || addr === '—') return null;
    const urlInText = addr.match(/https?:\/\/[^\s)]+/);
    if (urlInText) return urlInText[0];
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(addr)}`;
  };

  const ActionButtons: React.FC = () => {
    switch (order.status) {
      case OrderStatus.NEW:
        return (
            <div 
              ref={sliderRef} 
              className="relative w-full bg-[#2D2D2D] rounded-full h-14 flex items-center justify-center overflow-hidden select-none"
            >
              <p className={`text-neutral-300 font-semibold z-10 transition-opacity duration-200 pointer-events-none`}>
                Swipe to Accept
              </p>
              <div
                ref={handleRef}
                className={`absolute top-0 left-0 h-full w-14 bg-[#E6E6FA] rounded-full flex items-center justify-center z-20 cursor-grab active:cursor-grabbing`}
                onMouseDown={handleSwipeStart}
                onTouchStart={handleSwipeStart}
              >
                <span className="material-symbols-outlined text-black font-bold">chevron_right</span>
              </div>
            </div>
        );
      case OrderStatus.PREPARING:
        return (
          <button 
            onClick={() => {
              onUpdateStatus(order.id, OrderStatus.READY_FOR_PICKUP);
              setShowQrModal(true);
            }}
            className="w-full bg-[#E6E6FA] text-black font-bold py-3 rounded-lg hover:opacity-90 transition-opacity flex items-center justify-center gap-2">
            <span className="material-symbols-outlined text-xl">qr_code_scanner</span>
            At pickup
          </button>
        );
      case OrderStatus.READY_FOR_PICKUP:
        return (
          <div className="space-y-2">
            <button 
              onClick={() => setShowQrModal(true)}
              className="w-full bg-[#E6E6FA] text-black font-bold py-3 rounded-lg hover:opacity-90 transition-opacity flex items-center justify-center gap-2">
              <span className="material-symbols-outlined text-xl">qr_code_scanner</span>
              Show Payment QR
            </button>
            <div className="text-center p-2 bg-[#2D2D2D] rounded-lg">
              <p className="text-xs font-semibold text-purple-300">Customer notified: Delivery partner at doorstep</p>
            </div>
          </div>
        );
      default:
        return null;
    }
  };

  const mapsUrl = getMapsUrl();

  return (
    <>
      <div
        className={`fixed inset-0 bg-black bg-opacity-70 z-30 transition-opacity duration-300 ${isOpen ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        className={`fixed bottom-0 left-0 right-0 max-w-sm mx-auto bg-[#1A1A1A] text-white rounded-t-2xl z-40 transform transition-transform duration-300 ease-in-out ${isOpen ? 'translate-y-0' : 'translate-y-full'}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="order-details-title"
      >
        {/* Timer Bar */}
        {order.status === OrderStatus.NEW && (
            <div className="absolute top-0 left-0 w-full h-1 bg-[#2D2D2D] rounded-t-2xl overflow-hidden">
                <div 
                    className="h-full bg-white transition-all duration-100 ease-linear"
                    style={{ width: `${(timeLeft / 600) * 100}%` }}
                />
            </div>
        )}
        
        <div className="p-6 pt-5">
            <div className="flex justify-between items-center mb-4">
              <h3 id="order-details-title" className="text-lg font-bold text-white">
                Order {order.id}
              </h3>
              <button onClick={onClose} className="text-neutral-400 hover:text-white" aria-label="Close">
                <XIcon className="w-6 h-6" />
              </button>
            </div>

            <div className="max-h-[70vh] overflow-y-auto hide-scrollbar pb-24">
                <div className="space-y-4">
                    {/* Customer Details */}
                    <div className="bg-[#2D2D2D] p-3 rounded-lg">
                        <p className="text-sm text-neutral-400">Customer</p>
                        <p className="font-bold text-white mt-1">{order.customer?.name ?? 'Walk-in Customer'}</p>
                        
                        {mapsUrl ? (
                          <a 
                            href={mapsUrl} 
                            target="_blank" 
                            rel="noopener noreferrer" 
                            className="mt-2 flex items-center justify-between p-2 rounded-lg bg-[#202020] border border-neutral-700 hover:border-neutral-500 transition-colors group"
                            title="Click to navigate on Google Maps"
                          >
                            <div className="flex items-start gap-2 flex-1 pr-2">
                              <span className="material-symbols-outlined text-red-400 text-lg mt-0.5 group-hover:scale-110 transition-transform">pin_drop</span>
                              <span className="text-xs text-neutral-200 line-clamp-2 leading-relaxed">{order.customer?.address ?? '—'}</span>
                            </div>
                            <span className="text-[11px] font-bold bg-blue-500/20 text-blue-300 px-2 py-1 rounded-full whitespace-nowrap flex items-center gap-1">
                              Maps <span className="material-symbols-outlined text-[13px]">open_in_new</span>
                            </span>
                          </a>
                        ) : (
                          <p className="text-sm text-neutral-300 mt-1">{order.customer?.address ?? '—'}</p>
                        )}

                        <div className="mt-3">
                          <a href={getWhatsAppUrl()} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-2 bg-[#25D366] text-white text-sm font-bold py-1.5 px-3 rounded-full hover:bg-opacity-90">
                              <WhatsAppIcon className="w-4 h-4" />
                              Chat on WhatsApp
                          </a>
                        </div>
                    </div>

                    {/* Items List */}
                    <div>
                        <p className="text-sm font-medium text-neutral-400 px-1 mb-2">Items</p>
                        <div className="space-y-2">
                            {order.items.map((item, index) => (
                                <div key={index} className="flex justify-between items-center bg-[#2D2D2D] p-2.5 rounded-lg">
                                    <div>
                                        <p className="font-semibold text-white">{item.name}</p>
                                        <p className="text-sm text-neutral-400">{item.quantity} x {item.price}</p>
                                    </div>
                                    <p className="font-semibold text-neutral-200">₹{(item.quantity * parseFloat(String(item.price ?? '0').replace('₹', '') || '0')).toFixed(2)}</p>
                                </div>
                            ))}
                        </div>
                    </div>

                    {/* Status history: who changed this order and when */}
                    {statusEvents.length > 0 && (
                        <div className="bg-[#2D2D2D] p-3 rounded-lg">
                            <p className="text-sm font-medium text-neutral-400 mb-2">Status history</p>
                            <ul className="space-y-1.5">
                                {statusEvents.map((event) => (
                                    <li key={event.id || `${event.timestamp}-${event.newStatus}`} className="flex items-start justify-between gap-2 text-xs">
                                        <span className="text-neutral-300">
                                            {event.previousStatus ? `${event.previousStatus} → ` : ''}{event.newStatus}
                                        </span>
                                        <span className="text-neutral-500 text-right">
                                            {event.actorId ? String(event.actorId).slice(0, 8) : 'system'}
                                            {event.timestamp ? ` · ${new Date(event.timestamp).toLocaleString()}` : ''}
                                        </span>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    )}

                    {/* Order Total */}
                    <div className="flex justify-between items-center bg-[#2D2D2D] p-3 rounded-lg">
                        <div>
                            <p className="font-bold text-white text-lg">Total Bill</p>
                            <p className="text-sm text-neutral-400 font-semibold">Payment: {order.paymentMethod}</p>
                        </div>
                        <p className="font-bold text-2xl text-[#E6E6FA]">₹{Number(order.total ?? 0).toFixed(2)}</p>
                    </div>
                </div>
            </div>
        </div>
        
        <div className="absolute bottom-0 left-0 right-0 p-4 bg-gradient-to-t from-[#1A1A1A] via-[#1A1A1A] to-transparent">
             <ActionButtons />
        </div>

      </div>
      <UpiQrCodeModal
        isOpen={showQrModal}
        onClose={() => setShowQrModal(false)}
        onDone={handlePaymentDone}
        order={order}
      />
    </>
  );
};

export default OrderDetailsModal;
