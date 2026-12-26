# DOX -- components/chat

**Chat Interface**

## Purpose

Main conversational AI interface where users interact with AI assistants.

## Ownership

- hooks/ -- Chat-specific hooks (useChatSendMessage)

## Local Contracts

- Messages flow through ChatInterface.tsx to ChatComposer.tsx
- AI responses via Chutes API (llm.chutes.ai/v1/chat/completions)
- Auth: Clerk-based user session
- The server charges each message and may refuse it. Retry and Edit pass `replaceFrom`, and old messages are deleted only once an answer arrives
- A partial answer is saved once, to its own chat, on Stop or a lost connection (not on a refusal), unless it would replace an existing answer
