#!/usr/bin/env node
/* global process, console */
/**
 * The pricing buttons must stay readable (no white text on a white or brand-green fill, no
 * faded label), and must open sign-in for a visitor. Renders the real page with stand-in account data.
 *
 * Usage: node scripts/pricing_buttons_smoke.mjs
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const stubs = {
  'context/AuthContext': `export const useAuthContext = () => ({ userId: 'u', isSignedIn: globalThis.signedIn, isLoaded: globalThis.loaded !== false, user: null });`,
  'context/CreditContext': `export const useCredits = () => ({ credits: 0, subscriptionTier: globalThis.tier, refetch() {} });`,
  '@clerk/clerk-react': `export const SignIn = () => null; export const SignUp = () => null;`,
  'react-paystack': `export const usePaystackPayment = () => () => {};`,
};
const work = mkdtempSync(join(tmpdir(), 'pricing-'));
const { outputFiles } = await build({
  stdin: {
    resolveDir: process.cwd(),
    loader: 'ts',
    contents: `
      export { createElement } from 'react';
      export { renderToStaticMarkup } from 'react-dom/server';
      export { AuthModal } from './components/AuthModal';
      export { PricingPage } from './components/PricingPage';
    `,
  },
  bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'error', jsx: 'automatic',
  define: { 'import.meta.env': '{}' },
  banner: { js: `import { createRequire } from 'node:module'; const require = createRequire(${JSON.stringify(pathToFileURL(createRequire(join(process.cwd(), 'package.json')).resolve('react')).href)});` },
  plugins: [{
    name: 'stubs',
    setup(b) {
      // The real Button, with what the page gave it kept so that it can be clicked here.
      b.onResolve({ filter: /^\.\/UI$/ }, () => ({ path: 'ui', namespace: 'recorded' }));
      b.onLoad({ filter: /.*/, namespace: 'recorded' }, () => ({
        resolveDir: process.cwd(),
        contents: `import { createElement } from 'react';
          import { Button as Real } from './components/UI';
          export const Button = (props) => { globalThis.pressed.push(props); return createElement(Real, props); };`,
      }));
      for (const [name, contents] of Object.entries(stubs)) {
        b.onResolve({ filter: new RegExp(`${name}$`) }, () => ({ path: name, namespace: 'stub' }));
        b.onLoad({ filter: new RegExp(`^${name}$`), namespace: 'stub' }, () => ({ contents }));
      }
    },
  }],
});
writeFileSync(join(work, 'page.mjs'), outputFiles[0].text);
const { createElement, renderToStaticMarkup, PricingPage, AuthModal } = await import(pathToFileURL(join(work, 'page.mjs')));
rmSync(work, { recursive: true, force: true });

let asked = 0;
const page = (tier, signedIn = true) => {
  globalThis.tier = tier;
  globalThis.signedIn = signedIn;
  globalThis.pressed = [];
  const html = renderToStaticMarkup(createElement(PricingPage, { onBack() {}, onRequestAuth() { asked += 1; } }));
  const labels = [...html.matchAll(/<button[^>]*class="([^"]*)"[^>]*>(Join [^<]+|Current Plan|Purchase Pack|Sign in to [^<]+)<\/button>/g)]
    .map(([, classes, label]) => ({ label, classes: classes.split(/\s+/) }));
  return labels.map((button, i) => ({ ...button, props: globalThis.pressed[i] }));
};

const store = new Map();
globalThis.sessionStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };

for (const tier of ['free', 'basic', 'plus', 'pro']) {
  const buttons = page(tier);
  assert.equal(buttons.length, 6, `${tier}: three packs and three plans`);
  assert.equal(buttons.filter((b) => b.label === 'Current Plan').length, tier === 'free' ? 0 : 1, `${tier}: the current plan is marked`);
  assert.ok(!buttons.some((b) => b.label.startsWith('Sign in')), `${tier}: nobody signed in is asked to sign in`);
  for (const { label, classes } of buttons) {
    const has = (name) => classes.includes(name);
    assert.ok(!(has('bg-white') && has('text-white')), `${tier} ${label}: white text on a white fill`);
    assert.ok(!has('bg-primary') || has('!text-slate-900'), `${tier} ${label}: white text on the brand green`);
    assert.ok(!has('text-slate-400') && has('disabled:!opacity-100'), `${tier} ${label}: the label is faded`);
  }
}

const visitor = page('free', false);
assert.deepEqual(visitor.map((b) => b.label), [
  'Sign in to buy Starter', 'Sign in to buy Popular', 'Sign in to buy Power User',
  'Sign in to join Basic', 'Sign in to join Plus', 'Sign in to join Pro',
]);
for (const { label, props } of visitor) {
  assert.ok(!props.disabled, `${label}: can be clicked`);
  const before = asked;
  await props.onClick();
  assert.equal(asked, before + 1, `${label}: opens sign-in`);
}

assert.equal(store.size, 1, 'the visit to Pricing is remembered');
store.clear();

const helper = await build({ entryPoints: ['lib/returnToPricing.ts'], format: 'esm', write: false, logLevel: 'error' });
const { rememberPricing, returnsToPricing } = await import(`data:text/javascript,${encodeURIComponent(helper.outputFiles[0].text)}`);
assert.equal(returnsToPricing(true), false, 'nothing to return to');
rememberPricing();
assert.equal(returnsToPricing(false), false, 'not before signing in');
assert.equal(returnsToPricing(true), true, 'back to Pricing after signing in');
assert.equal(returnsToPricing(true), false, 'only once');
rememberPricing();
let closed = false;
const modal = AuthModal({ mode: 'signin', isOpen: true, onClose: () => { closed = true; } });
modal.props.children[0].props.onClick();
const dismissed = closed && !returnsToPricing(true);
rememberPricing();
const now = Date.now;
Date.now = () => now() + 10 * 60_000;
const expired = !returnsToPricing(true) && store.size === 0;
Date.now = now;
globalThis.loaded = false;
const pending = page('free', false);
const disabled = pending.length === 6 && pending.every((button) => button.props.disabled);
assert.deepEqual({ dismissed, expired, disabled }, { dismissed: true, expired: true, disabled: true });
console.log('PASS pricing buttons are readable and open sign-in for visitors');
