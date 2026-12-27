# DOX -- components/chat

**Chat Interface**

## Purpose

Main conversational AI interface where users interact with AI assistants.

## Ownership

- hooks/ -- Chat-specific hooks (useChatSendMessage)

## Local Contracts

- Messages flow through ChatInterface.tsx to ChatComposer.tsx
- Chat text runs on one of four providers (`ChatProvider`): Chutes, OpenRouter Free, own OpenRouter key, own Ollama key
- Own key selected with no key saved: show a notice and send nothing. Never use a platform key in its place
- Own key selected: any new helper that runs on a platform key must be gated by `services/platformUse.ts`, and the quick tools menu says what is off
- Non-Chutes replies go through `services/chatFallback.ts`: credits are charged once per message and refunded if no model answers
- Auth: Clerk-based user session
