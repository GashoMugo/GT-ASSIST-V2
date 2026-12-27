import React, { useState } from 'react';
import { Input, Label, Button } from './UI';
import type { ChatProvider } from '../types';
import { testOpenRouterKey } from '../services/openrouter';
import { getOpenRouterKey, setOpenRouterKey, maskOpenRouterKey } from '../services/openrouterKey';
import { testOllamaKey } from '../services/ollama';
import { getOllamaKey, setOllamaKey } from '../services/ollamaKey';

const PROVIDERS = {
  'openrouter-byok': { name: 'OpenRouter', hint: 'sk-or-v1-...', get: getOpenRouterKey, set: setOpenRouterKey, test: testOpenRouterKey },
  'ollama-byok': { name: 'Ollama', hint: 'Paste your Ollama key', get: getOllamaKey, set: setOllamaKey, test: testOllamaKey },
};

type OwnProvider = keyof typeof PROVIDERS;

/** Key box for one provider. Keyed by provider so its state never carries over. */
const KeyBox: React.FC<{ provider: OwnProvider; onRemoved: () => void }> = ({ provider, onRemoved }) => {
  const { name, hint, get, set, test } = PROVIDERS[provider];
  const [key, setKey] = useState(() => get());
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inputId = `${provider}-key`;

  const save = (value: string) => {
    setKey(value);
    set(value); // this browser only
    setStatus(null);
  };

  const check = async () => {
    setBusy(true);
    const result = await test(key);
    setStatus(result.message);
    setBusy(false);
  };

  return (
    <div className="space-y-2">
      <Label htmlFor={inputId}>{name} API Key</Label>
      <Input
        id={inputId}
        type="password"
        value={key}
        onChange={(e) => save(e.target.value)}
        placeholder={hint}
        autoComplete="off"
        spellCheck={false}
      />
      <div className="flex items-center gap-2 flex-wrap">
        <Button type="button" size="sm" variant="secondary" onClick={check} disabled={!key.trim() || busy}>
          {busy ? 'Testing…' : 'Test'}
        </Button>
        <Button type="button" size="sm" variant="destructive" onClick={() => { save(''); onRemoved(); }} disabled={!key}>
          Remove
        </Button>
        {key && <span className="text-xs text-gray-600 dark:text-gray-300">Stored on this device: {maskOpenRouterKey(key)}</span>}
      </div>
      <p role="status" className="text-xs font-bold text-gray-800 dark:text-gray-100">{status}</p>
      {!key && (
        <p className="text-xs text-amber-700 dark:text-amber-300">
          No key saved yet. Chat will ask for one before it sends anything.
        </p>
      )}
    </div>
  );
};

const Out: React.FC<{ to: string }> = ({ to }) => (
  <a href={`https://${to}`} target="_blank" rel="noopener noreferrer" className="font-semibold underline text-teal-700 dark:text-primary break-all">
    {to}
  </a>
);

export const OwnKeySettings: React.FC<{ provider: ChatProvider; onRemoved: () => void }> = ({ provider, onRemoved }) => {
  const own = provider === 'openrouter-byok' || provider === 'ollama-byok' ? provider : null;
  return (
    <div className="space-y-3 p-3 rounded-xl bg-gray-50/50 dark:bg-white/5 border border-gray-200 dark:border-white/10">
      {own && <KeyBox key={own} provider={own} onRemoved={onRemoved} />}
      <p className="text-xs text-gray-700 dark:text-gray-200">
        Free AI services may keep what you type and learn from it, so do not type private or personal details.
      </p>
      <details className="text-xs text-gray-700 dark:text-gray-200" open={own !== null && !PROVIDERS[own].get()}>
        <summary className="cursor-pointer py-1 text-sm font-bold text-gray-900 dark:text-white">How to get a free key</summary>
        <div className="space-y-4 pt-2 leading-relaxed">
          <p>Your key stays in this browser. It goes only with your own messages, through our server to that company, and we do not save it.</p>
          <div>
            <h4 className="font-bold text-gray-900 dark:text-white">OpenRouter: has free models</h4>
            <ol className="list-decimal pl-5 pt-1 space-y-1">
              <li>Open <Out to="openrouter.ai/settings/keys" /> and sign in.</li>
              <li>Create a key and copy it.</li>
              <li>Open <Out to="openrouter.ai/settings/privacy" /> and allow free models that may train on your data. Free models will not answer without this.</li>
              <li>Above, choose “OpenRouter, my own key”, paste the key and press Test.</li>
              <li>Press Save Changes.</li>
            </ol>
            <p className="pt-1">Cost: free models cost nothing. A free account gets 20 requests a minute and 50 a day. Buying $10 of credit once raises this to 1,000 a day.</p>
          </div>
          <div>
            <h4 className="font-bold text-gray-900 dark:text-white">Ollama: needs a little credit</h4>
            <ol className="list-decimal pl-5 pt-1 space-y-1">
              <li>Open <Out to="ollama.com/settings/keys" /> and sign in.</li>
              <li>Create a key and copy it.</li>
              <li>Add a little credit in your <Out to="ollama.com/settings" />. Ollama has no free cloud models.</li>
              <li>Above, choose “Ollama, my own key”, paste the key and press Test.</li>
              <li>Press Save Changes.</li>
            </ol>
            <p className="pt-1">Cost: the key is free to make, but answers use credit. The model gemma4:31b costs $0.14 per million tokens in and $0.40 out. Ollama says it does not log or train on what you type.</p>
          </div>
          <p>To remove a key, press Remove here. To stop it working anywhere, also delete it on the page where you made it.</p>
        </div>
      </details>
    </div>
  );
};
