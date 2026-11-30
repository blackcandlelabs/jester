import type { Pool } from 'pg';
import { MessagingConnectionError } from '../../ports/messaging.ts';
import type { ChannelLinkStatus } from '../../shared/contracts.ts';
import type {
  InboundMessage,
  InboundReaction,
  MessagingChannel,
  MessagingTransport,
} from '../../ports/messaging.ts';
import { createMatrixApi, matrixHomeserver, matrixRoomId, matrixUserId, MatrixRequestError } from './api.ts';
import type { MatrixSyncEvent } from './api.ts';
import { matrixAttachments, matrixRelation, matrixText } from './content.ts';
import { errorCode } from '../../shared/error-code.ts';

export interface MatrixCursor {
  read(): Promise<string | undefined>;
  write(nextBatch: string): Promise<void>;
}

export function createMatrixCursor(pool: Pool, ownerId: string, accountId: string): MatrixCursor {
  let ready: Promise<void> | undefined;
  const table = () => {
    ready ??= pool
      .query(
        'CREATE TABLE IF NOT EXISTS matrix_sync_cursors(owner_id text NOT NULL,account_id text NOT NULL,next_batch text NOT NULL,updated_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(owner_id,account_id))',
      )
      .then(
        () => undefined,
        (cause) => {
          ready = undefined;
          throw cause;
        },
      );
    return ready;
  };
  const scope = [ownerId, accountId];
  return {
    async read() {
      await table();
      const result = await pool.query<{ next_batch: string }>(
        'SELECT next_batch FROM matrix_sync_cursors WHERE owner_id=$1 AND account_id=$2',
        scope,
      );
      return result.rows[0]?.next_batch;
    },
    async write(nextBatch) {
      await table();
      await pool.query(
        'INSERT INTO matrix_sync_cursors(owner_id,account_id,next_batch) VALUES($1,$2,$3) ON CONFLICT(owner_id,account_id) DO UPDATE SET next_batch=EXCLUDED.next_batch,updated_at=now()',
        [...scope, nextBatch],
      );
    },
  };
}

const syncTimeoutMs = 30000;
const messageLimit = 16000;
const syncBackoffMs = 5000;
const pendingLimit = 100;
const backfillLimit = 100;
const backfillPages = 20;

export function createMatrixTransport(options: {
  homeserver: string;
  accessToken: string;
  userId: string;
  rooms: string[];
  allowedSenderIds?: string[];
  cursor: MatrixCursor;
  request?: typeof fetch;
}): MessagingTransport {
  const homeserver = matrixHomeserver(options.homeserver);
  const api = createMatrixApi({
    homeserver,
    accessToken: options.accessToken,
    ...(options.request ? { request: options.request } : {}),
  });
  const rooms = options.rooms.filter((room) => matrixRoomId(room));
  const allowed = new Set(rooms);
  const reactions = new Map<string, Map<string, string>>();
  const inboundReactions = new Map<string, { messageId: string; senderId: string }>();
  const redactedReactions = new Set<string>();
  const pending: Array<{ nextBatch: string; events: Array<{ roomId: string; event: MatrixSyncEvent }> }> = [];
  let fetched: Promise<void> | undefined;
  let fetchFailure: MessagingConnectionError | undefined;
  let inputListener: (() => void) | undefined;
  const lifetime = new AbortController();
  let closed = false;
  let polling = false;
  let since: string | undefined;
  const user = matrixUserId(options.userId) ? options.userId : undefined;
  const channel: MessagingChannel = {
    id: 'matrix',
    status: rooms.length && user ? 'configured' : 'setup_required',
    missing: rooms.length && user ? [] : [rooms.length ? 'MATRIX_USER_ID' : 'MATRIX_ROOM_IDS'],
    accountId: options.userId,
    allowedSenderIds: (options.allowedSenderIds ?? []).filter((id) => matrixUserId(id)),
    supportsAttachments: true,
    presenceMs: 20000,
  };
  const seen = new Set<string>();
  const remember = (id: string) => {
    if (seen.has(id)) return false;
    seen.add(id);
    const oldest = seen.values().next().value;
    if (seen.size > 500 && oldest) seen.delete(oldest);
    return true;
  };
  const forgetReaction = (eventId: string) => {
    inboundReactions.delete(eventId);
    redactedReactions.add(eventId);
    const oldest = redactedReactions.values().next().value;
    if (redactedReactions.size > 500 && oldest) redactedReactions.delete(oldest);
    for (const [messageId, sent] of reactions)
      for (const [key, id] of sent)
        if (id === eventId) {
          sent.delete(key);
          if (!sent.size) reactions.delete(messageId);
        }
  };

  function pause(ms: number) {
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        lifetime.signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      lifetime.signal.addEventListener('abort', done, { once: true });
    });
  }

  function matrixSyncFailure(cause: unknown): MessagingConnectionError {
    if (cause instanceof MessagingConnectionError) return cause;
    const code = errorCode(cause);
    return new MessagingConnectionError(
      'The Matrix sync failed' + (code ? ` (${code})` : '') + '.',
      { cause },
    );
  }

  async function backfill(roomId: string, prevBatch: string | undefined): Promise<MatrixSyncEvent[]> {
    const events: MatrixSyncEvent[] = [];
    let from = prevBatch;
    for (let page = 0; page < backfillPages && from && !closed; page++) {
      const answer = await api.messages(roomId, from, backfillLimit, lifetime.signal);
      const chunk = answer.chunk ?? [];
      let boundary = chunk.length;
      for (let index = 0; index < chunk.length; index++) {
        const eventId = chunk[index]?.event_id;
        if (eventId && seen.has(eventId)) {
          boundary = index;
          break;
        }
      }
      events.unshift(...chunk.slice(0, boundary).reverse());
      if (boundary < chunk.length) break;
      if (!answer.end || answer.end === from || !chunk.length) break;
      from = answer.end;
    }
    return events;
  }

  async function fetchUpdates() {
    while (!closed) {
      if (pending.length >= pendingLimit) {
        await pause(syncBackoffMs);
        continue;
      }
      try {
        if (since === undefined) since = await options.cursor.read();
        if (since === undefined) {
          const baseline = await api.sync({ timeoutMs: 0, signal: lifetime.signal });
          for (const roomId of Object.keys(baseline.rooms?.invite ?? {}))
            if (allowed.has(roomId)) await api.join(roomId);
          for (const roomId of Object.keys(baseline.rooms?.join ?? {})) {
            if (!allowed.has(roomId)) continue;
            for (const event of baseline.rooms?.join?.[roomId]?.timeline?.events ?? [])
              if (event.event_id) remember(event.event_id);
          }
          since = baseline.next_batch;
          await options.cursor.write(since);
          continue;
        }
        const answer = await api.sync({ since, timeoutMs: syncTimeoutMs, signal: lifetime.signal });
        for (const roomId of Object.keys(answer.rooms?.invite ?? {}))
          if (allowed.has(roomId)) await api.join(roomId);
        const events: Array<{ roomId: string; event: MatrixSyncEvent }> = [];
        for (const [roomId, room] of Object.entries(answer.rooms?.join ?? {})) {
          if (!allowed.has(roomId)) continue;
          const timeline = room.timeline;
          const recovered = timeline?.limited ? await backfill(roomId, timeline?.prev_batch) : [];
          for (const event of [...recovered, ...(timeline?.events ?? [])]) events.push({ roomId, event });
        }
        since = answer.next_batch;
        pending.push({ nextBatch: answer.next_batch, events });
        if (events.length) inputListener?.();
      } catch (cause) {
        if (closed) return;
        fetchFailure = matrixSyncFailure(cause);
        inputListener?.();
        await pause(syncBackoffMs);
      }
    }
  }

  return {
    channels: [channel],
    onInput(listener) {
      inputListener = listener;
    },
    async receive() {
      return { status: 404, body: { error: 'Matrix does not use webhooks.' } };
    },
    async poll(accept, _pair, react) {
      if (closed || polling) return;
      polling = true;
      try {
        fetched ??= fetchUpdates();
        if (fetchFailure) {
          const failure = fetchFailure;
          fetchFailure = undefined;
          throw failure;
        }
        while (pending.length && !closed) {
          const batch = pending[0]!;
          for (const { roomId, event } of batch.events) {
            const eventId = event.event_id;
            if (!eventId || !event.sender) continue;
            if (seen.has(eventId)) continue;
            const content = event.content ?? {};
            if (event.type === 'm.room.redaction') {
              const target =
                typeof event.redacts === 'string'
                  ? event.redacts
                  : typeof content.redacts === 'string'
                    ? content.redacts
                    : undefined;
              const removed = target ? inboundReactions.get(target) : undefined;
              if (target) forgetReaction(target);
              if (removed)
                await react?.({
                  channelId: 'matrix',
                  accountId: options.userId,
                  senderId: removed.senderId,
                  messageId: removed.messageId,
                  reaction: null,
                });
              remember(eventId);
              continue;
            }
            if (event.type === 'm.reaction') {
              if (redactedReactions.has(eventId)) {
                remember(eventId);
                continue;
              }
              const relation = matrixRelation(content);
              if (relation?.eventId) {
                inboundReactions.set(eventId, {
                  messageId: relation.eventId,
                  senderId: event.sender,
                });
                const oldest = inboundReactions.keys().next().value;
                if (inboundReactions.size > 500 && oldest) inboundReactions.delete(oldest);
                await react?.({
                  channelId: 'matrix',
                  accountId: options.userId,
                  senderId: event.sender,
                  messageId: relation.eventId,
                  reaction: relation.key ?? null,
                });
              }
              remember(eventId);
              continue;
            }
            if (event.type !== 'm.room.message' || event.sender === user) {
              remember(eventId);
              continue;
            }
            const relation = matrixRelation(content);
            if (relation?.relType === 'm.replace') {
              remember(eventId);
              continue;
            }
            const text = matrixText(content);
            const attachments = matrixAttachments(content, (mxc, signal) => api.download(mxc, signal));
            if (!text && !attachments.length) {
              remember(eventId);
              continue;
            }
            await accept({
              channelId: 'matrix',
              accountId: options.userId,
              senderId: event.sender,
              messageId: event.event_id,
              threadId: roomId,
              text,
              ...(attachments.length ? { attachments } : {}),
              ...(relation?.replyToEventId ? { replyToMessageId: relation.replyToEventId } : {}),
              sentAt: new Date(event.origin_server_ts ?? Date.now()),
            });
            remember(eventId);
          }
          since = batch.nextBatch;
          await options.cursor.write(since);
          pending.shift();
        }
      } catch (cause) {
        throw matrixSyncFailure(cause);
      } finally {
        polling = false;
      }
    },
    async post(input) {
      if (!allowed.has(input.threadId))
        throw new MessagingConnectionError('The Matrix room is not configured.');
      const files = input.attachments ?? [];
      const failure = files.length
        ? await input.attachmentFailure?.(files.map((file) => ({ name: file.name })))
        : undefined;
      const text = failure ? input.text + '\n\n' + failure : input.text;
      const ids: string[] = [];
      for (const [index, part] of chunkText(text, messageLimit).entries()) {
        const content: Record<string, unknown> = { msgtype: 'm.text', body: part };
        if (index === 0 && input.replyToMessageId)
          content['m.relates_to'] = { 'm.in_reply_to': { event_id: input.replyToMessageId } };
        ids.push(await api.send(input.threadId, 'm.room.message', content));
      }
      const id = ids[ids.length - 1] ?? '';
      return ids.length > 1 ? { id, ids } : { id };
    },
    async react(input) {
      if (!allowed.has(input.threadId)) return 'unsupported';
      if (input.reaction === null) {
        const sent = reactions.get(input.messageId);
        if (!sent?.size) return 'unsupported';
        for (const eventId of sent.values()) await api.redact(input.threadId, eventId);
        reactions.delete(input.messageId);
        return 'sent';
      }
      const sent = reactions.get(input.messageId) ?? new Map<string, string>();
      sent.set(input.reaction, await api.react(input.threadId, input.messageId, input.reaction));
      reactions.set(input.messageId, sent);
      return 'sent';
    },
    async presence(input) {
      if (!user || !allowed.has(input.threadId)) return;
      await api.typing(input.threadId, user, Boolean(input.status));
    },
    async progress(input) {
      if (!allowed.has(input.threadId))
        throw new MessagingConnectionError('The Matrix room is not configured.');
      const quote = (status: string) =>
        input.text + '\n\n' + status.split('\n').map((line) => '> ' + line).join('\n');
      const text = input.status ? quote(input.status) : input.text;
      await api.send(input.threadId, 'm.room.message', {
        msgtype: 'm.text',
        body: '* ' + text,
        'm.new_content': { msgtype: 'm.text', body: text },
        'm.relates_to': { rel_type: 'm.replace', event_id: input.messageId },
      }, input.signal);
    },
    async close() {
      closed = true;
      lifetime.abort();
    },
  };
}

export function chunkText(text: string, limit = messageLimit) {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const slice = rest.slice(0, limit);
    const cut = slice.lastIndexOf('\n\n') > limit / 2 ? slice.lastIndexOf('\n\n') : limit;
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  return rest ? [...parts, rest] : parts;
}
