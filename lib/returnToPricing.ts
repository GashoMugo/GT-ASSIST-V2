/** Signing in can reload the app, which opens on the chat. This remembers that the visitor was on Pricing. */
const KEY = 'return_to_pricing';

const MAX_AGE = 10 * 60_000;

export const rememberPricing = () => sessionStorage.setItem(KEY, String(Date.now()));

export const forgetPricing = () => sessionStorage.removeItem(KEY);

/** True once, when someone who asked to sign in from the Pricing page is now signed in. */
export const returnsToPricing = (isSignedIn: boolean): boolean => {
  const saved = sessionStorage.getItem(KEY);
  if (!saved) return false;
  const age = Date.now() - Number(saved);
  const valid = age >= 0 && age < MAX_AGE;
  if (!valid || isSignedIn) forgetPricing();
  return valid && isSignedIn;
};
