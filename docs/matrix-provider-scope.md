# Matrix as an in-tree channel provider - scope

Read from upstream main (n8n-io/nod, TypeScript/pnpm) at the time of writing. Every path below was verified in the tree. Re-verify the seam before starting: it moves.

## 1. Decision in one line

Add Matrix as a standalone MessagingTransport under src/providers/matrix/, driven by /sync long-polling - the same shape as the bespoke WhatsApp linked transport, not an app folder and not a @chat-adapter package.

- Not an app: apps are MCP/HTTP/CLI bindings only (src/apps/<id>/plugin.json, Agent Plugins 1.0.0). Channels are core code.
- Not a new @chat-adapter/matrix: the port is small and provider-agnostic, and src/providers/chat-sdk/whatsapp.ts already proves a hand-rolled transport composes with the chat-sdk one via combineMessagingTransports. In-tree avoids publishing a package against npm.

## 2. The seam as it exists

- Port: src/ports/messaging.ts - MessagingTransport with channels, poll, receive, post, react, presence, progress, link, pairing, unlink, close.
- Provider id: src/shared/contracts.ts - type ChannelProvider = telegram or whatsapp.
- Composition (the only place providers are selected, per AGENTS.md): src/server/composition.ts - messaging / messagingSetup adapter, create(environment) returning a MessagingTransport, and combineMessagingTransports for the WhatsApp linked case.
- Settings ladder: src/server/channel-settings.ts - fields: Record<ChannelProvider, Set<string>>, managedConfigurationReady, providerSchema.
- Config ladder: src/providers/chat-sdk/index.ts - channelConfiguration() builds the per-provider missing list from env.
- Transports: createChatSdkTransport() (chat-sdk adapters), createWhatsAppLinkedTransport() (bespoke, baileys).
- Persistence: channel_settings(owner_id, provider text, enabled, ciphertext, summary jsonb, updated_at) - provider has no enum constraint, so no migration is needed for a third value. channel_inbox / channel_outbox are keyed by provider text too.
- Poll offsets: channel_poll_offsets(provider, account_id, next_offset bigint) - chat-sdk owned.
- UI: src/web/pages/channels.tsx carries a providers array with comingSoon support; per-provider forms live in src/web/components/*-setup.tsx; hook src/web/hooks/use-channel-settings.ts.
- Tests: tests/channels.test.ts, channel-delivery, channel-application, channel-stream-isolation. AGENTS.md: extend the existing file for an area, do not add one.

## 3. Behaviour mapping

- Inbound: poll() runs GET /sync?since=<token>&timeout=30000 and maps to InboundMessage - channelId matrix, accountId the bot MXID, senderId the full MXID, messageId event_id, threadId room_id, text body (m.text), attachments from m.image/m.file/m.audio via authenticated media download, sentAt from origin_server_ts.
- Recognition: m.reaction events map to InboundReaction. Matrix has no native buttons, so approvals and interactions ride on reactions to the bot message (or numbered replies).
- Outbound: PUT /rooms/{roomId}/send/m.room.message/{txnId} with a txnId derived from the outbox row id so a retry cannot double-send. Uploads go through /media/v3/upload then m.image / m.file events.
- progress(): m.replace edit of the progress event. react(): m.reaction. presence(): m.typing, optional.
- Pairing: DM a one-time code to the bot and hand it back through poll()'s pair callback as a ChannelPairingRequest, mirroring telegramPairing().
- Sync token: an opaque string, so it cannot live in channel_poll_offsets.next_offset (bigint). The provider owns matrix_sync_tokens(owner_id, account_id, since text) - the chat-sdk transport creates its own DDL too.

## 4. Files to touch

1. src/shared/contracts.ts - widen ChannelProvider; the compiler then lists the rest.
2. src/ports/channel-settings.ts - MXID and homeserver regexes beside telegramUserId / telegramSecret.
3. src/providers/matrix/index.ts - the transport.
4. src/providers/matrix/schema.ts - strict bounded zod schemas for sync and message events, in the style of telegram.ts.
5. src/providers/matrix/content.ts - attachment mapping and Markdown to Matrix HTML subset (format.ts is chat-sdk specific).
6. src/providers/matrix/settings.ts - ChannelSetupVerifier: https-only homeserver, /account/whoami to prove the token, allowed user ids, room allowlist, register/unregister.
7. src/server/composition.ts - construct when MATRIX_ENABLED and wire into messagingSetup.create for the managed path.
8. src/server/channel-settings.ts - fields allowlist, providerSchema, managed ready check, connection observation.
9. src/server/analytics.ts and src/server/thread.ts - source unions that name telegram and whatsapp.
10. src/web/pages/channels.tsx, src/web/components/matrix-setup.tsx, public/logos/matrix.svg, src/web/hooks/use-channel-settings.ts.
11. tests/channels.test.ts (add a delivery assertion if the outbox path is exercised).

## 5. Config surface

MATRIX_ENABLED, MATRIX_HOMESERVER_URL, MATRIX_ACCESS_TOKEN, MATRIX_ALLOWED_USER_IDS (comma list of MXIDs), MATRIX_ROOM_IDS (optional allowlist), MATRIX_MODE=polling. Token is sealed in channel_settings ciphertext on the managed path like the others.

## 6. Non-goals for v1

- E2EE (Olm/Megolm). Needs a crypto stack (matrix-js-sdk plus olm/wasm). v1 speaks to unencrypted rooms only, and the docs page says so. Encrypted rooms are their own PR.
- Multi-homeserver or multi-account, spaces, server-side threads beyond m.thread reply fallback, moderation, thumbnails and media variants.
- Appservice registration: it needs homeserver admin config. v1 is a bot user plus access token.

## 7. Test plan

- Unit: sync batch to InboundMessage (edits, reactions, redactions, non-text, attachment size cap), post txn idempotency, cursor persistence, pairing code, verifier rejects a non-https homeserver.
- No live homeserver and no real recipient in tests (AGENTS.md). Check in one captured sync fixture.
- Gates: pnpm test (tsx --test tests/*.test.ts), pnpm typecheck, pnpm lint (runs scripts/check-architecture.mjs), pnpm format:check.

## 8. Upstream shape

One PR: provider, settings, UI, tests, docs page. Commits split by concern - transport, verifier/settings, UI, tests, docs - so review stays tractable. Keep vendor SDKs out of src/server and provider selection in composition.ts, which is the repo s own architecture rule.

## 9. Effort

About 1,200 to 1,600 lines across roughly 12 files, 3 to 5 focused days. The sync and attachment edge cases are the bulk of it; the ladder wiring is mechanical once ChannelProvider is widened.

## 10. Open questions

- Room allowlist or DM-only: accept any room the bot is invited to, or require MATRIX_ROOM_IDS? An allowlist matches how the other providers gate senders.
- Do we want typing and presence at all, or is quiet operation preferable?
- Which homeserver does prod use - our existing Synapse, or a dedicated bot account on it?

