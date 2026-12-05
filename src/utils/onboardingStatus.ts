/**
 * Whether a signed-in account still needs onboarding.
 */

export const ONBOARDING_COMPLETE_KEY = 'dukan-onboarding-complete';

export interface OnboardingSignals {
  productsCount?: number;
  ordersCount?: number;
  profileFetchFailed?: boolean;
}

/**
 * A store is existing once it has a cloud profile row OR existing cloud products/orders,
 * or if the local onboarding flag is already set. If the profile fetch failed due to a
 * transient network error, fail safe (treat as existing rather than forcing onboarding).
 */
export const hasCompletedOnboarding = (
  cloudProfile: unknown,
  signals: OnboardingSignals = {},
): boolean => {
  if (cloudProfile) return true;
  if ((signals.productsCount ?? 0) > 0 || (signals.ordersCount ?? 0) > 0) return true;
  if (signals.profileFetchFailed) return true;
  try {
    return localStorage.getItem(ONBOARDING_COMPLETE_KEY) === 'true';
  } catch {
    return false;
  }
};
