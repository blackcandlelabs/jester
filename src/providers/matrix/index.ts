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
import { matrixAttachments, matrixRelation, matrixText } from './content.ts';

export interface MatrixCursor {
  read(): Promise<string | undefined>;
  write(nextBatch: string): Promise<void>;
}

export function createMatrixCursor(pool: Pool, accountId: string): MatrixCursor {
  let ready: Promise<void> | undefined;
  const table = () => {
    ready ??= pool
      .query(
        'CREATE TABLE IF NOT EXISTS matrix_sync_cursors(account_id text PRIMARY KEY,next_batch text NOT NULL,updated_at timestamptz NOT NULL DEFAULT now())',
      )
      .then(() => undefined);
    return ready;
  };
  return {
    async read() {
      await table();
      const result = await pool.query<{ next_batch: string }>(
        'SELECT next_batch FROM matrix_sync_cursors WHERE account_id=$1',
        [accountId],
      );
      return result.rows[0]?.next_batch;
    },
    async write(nextBatch) {
      await table();
      await pool.query(
        'INSERT INTO matrix_sync_cursors(account_id,next_batch) VALUES($1,$2) ON CONFLICT(account_id) DO UPDATE SET next_batch=EXCLUDED.next_batch,updated_at=now()',
        [accountId, nextBatch],
      );
    },
  };
}

const syncTimeoutMs = 30000;
const messageLimit = 16000;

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
  const roomsAny = rooms.length === 0;
  const allowed = new Set(rooms);
  const senders = new Set((options.allowedSenderIds ?? []).filter((id) => matrixUserId(id)));
  const reactions = new Map<string, string>();
  const lifetime = new AbortController();
  let closed = false;
  let polling = false;
  let since: string | undefined;
  const user = matrixUserId(options.userId) ? options.userId : undefined;
  const ready = Boolean(user) && senders.size > 0;
  const channel: MessagingChannel = {
    id: 'matrix',
    status: ready ? 'configured' : 'setup_required',
    missing: ready ? [] : [!user ? 'MATRIX_USER_ID' : 'MATRIX_ALLOWED_USER_IDS'],
    accountId: options.userId,
    allowedSenderIds: [...senders],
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
  return {
    channels: [channel],
    async receive() {
      return { status: 404, body: { error: 'Matrix does not use webhooks.' } };
    },
    async poll(accept, _pair, react) {
      if (closed || polling) return;
      polling = true;
      try {
        if (since === undefined) since = await options.cursor.read();
        if (since === undefined) {
          const baseline = await api.sync({ timeoutMs: 0, signal: lifetime.signal });
          since = baseline.next_batch;
          await options.cursor.write(since);
          return;
        }
        const answer = await api.sync({ since, timeoutMs: syncTimeoutMs, signal: lifetime.signal });
        if (!senders.size) return;
        for (const [roomId, invite] of Object.entries(answer.rooms?.invite ?? {})) {
          const inviter = (invite.invite_state?.events ?? []).find(
            (event) => event.type === 'm.room.member' && event.content?.['membership'] === 'invite',
          )?.sender;
          if (!inviter || !senders.has(inviter) || !matrixRoomId(roomId)) continue;
          await api.join(roomId);
          allowed.add(roomId);
        }
        for (const [roomId, room] of Object.entries(answer.rooms?.join ?? {})) {
          if (!roomsAny && !allowed.has(roomId)) continue;
          for (const event of room.timeline?.events ?? []) {
            if (!event.event_id || !event.sender || !remember(event.event_id)) continue;
            if (!senders.has(event.sender)) continue;
            const content = event.content ?? {};
            if (event.type === 'm.reaction') {
              const relation = matrixRelation(content);
              if (relation?.eventId)
                await react?.({
                  channelId: 'matrix',
                  accountId: options.userId,
                  senderId: event.sender,
                  messageId: relation.eventId,
                  reaction: relation.key ?? null,
                });
              continue;
            }
            if (event.type !== 'm.room.message' || event.sender === user) continue;
            const relation = matrixRelation(content);
            if (relation?.relType === 'm.replace') continue;
            const text = matrixText(content);
            const attachments = matrixAttachments(content, (mxc, signal) => api.download(mxc, signal));
            if (!text && !attachments.length) continue;
            await accept({
              channelId: 'matrix',
              accountId: options.userId,
              senderId: event.sender,
              messageId: event.event_id,
              threadId: roomId,
              text,
              ...(attachments.length ? { attachments } : {}),
              ...(relation?.relType === 'm.in_reply_to' && relation.eventId
                ? { replyToMessageId: relation.eventId }
                : {}),
              sentAt: new Date(event.origin_server_ts ?? Date.now()),
            });
          }
        }
        since = answer.next_batch;
        await options.cursor.write(since);
      } catch (cause) {
        if (cause instanceof MessagingConnectionError) throw cause;
        throw new MessagingConnectionError('The Matrix sync failed.');
      } finally {
        polling = false;
      }
    },
    async post(input) {
      if (!matrixRoomId(input.threadId))
        throw new MessagingConnectionError('The Matrix room is not configured.');
      const files = input.attachments ?? [];
      const failure = files.length
        ? await input.attachmentFailure?.(files.map((file) => ({ name: file.name })))
        : undefined;
      const text = failure ? input.text + '\n\n' + failure : input.text;
      let id = '';
      for (const part of chunkText(text, messageLimit)) {
        id = await api.send(input.threadId, 'm.room.message', { msgtype: 'm.text', body: part });
      }
      return { id };
    },
    async react(input) {
      const key = input.messageId + ':' + (input.reaction ?? '');
      if (input.reaction === null) {
        const sent = reactions.get(key);
        if (!sent) return 'unsupported';
        await api.redact(input.threadId, sent);
        reactions.delete(key);
        return 'sent';
      }
      reactions.set(key, await api.react(input.threadId, input.messageId, input.reaction));
      return 'sent';
    },
    async presence(input) {
      if (!user) return;
      await api.typing(input.threadId, user, Boolean(input.status));
    },
    async progress(input) {
      if (!matrixRoomId(input.threadId))
        throw new MessagingConnectionError('The Matrix room is not configured.');
      await api.send(input.threadId, 'm.room.message', {
        msgtype: 'm.text',
        body: '* ' + input.text,
        'm.new_content': { msgtype: 'm.text', body: input.text },
        'm.relates_to': { rel_type: 'm.replace', event_id: input.messageId },
      });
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
