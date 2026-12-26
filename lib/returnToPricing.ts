/** Signing in can reload the app, which opens on the chat. This remembers that the visitor was on Pricing. */
const KEY = 'return_to_pricing';

export const rememberPricing = () => sessionStorage.setItem(KEY, '1');

export const forgetPricing = () => sessionStorage.removeItem(KEY);

/** True once, when someone who asked to sign in from the Pricing page is now signed in. */
export const returnsToPricing = (isSignedIn: boolean): boolean => {
  if (!isSignedIn || !sessionStorage.getItem(KEY)) return false;
  forgetPricing();
  return true;
};
