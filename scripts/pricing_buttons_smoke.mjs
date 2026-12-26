#!/usr/bin/env node
/* global process, console */
/**
 * The plan buttons must stay readable: no white text on a white or brand-green fill, and no
 * fading of a disabled label. Renders the real page with stand-in account data.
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
  'context/AuthContext': `export const useAuthContext = () => ({ userId: 'u', isSignedIn: true, user: null });`,
  'context/CreditContext': `export const useCredits = () => ({ credits: 0, subscriptionTier: globalThis.tier, refetch() {} });`,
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
      export { PricingPage } from './components/PricingPage';
    `,
  },
  bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'error', jsx: 'automatic',
  define: { 'import.meta.env': '{}' },
  banner: { js: `import { createRequire } from 'node:module'; const require = createRequire(${JSON.stringify(pathToFileURL(createRequire(join(process.cwd(), 'package.json')).resolve('react')).href)});` },
  plugins: [{
    name: 'stubs',
    setup(b) {
      for (const [name, contents] of Object.entries(stubs)) {
        b.onResolve({ filter: new RegExp(`${name}$`) }, () => ({ path: name, namespace: 'stub' }));
        b.onLoad({ filter: new RegExp(`^${name}$`), namespace: 'stub' }, () => ({ contents }));
      }
    },
  }],
});
writeFileSync(join(work, 'page.mjs'), outputFiles[0].text);
const { createElement, renderToStaticMarkup, PricingPage } = await import(pathToFileURL(join(work, 'page.mjs')));
rmSync(work, { recursive: true, force: true });

const planButtons = (tier) => {
  globalThis.tier = tier;
  const html = renderToStaticMarkup(createElement(PricingPage, { onBack() {} }));
  return [...html.matchAll(/<button[^>]*class="([^"]*)"[^>]*>(Join [^<]+|Current Plan)<\/button>/g)]
    .map(([, classes, label]) => ({ label, classes: classes.split(/\s+/) }));
};

for (const tier of ['free', 'basic', 'plus', 'pro']) {
  const buttons = planButtons(tier);
  assert.equal(buttons.length, 3, `${tier}: three plan buttons`);
  assert.equal(buttons.filter((b) => b.label === 'Current Plan').length, tier === 'free' ? 0 : 1, `${tier}: the current plan is marked`);
  for (const { label, classes } of buttons) {
    const has = (name) => classes.includes(name);
    assert.ok(!(has('bg-white') && has('text-white')), `${tier} ${label}: white text on a white fill`);
    assert.ok(!has('bg-primary') || has('!text-slate-900'), `${tier} ${label}: white text on the brand green`);
    assert.ok(!has('text-slate-400') && has('disabled:!opacity-100'), `${tier} ${label}: the label is faded`);
  }
}
console.log('PASS plan buttons are readable');
