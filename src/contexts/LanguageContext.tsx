
import React, { createContext, useState, useContext, useEffect, useRef, ReactNode, useCallback } from 'react';
import { isSupportedLanguage, shouldAdoptRemoteLanguage } from '../data/languages.ts';
import { saveMerchantPreferencesToCloud } from '../services/cloudSync.ts';

// Define translations structure
interface Translations {
  [key: string]: string;
}

// Define the context shape
interface LanguageContextType {
  language: string;
  /** Applies a choice the user just made, and records it against the account. */
  setLanguage: (language: string) => void;
  /**
   * Applies a language restored from the account. Ignored when this device
   * already holds a choice of its own, so a second device never overrides it.
   */
  applyRemoteLanguage: (language?: string | null) => void;
  /**
   * False until the boot-time language decision is final. Content that is
   * generated in the language (the AI insights, above all) must wait for it,
   * otherwise it is written in the default English before the account's choice
   * has been restored.
   */
  languageReady: boolean;
  /** Marks the boot-time language decision final (guest, signed-out, or synced). */
  markLanguageResolved: () => void;
  /**
   * The language whose bundle is currently in `t`. It trails `language` while a
   * newly chosen bundle is being fetched, and content generated in the language
   * must wait for the two to match or it is written with the previous strings.
   */
  translationsLanguage: string | null;
  t: (key: string, options?: { [key: string]: string | number }) => string;
}

const LanguageContext = createContext<LanguageContextType | undefined>(undefined);

export const LANGUAGE_STORAGE_KEY = 'dukan-language';

/**
 * Set only when the user picked a language on THIS device.
 *
 * Without it there is no way to tell "never chose, has the default English" from
 * "chose English on purpose", and restoring the account's value would silently
 * undo a deliberate choice.
 */
export const LANGUAGE_CHOSEN_KEY = 'dukan-language-chosen';

const readStoredLanguage = (): string => {
  try {
    return localStorage.getItem(LANGUAGE_STORAGE_KEY) || 'en';
  } catch {
    return 'en';
  }
};

const hasLocalChoice = (): boolean => {
  try {
    return localStorage.getItem(LANGUAGE_CHOSEN_KEY) === 'true';
  } catch {
    return false;
  }
};

// Hardcoded fallback copy for the loader states below. Deliberately NOT
// t() keys: a missing bundle is exactly when no translation can be trusted to
// render, and adding keys would require all seven locales for two strings
// that only ever show on a network failure. Tradeoff accepted.
const LOADER_LOADING_TEXT = 'Loading Dukaan…';
const LOADER_ERROR_TEXT = 'Could not load the app language. Check your connection and try again.';
const LOADER_RETRY_TEXT = 'Retry';

// The provider component
export const LanguageProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const [language, setLanguageState] = useState<string>(readStoredLanguage);
  const [languageReady, setLanguageReady] = useState(false);
  const [translations, setTranslations] = useState<Translations>({});
  const [translationsLanguage, setTranslationsLanguage] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  // Generation counter: a slow fetch for a language the user has already
  // switched away from must not overwrite the newer bundle when it lands.
  const loadGenerationRef = useRef(0);

  useEffect(() => {
    const generation = ++loadGenerationRef.current;
    const isCurrent = () => generation === loadGenerationRef.current;
    setLoadFailed(false);

    const fetchBundle = async (lang: string): Promise<Translations> => {
      const response = await fetch(`./i18n/locales/${lang}.json`);
      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }
      return (await response.json()) as Translations;
    };

    const fetchTranslations = async (lang: string) => {
      try {
        const data = await fetchBundle(lang);
        if (!isCurrent()) return;
        setTranslations(data);
        setTranslationsLanguage(lang);
      } catch (error) {
        if (!isCurrent()) return;
        console.error(`Could not load translations for ${lang}`, error);
        // Fallback to English if fetch fails
        if (lang !== 'en') {
          try {
            const english = await fetchBundle('en');
            if (!isCurrent()) return;
            setTranslations(english);
            // The English bundle is the best text available; let language-bound
            // generation proceed rather than wait forever for a bundle that is
            // not coming.
            setTranslationsLanguage(lang);
          } catch (englishError) {
            if (!isCurrent()) return;
            console.error('Could not load the English fallback bundle', englishError);
            setLoadFailed(true);
          }
        } else {
          setLoadFailed(true);
        }
      }
    };
    void fetchTranslations(language);
  }, [language, retryNonce]);

  const markLanguageResolved = useCallback(() => {
    setLanguageReady(true);
  }, []);

  const setLanguage = (lang: string) => {
    try {
      localStorage.setItem(LANGUAGE_STORAGE_KEY, lang);
      localStorage.setItem(LANGUAGE_CHOSEN_KEY, 'true');
      setLanguageState(lang);
      // A deliberate choice is final: nothing restored later may override it.
      setLanguageReady(true);
    } catch (error) {
      console.error("Could not save language to localStorage", error);
    }

    // Also store it against the account. This is the only write that survives a
    // reinstall, a cleared browser or a different phone — and it is deliberately
    // fire-and-forget: choosing a language must never wait on the network.
    // Guests are skipped inside the service (there is no account to write to).
    void saveMerchantPreferencesToCloud();
  };

  const applyRemoteLanguage = (remote?: string | null) => {
    if (!shouldAdoptRemoteLanguage(remote, hasLocalChoice())) {
      setLanguageReady(true);
      return;
    }

    const next = String(remote).trim().toLowerCase();
    try {
      localStorage.setItem(LANGUAGE_STORAGE_KEY, next);
    } catch {
      // Storage unavailable: the value still applies to this session.
    }
    setLanguageState(next);
    setLanguageReady(true);
  };

  const t = useCallback((key: string, options?: { [key: string]: string | number }): string => {
    const value = translations[key];
    if (value === undefined) {
      console.warn(`Translation key "${key}" not found.`);
      return key;
    }
    // Simple interpolation (replace {{variable}} with value)
    if (options) {
      return Object.keys(options).reduce((acc, k) => {
        return acc.replace(new RegExp(`{{${k}}}`, 'g'), String(options[k]));
      }, value);
    }
    return value;
  }, [translations]);

  const value = { language, setLanguage, applyRemoteLanguage, languageReady, markLanguageResolved, translationsLanguage, t };

  const hasBundle = Object.keys(translations).length > 0;

  // Only render children when translations are loaded to avoid flicker.
  // While the first bundle is in flight — and, crucially, when it failed —
  // show a plain loader/error state instead of a blank app: a failed English
  // fetch used to leave `null` on screen forever with no way forward.
  if (!hasBundle) {
    return (
      <LanguageContext.Provider value={value}>
        <div className="min-h-[100dvh] bg-black text-white flex flex-col items-center justify-center gap-4 p-6 text-center">
          {loadFailed ? (
            <>
              <p className="text-sm text-neutral-300">{LOADER_ERROR_TEXT}</p>
              <button
                type="button"
                onClick={() => {
                  setLoadFailed(false);
                  setRetryNonce((n) => n + 1);
                }}
                className="min-h-[44px] px-5 bg-[#E6E6FA] text-black font-bold text-sm rounded-xl hover:opacity-90"
              >
                {LOADER_RETRY_TEXT}
              </button>
            </>
          ) : (
            <p className="text-sm text-neutral-400">{LOADER_LOADING_TEXT}</p>
          )}
        </div>
      </LanguageContext.Provider>
    );
  }

  return (
    <LanguageContext.Provider value={value}>
      {children}
    </LanguageContext.Provider>
  );
};

// Custom hook to use the language context
export const useLanguage = () => {
  const context = useContext(LanguageContext);
  if (context === undefined) {
    throw new Error('useLanguage must be used within a LanguageProvider');
  }
  return context;
};
