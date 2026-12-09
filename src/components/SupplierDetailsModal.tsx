import React, { useState, useEffect } from 'react';
import { XIcon } from './Icons.tsx';
import { saveBusinessProfileToCloud, saveSupplierToCloud } from '../services/cloudSync.ts';
import { useAndroidBackClose } from '../utils/mobileViewport.ts';
import { isPlausibleWhatsAppNumber, toWhatsAppDigits } from '../utils/phone.ts';

interface SupplierDetailsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSave: () => void;
}

const SupplierDetailsModal: React.FC<SupplierDetailsModalProps> = ({ isOpen, onClose, onSave }) => {
  const [name, setName] = useState('');
  const [whatsapp, setWhatsapp] = useState('');
  const [error, setError] = useState('');
  useAndroidBackClose(isOpen, onClose);

  useEffect(() => {
    // Reset form when opening
    if (isOpen) {
      setName(localStorage.getItem('dukan-supplier-name') || '');
      setWhatsapp(localStorage.getItem('dukan-supplier-whatsapp-display') || '');
      setError('');
    }
  }, [isOpen]);

  const handleSave = () => {
    if (!name.trim()) {
      setError('Supplier name is required.');
      return;
    }
    // One normalization everywhere: a bare 10-digit Indian number gains its
    // 91, +91/spaces/a trunk 0 are cleaned — no country code needs typing.
    const whatsappDigits = toWhatsAppDigits(whatsapp);
    if (!isPlausibleWhatsAppNumber(whatsappDigits)) {
      setError('Please enter a valid WhatsApp number (a 10-digit mobile works).');
      return;
    }
    
    setError('');
    localStorage.setItem('dukan-supplier-name', name);
    localStorage.setItem('dukan-supplier-whatsapp', whatsappDigits);
    localStorage.setItem('dukan-supplier-whatsapp-display', whatsapp);

    const storeName = localStorage.getItem('dukan-store-name');
    if (storeName) {
      const readJson = (key: string) => {
        try { return JSON.parse(localStorage.getItem(key) || '{}'); } catch { return {}; }
      };
      void saveBusinessProfileToCloud(storeName, {
        storeDetails: {
          storeName,
          category: localStorage.getItem('dukan-store-category') || undefined,
          storeAddress: localStorage.getItem('dukan-store-address') || undefined,
          supplierName: name,
          supplierWhatsapp: whatsappDigits,
        },
        answers: readJson('dukan-store-context'),
        ownerName: localStorage.getItem('dukan-profile-name') || undefined,
        preferredLanguage: localStorage.getItem('dukan-language') || 'en',
        timestamp: new Date().toISOString(),
      }, undefined, readJson('dukan-business-intelligence-context'));
    }

    void saveSupplierToCloud(name, whatsappDigits);

    onSave();
  };

  return (
    <>
      <div
        className={`fixed inset-0 bg-black bg-opacity-70 z-40 transition-opacity duration-300 ${isOpen ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}
        onClick={onClose}
        aria-hidden="true"
      />
      <div
        className={`fixed bottom-0 left-0 right-0 max-w-sm mx-auto bg-[#1A1A1A] text-white rounded-t-2xl p-6 z-50 transform transition-transform duration-300 ease-in-out max-h-[calc(100dvh-env(safe-area-inset-top)-var(--kb-height,0px)-12px)] overflow-y-auto overscroll-contain pb-[calc(1.25rem+env(safe-area-inset-bottom)+var(--kb-height,0px))] ${isOpen ? 'translate-y-0' : 'translate-y-full'}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="supplier-modal-title"
      >
        <div className="flex justify-between items-center mb-4">
          <h3 id="supplier-modal-title" className="text-lg font-bold text-white">
            Add Supplier Details
          </h3>
          <button onClick={onClose} className="min-w-[44px] min-h-[44px] -mr-2 flex items-center justify-center text-neutral-400 hover:text-white" aria-label="Close">
            <XIcon className="w-6 h-6" />
          </button>
        </div>
        
        <p className="text-neutral-300 text-sm mb-6">
          To send your stock list, please enter your supplier's details. This will be saved for future use.
        </p>

        <form onSubmit={(e) => { e.preventDefault(); handleSave(); }} className="space-y-4">
          <div>
            <label htmlFor="supplier-name" className="text-sm font-medium text-neutral-400">Supplier / Distributor Name</label>
            <input id="supplier-name" type="text" value={name} onChange={e => setName(e.target.value)} placeholder="e.g. Rajesh Kumar" className="w-full bg-[#2D2D2D] mt-1 text-white text-base rounded-md p-2.5 border-transparent focus:ring-2 focus:ring-[#E6E6FA] focus:outline-none" required/>
          </div>
          <div>
            <label htmlFor="supplier-whatsapp" className="text-sm font-medium text-neutral-400">Supplier WhatsApp Number</label>
            <input id="supplier-whatsapp" type="tel" inputMode="tel" value={whatsapp} onChange={e => setWhatsapp(e.target.value)} placeholder="+91 98765 43210" className="w-full bg-[#2D2D2D] mt-1 text-white text-base rounded-md p-2.5 border-transparent focus:ring-2 focus:ring-[#E6E6FA] focus:outline-none" required/>
            <p className="text-xs text-neutral-500 mt-1.5 px-1">A 10-digit Indian number is fine; +91 is added automatically.</p>
          </div>

          {error && <p className="text-sm text-red-400">{error}</p>}
          
          <div className="pt-2">
            <button type="submit" className="w-full bg-[#E6E6FA] text-black font-bold py-3 rounded-lg hover:opacity-90 transition-opacity active:scale-95 transform">
              Save & Continue
            </button>
          </div>
        </form>
      </div>
    </>
  );
};

export default SupplierDetailsModal;