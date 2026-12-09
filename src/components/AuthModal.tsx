import React, { useCallback, useEffect, useRef, useState } from 'react';
import { signInWithEmail, signUpWithEmail, signInWithGoogle, resendConfirmationEmail, abandonPendingOAuth, isOAuthExchangeInFlight, getEmailConfirmationStatus, User } from '../services/auth.ts';
import { urlCarriesOAuthCallback } from '../utils/oauthState.ts';
import { syncOnLogin } from '../services/cloudSync.ts';
import { GoogleIcon } from './Icons.tsx';
import {
  classifyAuthOutcome,
  confirmationPollDelayMs,
  CONFIRMATION_POLL_MAX_ATTEMPTS,
  isUnconfirmedEmailError,
} from '../utils/authOutcome.ts';
import { describeAuthFailure, AuthFailureAction } from '../utils/authMessages.ts';
import { openMailApp } from '../utils/openMail.ts';
import { supabase } from '../supabase.ts';

// Confirmation polling bounds live in utils/authOutcome.ts
// (CONFIRMATION_POLL_MAX_ATTEMPTS + confirmationPollDelayMs backoff): the
// panel polls a bounded number of times, then stops and leaves the manual
// "I've confirmed" button as the way forward.

/**
 * How long the Google button may spin before the page decides the redirect never
 * happened. The redirect itself is near-instant, so a page still on screen after
 * this is one whose consent window was closed.
 */
const GOOGLE_STUCK_MS = 10_000;

interface AuthModalProps {
  onSuccess: () => void;
  /** Opens the privacy policy over the sheet, for the consent line. */
  onOpenPrivacy?: () => void;
}

const AuthModal: React.FC<AuthModalProps> = ({ onSuccess, onOpenPrivacy }) => {
  const [isSignUp, setIsSignUp] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [fullName, setFullName] = useState(() => (typeof localStorage !== 'undefined' ? localStorage.getItem('dukan-profile-name') || '' : ''));
  const [loading, setLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [awaitingConfirmation, setAwaitingConfirmation] = useState(false);
  // True once the bounded poll has run its course (or hit a non-confirmation
  // error): the panel then points at the manual button instead of spinning.
  const [confirmationPollExhausted, setConfirmationPollExhausted] = useState(false);
  const [manualConfirmChecking, setManualConfirmChecking] = useState(false);
  const [resendLoading, setResendLoading] = useState(false);
  const [resendCooldown, setResendCooldown] = useState(0);
  const [resendStatus, setResendStatus] = useState<string | null>(null);
  const [formNotice, setFormNotice] = useState<string | null>(null);
  // Set when the failed attempt deserves a nudge towards creating an account.
  const [errorAction, setErrorAction] = useState<AuthFailureAction>('none');

  // Held in a ref so the effects below stay subscribed/polling across the
  // frequent re-renders of the app shell instead of tearing down every render.
  const onSuccessRef = useRef(onSuccess);
  useEffect(() => { onSuccessRef.current = onSuccess; }, [onSuccess]);

  // Three paths can complete the same sign-in (form submit, the auth event, and
  // the poll). Supabase notifies listeners before the sign-in promise resolves,
  // so without this guard they can overlap and repeat the sync.
  const completedRef = useRef(false);

  // Confirmation-poll control shared between the poll effect and the manual
  // "I've confirmed" button: the button stops the timer, and the in-flight
  // flag stops the two paths signing in concurrently.
  const confirmationPollStopRef = useRef<(() => void) | null>(null);
  const confirmationCheckInFlightRef = useRef(false);

  // Cache the freshly authenticated identity and hand control back to the app.
  const completeSignIn = useCallback(async (user: User) => {
    if (completedRef.current) return;
    completedRef.current = true;
    setError(null);
    setErrorAction('none');
    setGoogleLoading(false);
    localStorage.setItem('dukan-auth-user', JSON.stringify({
      id: user.id,
      email: user.email,
    }));
    localStorage.removeItem('dukan-guest-mode');
    try {
      await syncOnLogin([], [], user);
    } catch (err) {
      console.warn('Post-email auth sync error:', err);
    }
    onSuccessRef.current();
  }, []);

  // Auto-close the moment the confirmation link or OAuth callback lands.
  useEffect(() => {
    const { data: { subscription } } = supabase.auth.onAuthStateChange(async (event, session) => {
      if (session?.user && (event === 'SIGNED_IN' || event === 'USER_UPDATED' || event === 'INITIAL_SESSION')) {
        await completeSignIn(session.user);
      }
    });

    return () => {
      subscription.unsubscribe();
    };
  }, [completeSignIn]);

  // Closing Google's window leaves this page without a callback. Wait a short
  // grace window on resume so deep-link PKCE exchange (`dukaan://auth/callback`)
  // has time to start/finish before assuming the user cancelled.
  useEffect(() => {
    if (!googleLoading) return;

    let settled = false;
    let resumeTimer: number | null = null;

    const resetIfActuallyCancelled = async () => {
      if (settled || completedRef.current) return;
      if (document.visibilityState === 'hidden') return;
      if (isOAuthExchangeInFlight() || urlCarriesOAuthCallback(window.location.href)) return;

      let signedIn = false;
      try {
        const { data } = await supabase.auth.getSession();
        signedIn = Boolean(data?.session?.user);
      } catch {
        signedIn = false;
      }
      if (settled || completedRef.current) return;
      if (signedIn) {
        setError(null);
        setGoogleLoading(false);
        return;
      }
      if (isOAuthExchangeInFlight() || urlCarriesOAuthCallback(window.location.href)) return;

      settled = true;
      abandonPendingOAuth(false);
      setGoogleLoading(false);
      setError('Sign-in was cancelled. You can try again whenever you are ready.');
      setErrorAction('none');
    };

    const scheduleResumeCheck = () => {
      if (settled || completedRef.current) return;
      if (document.visibilityState === 'hidden') return;
      if (resumeTimer) window.clearTimeout(resumeTimer);
      resumeTimer = window.setTimeout(() => {
        void resetIfActuallyCancelled();
      }, 2800);
    };

    const stuckTimer = window.setTimeout(() => {
      void resetIfActuallyCancelled();
    }, GOOGLE_STUCK_MS);
    document.addEventListener('visibilitychange', scheduleResumeCheck);
    window.addEventListener('focus', scheduleResumeCheck);
    window.addEventListener('pageshow', scheduleResumeCheck);

    return () => {
      settled = true;
      if (resumeTimer) window.clearTimeout(resumeTimer);
      window.clearTimeout(stuckTimer);
      document.removeEventListener('visibilitychange', scheduleResumeCheck);
      window.removeEventListener('focus', scheduleResumeCheck);
      window.removeEventListener('pageshow', scheduleResumeCheck);
    };
  }, [googleLoading]);

  // Complete sign-in automatically once the user clicks the confirmation link
  // (even from another browser or device).
  //
  // Strategy: prefer the tokenless status endpoint (one bit, no password
  // attempt, no lockout risk). When it says confirmed, sign in to establish
  // the session. When it says not-yet — which also covers "the status call
  // failed", indistinguishable from here — fall back to ONE guarded sign-in
  // attempt per tick, so a deployment without the status function still
  // signs the user in. Either way the loop is bounded
  // (CONFIRMATION_POLL_MAX_ATTEMPTS) with exponential backoff, never runs
  // two checks concurrently, and stops at once when the manual
  // "I've confirmed" button or the panel exit asks it to.
  useEffect(() => {
    if (!awaitingConfirmation || !password) return;
    let stopped = false;
    let attempts = 0;
    let timer: number | null = null;
    setConfirmationPollExhausted(false);

    const stop = () => {
      stopped = true;
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };
    confirmationPollStopRef.current = stop;

    const scheduleNext = () => {
      if (stopped || completedRef.current) return;
      if (attempts >= CONFIRMATION_POLL_MAX_ATTEMPTS) {
        stop();
        setConfirmationPollExhausted(true);
        return;
      }
      timer = window.setTimeout(() => {
        void tick();
      }, confirmationPollDelayMs(attempts));
    };

    const tick = async () => {
      if (stopped || completedRef.current) return;
      // In-flight guard: a slow attempt must never stack a second one.
      if (confirmationCheckInFlightRef.current) {
        scheduleNext();
        return;
      }
      confirmationCheckInFlightRef.current = true;
      attempts += 1;
      try {
        const confirmed = await getEmailConfirmationStatus(email);
        if (stopped || completedRef.current) return;

        if (!confirmed) {
          // Status says "not yet" (or could not be read): one fallback
          // sign-in attempt for this tick, exactly as the poll behaved
          // before the status endpoint existed — but now capped/backed off.
          const fallback = await signInWithEmail(email, password);
          if (stopped || completedRef.current) return;
          if (fallback.user) {
            stop();
            await completeSignIn(fallback.user);
            return;
          }
          if (!isUnconfirmedEmailError(fallback.error)) {
            // Non-unconfirmed error (e.g., wrong password on an already-existing
            // account): stop background retries without revealing whether
            // the address exists. The manual button remains available.
            stop();
            setConfirmationPollExhausted(true);
            return;
          }
        } else {
          // Confirmed elsewhere: establish the session here.
          const result = await signInWithEmail(email, password);
          if (stopped || completedRef.current) return;
          if (result.user) {
            stop();
            await completeSignIn(result.user);
            return;
          }
          if (!isUnconfirmedEmailError(result.error)) {
            stop();
            setConfirmationPollExhausted(true);
            return;
          }
          // Still racing the confirmation landing: keep polling.
        }
      } finally {
        confirmationCheckInFlightRef.current = false;
      }
      scheduleNext();
    };

    scheduleNext();

    return () => {
      stop();
      if (confirmationPollStopRef.current === stop) {
        confirmationPollStopRef.current = null;
      }
    };
  }, [awaitingConfirmation, email, password, completeSignIn]);

  // Manual path: the user says they tapped the link. Stop the poll, then try
  // exactly one sign-in. A poll check already in flight finishes first (the
  // shared guard), so the two never race.
  const handleManualConfirm = async () => {
    if (manualConfirmChecking || completedRef.current) return;
    confirmationPollStopRef.current?.();
    setManualConfirmChecking(true);
    setError(null);
    setErrorAction('none');
    try {
      // Let any in-flight poll attempt settle before trying once ourselves.
      while (confirmationCheckInFlightRef.current && !completedRef.current) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => window.setTimeout(resolve, 100));
      }
      if (completedRef.current) return;
      const result = await signInWithEmail(email, password);
      if (result.user) {
        await completeSignIn(result.user);
        return;
      }
      if (isUnconfirmedEmailError(result.error)) {
        setError('This email has not been confirmed yet. Open the confirmation link in your inbox, then tap this button again.');
      } else if (result.error) {
        setError('Sign-in is not working yet. Please try again in a moment.');
      }
    } finally {
      setManualConfirmChecking(false);
    }
  };

  // Cooldown countdown for resending confirmation email
  useEffect(() => {
    if (resendCooldown <= 0) return;
    const interval = setInterval(() => {
      setResendCooldown((prev) => Math.max(0, prev - 1));
    }, 1000);
    return () => clearInterval(interval);
  }, [resendCooldown]);

  const handleGoogleSignIn = async () => {
    setError(null);
    setGoogleLoading(true);
    const result = await signInWithGoogle();
    if (result.error) {
      setError(result.error);
      setGoogleLoading(false);
    }
    // If successful, Supabase redirects the browser to Google OAuth consent
  };

  const handleResend = async () => {
    if (!email || resendLoading || resendCooldown > 0) return;
    setResendLoading(true);
    setResendStatus(null);
    setError(null);
    setErrorAction('none');

    const res = await resendConfirmationEmail(email);
    setResendLoading(false);

    if (res.success) {
      setResendStatus('Confirmation link resent! Check your inbox and spam folder.');
      setResendCooldown(30);
    } else {
      setError(res.error || 'Failed to resend confirmation email.');
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email || !password) {
      setError("Please enter email and password.");
      return;
    }
    if (isSignUp && !fullName.trim()) {
      setError("Please enter your full name.");
      return;
    }
    if (isSignUp && password.length < 6) {
      setError("Password must be at least 6 characters.");
      return;
    }

    setLoading(true);
    setError(null);
    setErrorAction('none');
    setResendStatus(null);
    setFormNotice(null);

    const result = isSignUp
      ? await signUpWithEmail(email, password, fullName)
      : await signInWithEmail(email, password);

    const outcome = classifyAuthOutcome(result);

    if (outcome === 'confirm-email') {
      // The account exists, but Supabase requires email confirmation, so there
      // is no session yet. Ask for the confirmation instead of continuing.
      setAwaitingConfirmation(true);
      setLoading(false);
      return;
    }

    if (outcome === 'signed-in' && result.user) {
      await completeSignIn(result.user);
      return;
    }

    // A pending account that has not confirmed yet is not a failure — show the
    // confirmation panel instead of a raw "Email not confirmed" error.
    if (isUnconfirmedEmailError(result.error)) {
      setAwaitingConfirmation(true);
      setLoading(false);
      return;
    }

    // Never show the provider's own text: it is English-only API jargon, and it
    // says "invalid login credentials" for an address that simply has no
    // account — which reads like the user's fault.
    const copy = describeAuthFailure({
      message: result.error,
      code: result.code,
      status: result.status,
      isSignUp,
    });
    setError(copy.text);
    setErrorAction(copy.action);
    setLoading(false);
  };

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4 pt-[max(1rem,env(safe-area-inset-top))] overflow-y-auto overscroll-contain animate-in fade-in duration-300 pb-[calc(1rem+var(--kb-height,0px))]">
      <div className="bg-[#1A1A1A] w-full max-w-sm rounded-2xl shadow-xl border border-neutral-800 max-h-[calc(100dvh-env(safe-area-inset-top)-var(--kb-height,0px)-24px)] overflow-y-auto overscroll-contain">
        <div className="p-6 relative">
          <div className="text-center mb-5 mt-1">
            <h2 className="text-2xl font-bold text-white mb-1.5">Sync Your Store</h2>
            <p className="text-neutral-400 text-xs leading-relaxed">
              Sign in with Google or email to store your products, orders, and business data in Supabase cloud.
            </p>
          </div>

          {awaitingConfirmation ? (
            <div className="text-center py-2">
              <div className="w-12 h-12 bg-[#E6E6FA]/10 border border-[#E6E6FA]/30 rounded-2xl flex items-center justify-center mx-auto mb-3 text-[#E6E6FA]">
                <span className="material-symbols-outlined text-2xl">mark_email_unread</span>
              </div>
              <p className="text-white font-bold text-base mb-1">Check your email</p>
              <p className="text-neutral-400 text-xs leading-relaxed mb-3">
                We sent a confirmation email to <span className="text-white font-medium">{email}</span>.
                Tap the link on any device — this screen signs you in automatically.
              </p>

              {resendStatus && (
                <div className="mb-3 p-2.5 bg-emerald-950/40 border border-emerald-800/60 rounded-xl text-emerald-300 text-xs text-left flex items-start space-x-2">
                  <span className="material-symbols-outlined text-sm text-emerald-400 mt-0.5 flex-shrink-0">check_circle</span>
                  <span>{resendStatus}</span>
                </div>
              )}

              {error && (
                <div className="mb-3 p-2.5 bg-red-950/30 border border-red-900/50 rounded-xl text-red-400 text-xs text-left flex items-start space-x-2">
                  <span className="material-symbols-outlined text-sm text-red-400 mt-0.5 flex-shrink-0">error</span>
                  <span>{error}</span>
                </div>
              )}

              <div className="space-y-2 mt-2">
                <button
                  type="button"
                  onClick={openMailApp}
                  className="w-full bg-[#E6E6FA] text-black font-semibold py-2.5 rounded-xl hover:bg-opacity-90 transition-opacity text-xs flex items-center justify-center space-x-2"
                >
                  <span className="material-symbols-outlined text-base">mail</span>
                  <span>Open Gmail</span>
                </button>

                {confirmationPollExhausted && (
                  <p className="text-neutral-400 text-xs leading-relaxed">
                    We stopped checking automatically. Once you have tapped the link,
                    press the button below to finish signing in.
                  </p>
                )}

                <button
                  type="button"
                  onClick={() => void handleManualConfirm()}
                  disabled={manualConfirmChecking}
                  className="w-full bg-white hover:bg-neutral-100 text-black font-semibold py-2.5 rounded-xl transition-colors text-xs flex items-center justify-center space-x-2 disabled:opacity-50"
                >
                  {manualConfirmChecking ? (
                    <div className="w-4 h-4 border-2 border-black border-t-transparent rounded-full animate-spin" />
                  ) : (
                    <>
                      <span className="material-symbols-outlined text-base">check_circle</span>
                      <span>I've confirmed my email</span>
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={handleResend}
                  disabled={resendLoading || resendCooldown > 0}
                  className="w-full bg-neutral-850 hover:bg-neutral-800 text-white font-medium py-2.5 rounded-xl transition-colors text-xs flex items-center justify-center space-x-2 disabled:opacity-50 border border-neutral-700"
                >
                  {resendLoading ? (
                    <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                  ) : resendCooldown > 0 ? (
                    <span className="text-neutral-400">Resend email in {resendCooldown}s</span>
                  ) : (
                    <>
                      <span className="material-symbols-outlined text-base">send</span>
                      <span>Resend confirmation email</span>
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setAwaitingConfirmation(false);
                    setIsSignUp(false);
                    setError(null);
                    setErrorAction('none');
                    setResendStatus(null);
                  }}
                  className="w-full text-neutral-400 hover:text-white py-2 text-xs transition-colors"
                >
                  Back to Sign In
                </button>
              </div>
            </div>
          ) : (
            <>
          {/* Google Auth Button */}
          <button
            type="button"
            onClick={handleGoogleSignIn}
            disabled={googleLoading || loading}
            className="w-full bg-white hover:bg-neutral-100 text-gray-800 font-semibold py-3 px-4 rounded-xl flex items-center justify-center space-x-3 transition-colors shadow-sm disabled:opacity-50"
          >
            {googleLoading ? (
              <div className="w-5 h-5 border-2 border-neutral-800 border-t-transparent rounded-full animate-spin" />
            ) : (
              <>
                <GoogleIcon className="w-5 h-5 flex-shrink-0" />
                <span>Continue with Google</span>
              </>
            )}
          </button>

          {/* Consent line. Google's own consent screen is configured in the
              Google/Supabase dashboards; this is the in-app half, so the person
              signing in knows what they are agreeing to. */}
          <p className="mt-3 text-[11px] leading-relaxed text-neutral-500 text-center">
            By continuing you agree to our{' '}
            <button
              type="button"
              onClick={() => onOpenPrivacy?.()}
              className="text-neutral-300 underline underline-offset-2 hover:text-white"
            >
              Privacy Policy
            </button>
          </p>

          {/* Divider */}
          <div className="flex items-center my-4">
            <div className="flex-1 border-t border-neutral-800"></div>
            <span className="px-3 text-xs text-neutral-500 uppercase tracking-wider font-medium">or email</span>
            <div className="flex-1 border-t border-neutral-800"></div>
          </div>

          {/* Email / Password Form */}
          <form onSubmit={handleSubmit} className="space-y-3.5">
            {isSignUp && (
              <div>
                <input
                  type="text"
                  placeholder="Full name (Required)"
                  required
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  className="w-full bg-black border border-neutral-700 rounded-xl px-4 py-2.5 text-white text-base focus:outline-none focus:border-[#E6E6FA] transition-colors"
                />
              </div>
            )}
            <div>
              <input
                type="email"
                inputMode="email"
                placeholder="Email address"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full bg-black border border-neutral-700 rounded-xl px-4 py-2.5 text-white text-base focus:outline-none focus:border-[#E6E6FA] transition-colors"
              />
            </div>
            <div>
              <input
                type="password"
                placeholder="Password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full bg-black border border-neutral-700 rounded-xl px-4 py-2.5 text-white text-base focus:outline-none focus:border-[#E6E6FA] transition-colors"
              />
            </div>

            {formNotice && (
              <div className="p-2.5 bg-emerald-950/40 border border-emerald-800/60 rounded-xl text-emerald-300 text-xs text-left flex items-start space-x-2">
                <span className="material-symbols-outlined text-sm text-emerald-400 mt-0.5 flex-shrink-0">check_circle</span>
                <span>{formNotice}</span>
              </div>
            )}

            {error && (
              <div className="py-1.5 px-2.5 bg-red-950/30 rounded-lg border border-red-900/50">
                <p className="text-red-400 text-xs text-center leading-relaxed">{error}</p>
                {/* Supabase cannot tell a wrong password from an address that
                    has no account, so the useful move is to offer signup with
                    the address already typed rather than guess. */}
                {errorAction === 'sign-up' && !isSignUp && (
                  <button
                    type="button"
                    onClick={() => {
                      setIsSignUp(true);
                      setError(null);
                      setErrorAction('none');
                      setFormNotice(null);
                    }}
                    className="mt-1.5 w-full text-[#E6E6FA] text-xs font-semibold text-center underline underline-offset-2"
                  >
                    Sign up with this email instead
                  </button>
                )}
              </div>
            )}

            <button
              type="submit"
              disabled={loading || googleLoading}
              className="w-full bg-[#E6E6FA] text-black font-semibold py-2.5 rounded-xl hover:bg-opacity-90 transition-opacity disabled:opacity-50 flex items-center justify-center mt-1 text-sm"
            >
              {loading ? (
                <div className="w-5 h-5 border-2 border-black border-t-transparent rounded-full animate-spin"></div>
              ) : (
                isSignUp ? 'Sign Up with Email' : 'Sign In with Email'
              )}
            </button>
            
            <div className="text-center mt-3">
              <button
                type="button"
                onClick={() => {
                  setIsSignUp(!isSignUp);
                  setError(null);
                  setErrorAction('none');
                  setFormNotice(null);
                }}
                className="text-neutral-400 text-xs hover:text-white transition-colors"
              >
                {isSignUp ? 'Already have an account? Sign In' : "Don't have an account? Sign Up"}
              </button>
            </div>
          </form>
            </>
          )}

        </div>
      </div>
    </div>
  );
};

export default AuthModal;