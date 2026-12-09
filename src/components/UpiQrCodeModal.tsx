import React, { useMemo, useState } from 'react';
import { Order } from '../types.ts';
import { XIcon } from './Icons.tsx';
import CelebrationEffect from './CelebrationEffect.tsx';
import {
  buildUpiQrUrl,
  getStoredShopUpiDetails,
  normalizeUpiId,
  normalizeUpiPayeeName,
} from '../utils/upi.ts';
import { useAndroidBackClose } from '../utils/mobileViewport.ts';
import { useLanguage } from '../contexts/LanguageContext.tsx';

interface UpiQrCodeModalProps {
  isOpen: boolean;
  onClose: () => void;
  onDone: () => void;
  order: Order | null;
  /** The shop's own UPI ID. Falls back to the device-stored value when not passed. */
  shopUpiId?: string | null;
  /** The shop's UPI payee name. Falls back to the stored value, then the store name. */
  shopUpiPayeeName?: string | null;
}

const UpiQrCodeModal: React.FC<UpiQrCodeModalProps> = ({
  isOpen,
  onClose,
  onDone,
  order,
  shopUpiId,
  shopUpiPayeeName,
}) => {
  const [isCelebrating, setIsCelebrating] = useState(false);
  const { t } = useLanguage();
  useAndroidBackClose(isOpen && !isCelebrating, onClose);

  // Paid to THIS shop: an explicit prop wins, then the value saved on this
  // device (Settings → Manage Store, restored from the cloud profile on
  // sign-in). No UPI ID anywhere means no QR — never a default payee.
  const { resolvedUpiId, qrCodeUrl } = useMemo(() => {
    const storedUpi = getStoredShopUpiDetails();
    const upiId = normalizeUpiId(shopUpiId) || storedUpi.upiId;
    let payeeName = normalizeUpiPayeeName(shopUpiPayeeName) || storedUpi.upiPayeeName;
    if (!payeeName) {
      try {
        payeeName = normalizeUpiPayeeName(localStorage.getItem('dukan-store-name'));
      } catch {
        payeeName = '';
      }
    }
    return {
      resolvedUpiId: upiId,
      qrCodeUrl: buildUpiQrUrl(order, { upiId, upiPayeeName: payeeName }),
    };
  }, [isOpen, order, shopUpiId, shopUpiPayeeName]);

  const handleDoneClick = () => {
    setIsCelebrating(true);
    setTimeout(() => {
      onDone();
      // Reset state for the next time the modal opens
      setIsCelebrating(false);
    }, 2500); // Wait for the confetti animation to play
  };

  if (!isOpen || !order) return null;

  return (
    <>
      <div
        className={`fixed inset-0 bg-black bg-opacity-80 z-40 transition-opacity duration-300 ${isOpen ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        className={`fixed bottom-0 left-0 right-0 max-w-sm mx-auto bg-[#1A1A1A] text-white rounded-t-2xl p-6 z-50 transform transition-transform duration-300 ease-in-out max-h-[calc(100dvh-env(safe-area-inset-top)-var(--kb-height,0px)-12px)] overflow-y-auto overscroll-contain pb-[calc(1.25rem+env(safe-area-inset-bottom))] ${isOpen ? 'translate-y-0' : 'translate-y-full'}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="qr-modal-title"
      >
        {isCelebrating && <CelebrationEffect />}
        <div className="flex justify-between items-center mb-4">
          <h3 id="qr-modal-title" className="text-lg font-bold text-white">
            {isCelebrating ? "Payment Successful!" : qrCodeUrl ? "Scan to Pay" : t('upi_qr_missing_title')}
          </h3>
          <button onClick={onClose} className="min-w-[44px] min-h-[44px] -mr-2 flex items-center justify-center text-neutral-400 hover:text-white" aria-label="Close" disabled={isCelebrating}>
            <XIcon className="w-6 h-6" />
          </button>
        </div>

        <div className="flex flex-col items-center justify-center space-y-4">
            {qrCodeUrl ? (
                <div className="p-4 bg-white rounded-lg">
                    <img src={qrCodeUrl} alt="UPI QR Code" width="200" height="200" />
                </div>
            ) : (
                <div className="w-[200px] min-h-[200px] flex flex-col items-center justify-center gap-2 bg-[#2D2D2D] border border-dashed border-neutral-600 rounded-lg text-center p-4">
                    <span className="material-symbols-outlined text-4xl text-neutral-400">payments</span>
                    <p className="text-sm text-neutral-300 leading-relaxed">{t('upi_qr_missing_body')}</p>
                </div>
            )}

            <div className="text-center">
                <p className="text-sm text-neutral-400">Amount to be paid</p>
                <p className="text-3xl font-bold text-[#E6E6FA] tracking-tight">₹{Number(order.total ?? 0).toFixed(2)}</p>
                {resolvedUpiId && (
                    <p className="text-xs text-neutral-500 mt-1">{t('label_shop_upi_id')}: {resolvedUpiId}</p>
                )}
            </div>
        </div>

        <div className="pt-6">
            <button
              onClick={handleDoneClick}
              disabled={isCelebrating}
              className="w-full bg-[#E6E6FA] text-black font-bold py-3 rounded-lg hover:opacity-90 transition-opacity active:scale-95 transform disabled:opacity-50 disabled:cursor-wait"
            >
              {isCelebrating ? "Completing..." : "Done"}
            </button>
        </div>
      </div>
    </>
  );
};

export default UpiQrCodeModal;