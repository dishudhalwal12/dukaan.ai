
import React, { useState, useRef } from 'react';
import SettingsSubHeader from '../../components/SettingsSubHeader.tsx';
import { resizeImage } from '../../utils/image.ts';
import { useLanguage } from '../../contexts/LanguageContext.tsx';
import LocationModal from '../../components/LocationModal.tsx';
import { getStoredStoreLocation, saveStoreLocation } from '../../utils/location.ts';
import { saveStoreLocationToCloud, saveBusinessProfileToCloud, saveSupplierToCloud } from '../../services/cloudSync.ts';
import {
    getStoredShopUpiDetails,
    isValidUpiId,
    SHOP_UPI_ID_KEY,
    SHOP_UPI_PAYEE_NAME_KEY,
} from '../../utils/upi.ts';
import { isPlausibleWhatsAppNumber, toWhatsAppDigits } from '../../utils/phone.ts';

const FormField: React.FC<{ label: string; value: string; onChange: (value: string) => void; placeholder?: string }> = 
({ label, value, onChange, placeholder }) => (
    <div>
        <label className="block text-sm font-medium text-neutral-400 mb-1.5 px-1">{label}</label>
        <input 
            type="text"
            value={value}
            placeholder={placeholder}
            onChange={(e) => onChange(e.target.value)}
            className="w-full bg-transparent border-b-2 border-neutral-600 text-white text-lg py-2 focus:outline-none focus:border-[#E6E6FA] placeholder-neutral-400 transition-colors duration-300"
        />
    </div>
);

const ManageStoreScreen: React.FC<{ onBack: () => void }> = ({ onBack }) => {
    const [storeName, setStoreName] = useState(() => localStorage.getItem('dukan-store-name') || "");
    const [category, setCategory] = useState(() => localStorage.getItem('dukan-store-category') || "");
    // The shop's position IS the address: it is what the delivery radius and the
    // order map are measured from. A typed address could only ever disagree with
    // it, so the field is gone and this row shows the real thing instead.
    const [storeLocation, setStoreLocation] = useState(() => getStoredStoreLocation());
    const [showLocationModal, setShowLocationModal] = useState(false);
    const [storeBanner, setStoreBanner] = useState(() => localStorage.getItem('dukan-store-banner') || null);
    
    const [supplierName, setSupplierName] = useState(() => localStorage.getItem('dukan-supplier-name') || '');
    const [supplierWhatsapp, setSupplierWhatsapp] = useState(() => localStorage.getItem('dukan-supplier-whatsapp-display') || '');

    // The shop's own UPI account: payment QRs on its orders pay this handle,
    // and a shop with none set shows no QR (cash instead). Blank is allowed.
    const [upiId, setUpiId] = useState(() => getStoredShopUpiDetails().upiId);
    const [upiPayeeName, setUpiPayeeName] = useState(() => getStoredShopUpiDetails().upiPayeeName);
    const [upiIdError, setUpiIdError] = useState('');
    const [upiPayeeNameError, setUpiPayeeNameError] = useState('');
    const [supplierWhatsappError, setSupplierWhatsappError] = useState('');

    const [isSaving, setIsSaving] = useState(false);
    const [isProcessingImage, setIsProcessingImage] = useState(false);
    const { t } = useLanguage();
    
    const bannerInputRef = useRef<HTMLInputElement>(null);

    const handleBannerChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
        const file = event.target.files?.[0];
        if (file) {
            setIsProcessingImage(true);
            try {
                const compressedImage = await resizeImage(file, 800, 400, 0.8);
                setStoreBanner(compressedImage);
            } catch (error) {
                console.error("Failed to process image:", error);
                alert("There was an error processing your banner image. Please try another one.");
            } finally {
                setIsProcessingImage(false);
            }
        }
    };

    const handleUploadBannerClick = () => {
        if(isProcessingImage) return;
        bannerInputRef.current?.click();
    };

    const handleSave = () => {
        const trimmedUpiId = upiId.trim();
        const trimmedUpiPayeeName = upiPayeeName.trim();
        if (trimmedUpiId && !isValidUpiId(trimmedUpiId)) {
            setUpiIdError(t('manage_store_upi_id_invalid'));
            return;
        }
        if (trimmedUpiPayeeName.length > 64) {
            setUpiPayeeNameError(t('manage_store_upi_payee_name_invalid'));
            return;
        }
        // A supplier number that was typed must be diallable; blank stays
        // allowed (the supplier row is optional here).
        const supplierWhatsappDigits = toWhatsAppDigits(supplierWhatsapp);
        if (supplierWhatsapp.trim() && !isPlausibleWhatsAppNumber(supplierWhatsappDigits)) {
            setSupplierWhatsappError('Please enter a valid supplier WhatsApp number (a 10-digit mobile works).');
            return;
        }
        setUpiIdError('');
        setUpiPayeeNameError('');
        setSupplierWhatsappError('');
        setIsSaving(true);
        try {
            localStorage.setItem('dukan-store-name', storeName);
            localStorage.setItem('dukan-store-category', category);
            if (trimmedUpiId) {
                localStorage.setItem(SHOP_UPI_ID_KEY, trimmedUpiId);
            } else {
                localStorage.removeItem(SHOP_UPI_ID_KEY);
            }
            if (trimmedUpiPayeeName) {
                localStorage.setItem(SHOP_UPI_PAYEE_NAME_KEY, trimmedUpiPayeeName);
            } else {
                localStorage.removeItem(SHOP_UPI_PAYEE_NAME_KEY);
            }
            if (storeBanner) {
                localStorage.setItem('dukan-store-banner', storeBanner);
            } else {
                localStorage.removeItem('dukan-store-banner');
            }

            // Save supplier details (normalized: bare 10-digit gains its 91)
            const whatsappDigits = supplierWhatsappDigits;
            localStorage.setItem('dukan-supplier-name', supplierName);
            localStorage.setItem('dukan-supplier-whatsapp', whatsappDigits);
            localStorage.setItem('dukan-supplier-whatsapp-display', supplierWhatsapp); // Save display version too

            console.log('Saving store details:', { storeName, category, supplierName, supplierWhatsapp, upiId: trimmedUpiId, upiPayeeName: trimmedUpiPayeeName });

            // Persist updated store & supplier details to Supabase cloud profile
            const readJson = (key: string) => {
                try { return JSON.parse(localStorage.getItem(key) || '{}'); } catch { return {}; }
            };
            void saveBusinessProfileToCloud(storeName, {
                storeDetails: {
                    storeName,
                    storeAddress: localStorage.getItem('dukan-store-address') || undefined,
                    category,
                    supplierName,
                    supplierWhatsapp: whatsappDigits,
                    upiId: trimmedUpiId || undefined,
                    upiPayeeName: trimmedUpiPayeeName || undefined,
                },
                answers: readJson('dukan-store-context'),
                ownerName: localStorage.getItem('dukan-profile-name') || undefined,
                preferredLanguage: localStorage.getItem('dukan-language') || 'en',
                // Explicit (even when '') so cloudSync clears the columns when
                // the shop removes its UPI ID here, instead of carrying the
                // device-stored value forward.
                upiId: trimmedUpiId,
                upiPayeeName: trimmedUpiPayeeName,
                timestamp: new Date().toISOString(),
            }, undefined, readJson('dukan-business-intelligence-context'));

            if (supplierName) {
                void saveSupplierToCloud(supplierName, whatsappDigits);
            }
            setTimeout(() => {
                setIsSaving(false);
                onBack();
            }, 1000);
        } catch (error) {
            if (error instanceof DOMException && (error.name === 'QuotaExceededError' || error.name === 'NS_ERROR_DOM_QUOTA_REACHED')) {
                alert("Error: Your device storage is full. Could not save store banner.");
            } else {
                alert("An unexpected error occurred while saving.");
                console.error("Save failed:", error);
            }
            setIsSaving(false);
        }
    };

    return (
        <div>
            <SettingsSubHeader title={t('manage_store_title')} onBack={onBack} onSave={handleSave} isSaving={isSaving} />
            <div className="p-4 pb-[calc(7rem+var(--kb-height,0px))] space-y-6">
                <div className="flex flex-col items-center">
                    <button onClick={handleUploadBannerClick} className="relative w-full h-32 bg-[#1A1A1A] rounded-lg flex items-center justify-center overflow-hidden text-neutral-400 hover:bg-[#2D2D2D] transition-colors">
                        {storeBanner && !isProcessingImage && (
                            <img src={storeBanner} alt="Store Banner" className="h-full w-full object-cover" />
                        )}
                        {!storeBanner && !isProcessingImage && (
                            <div className="text-center">
                                <span className="material-symbols-outlined text-5xl">add_a_photo</span>
                                <p className="text-sm font-semibold">{t('manage_store_upload_banner')}</p>
                            </div>
                        )}
                        {isProcessingImage && (
                           <div className="w-10 h-10 border-4 border-white border-t-transparent rounded-full animate-spin"></div>
                        )}
                         <div className="absolute bottom-2 right-2 h-11 w-11 bg-[#E6E6FA] rounded-full flex items-center justify-center text-black pointer-events-none">
                            <span className="material-symbols-outlined text-lg">edit</span>
                        </div>
                    </button>
                     <input
                        type="file"
                        ref={bannerInputRef}
                        onChange={handleBannerChange}
                        accept="image/*"
                        className="hidden"
                    />
                </div>

                <div className="space-y-4">
                    <FormField label={t('label_store_name')} value={storeName} onChange={setStoreName} placeholder={t('placeholder_store_name_example')} />
                    <FormField label={t('label_store_category')} value={category} onChange={setCategory} placeholder={t('placeholder_store_category_example')} />

                    <div>
                        <label className="block text-sm font-medium text-neutral-400 mb-1.5 px-1">{t('label_store_location')}</label>
                        <button
                            type="button"
                            onClick={() => setShowLocationModal(true)}
                            className="w-full flex items-center justify-between bg-transparent border-b-2 border-neutral-600 py-2 text-left"
                        >
                            <span className={storeLocation ? 'text-white text-lg' : 'text-neutral-400 text-lg'}>
                                {storeLocation
                                    ? t('manage_store_location_captured')
                                    : t('manage_store_location_missing')}
                            </span>
                            <span className="flex items-center text-[#E6E6FA] text-sm font-semibold">
                                <span className="material-symbols-outlined text-base mr-1">my_location</span>
                                {storeLocation ? t('manage_store_location_update') : t('manage_store_location_capture')}
                            </span>
                        </button>
                    </div>

                    {/* No online-store URL field: no real shop domain/slug exists
                        on the profile to show, so the old hardcoded shop URL
                        affordance was removed rather than shown for every shop. */}

                    <div>
                        <label className="block text-sm font-medium text-neutral-400 mb-1.5 px-1">{t('label_shop_upi_id')}</label>
                        <input
                            type="text"
                            value={upiId}
                            placeholder={t('placeholder_shop_upi_id_example')}
                            autoCapitalize="none"
                            autoCorrect="off"
                            spellCheck={false}
                            onChange={(e) => { setUpiId(e.target.value); if (upiIdError) setUpiIdError(''); }}
                            onBlur={() => setUpiId((value) => value.trim())}
                            className="w-full bg-transparent border-b-2 border-neutral-600 text-white text-lg py-2 focus:outline-none focus:border-[#E6E6FA] placeholder-neutral-400 transition-colors duration-300"
                        />
                        {upiIdError ? (
                            <p role="alert" className="text-xs text-red-400 mt-1.5 px-1">{upiIdError}</p>
                        ) : (
                            <p className="text-xs text-neutral-500 mt-1.5 px-1">{t('manage_store_upi_hint')}</p>
                        )}
                    </div>

                    <div>
                        <label className="block text-sm font-medium text-neutral-400 mb-1.5 px-1">{t('label_upi_payee_name')}</label>
                        <input
                            type="text"
                            value={upiPayeeName}
                            placeholder={t('placeholder_upi_payee_name_example')}
                            onChange={(e) => { setUpiPayeeName(e.target.value); if (upiPayeeNameError) setUpiPayeeNameError(''); }}
                            onBlur={() => setUpiPayeeName((value) => value.trim())}
                            className="w-full bg-transparent border-b-2 border-neutral-600 text-white text-lg py-2 focus:outline-none focus:border-[#E6E6FA] placeholder-neutral-400 transition-colors duration-300"
                        />
                        {upiPayeeNameError && (
                            <p role="alert" className="text-xs text-red-400 mt-1.5 px-1">{upiPayeeNameError}</p>
                        )}
                    </div>
                </div>

                <div className="border-t border-[#2D2D2D] my-4"></div>

                <div className="space-y-4">
                    <h3 className="text-lg font-bold text-white px-1">{t('manage_store_supplier_details_title')}</h3>
                     <FormField label={t('label_supplier_name')} value={supplierName} onChange={setSupplierName} placeholder={t('placeholder_supplier_name_example')} />
                     <div>
                        <label className="block text-sm font-medium text-neutral-400 mb-1.5 px-1">{t('label_supplier_whatsapp')}</label>
                        <input 
                            type="tel"
                            inputMode="tel"
                            value={supplierWhatsapp}
                            placeholder="+91 9876543210"
                            onChange={(e) => { setSupplierWhatsapp(e.target.value); if (supplierWhatsappError) setSupplierWhatsappError(''); }}
                            className="w-full bg-transparent border-b-2 border-neutral-600 text-white text-lg py-2 focus:outline-none focus:border-[#E6E6FA] placeholder-neutral-400 transition-colors duration-300"
                        />
                        {supplierWhatsappError ? (
                            <p role="alert" className="text-xs text-red-400 mt-1.5 px-1">{supplierWhatsappError}</p>
                        ) : (
                            <p className="text-xs text-neutral-500 mt-1.5 px-1">{t('manage_store_whatsapp_hint')}</p>
                        )}
                    </div>
                </div>
            </div>

            <LocationModal
                isOpen={showLocationModal}
                mode="edit"
                onCaptured={(location) => {
                    saveStoreLocation(location);
                    setStoreLocation(location);
                    void saveStoreLocationToCloud(location);
                    setShowLocationModal(false);
                }}
                onClose={() => setShowLocationModal(false)}
            />
        </div>
    );
};

export default ManageStoreScreen;