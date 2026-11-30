import { MessagingAttachmentError, MessagingConnectionError } from '../../ports/messaging.ts';

export const matrixMediaMaxBytes = 20 * 1024 * 1024;

export class MatrixRequestError extends MessagingConnectionError {
  readonly status: number;
  readonly errcode?: string;
  constructor(status: number, path: string, errcode: string | undefined, reason: string) {
    super(
      'The Matrix homeserver refused ' +
        path +
        ' (' +
        status +
        (errcode ? ' ' + errcode : '') +
        '): ' +
        reason,
    );
    this.status = status;
    if (errcode) this.errcode = errcode;
  }
}

export function matrixHomeserver(raw: string) {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new MessagingConnectionError('The Matrix homeserver URL is invalid.');
  }
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:'))
    throw new MessagingConnectionError('The Matrix homeserver URL must use https.');
  if (url.username || url.password || url.search || url.hash)
    throw new MessagingConnectionError('The Matrix homeserver URL must be a bare origin.');
  return url.origin + url.pathname.split('/').filter(Boolean).map((part) => '/' + part).join('');
}

export function matrixRoomId(value: string) {
  if (!value.startsWith('!')) return false;
  const body = value.slice(1);
  const split = body.indexOf(':');
  if (split < 1 || split === body.length - 1) return false;
  return !/\s/.test(value);
}

export function matrixUserId(value: string) {
  if (!value.startsWith('@')) return false;
  const body = value.slice(1);
  const split = body.indexOf(':');
  if (split < 1 || split === body.length - 1) return false;
  return !/\s/.test(value);
}

export function matrixMediaUrl(homeserver: string, mxc: string) {
  const prefix = 'mxc://';
  if (!mxc.startsWith(prefix)) throw new Error('The Matrix file address is invalid.');
  const rest = mxc.slice(prefix.length);
  const split = rest.indexOf('/');
  if (split < 1 || split === rest.length - 1) throw new Error('The Matrix file address is invalid.');
  const server = rest.slice(0, split);
  const media = rest.slice(split + 1);
  if (/[?#\s]/.test(media) || /[\s]/.test(server))
    throw new Error('The Matrix file address is invalid.');
  return (
    homeserver +
    '/_matrix/client/v1/media/download/' +
    encodeURIComponent(server) +
    '/' +
    encodeURIComponent(media)
  );
}

export interface MatrixSyncEvent {
  type: string;
  room_id?: string;
  sender?: string;
  event_id?: string;
  redacts?: string;
  origin_server_ts?: number;
  content?: Record<string, unknown>;
}

export interface MatrixSyncResponse {
  next_batch: string;
  rooms?: {
    join?: Record<
      string,
      { timeline?: { events?: MatrixSyncEvent[]; limited?: boolean; prev_batch?: string } }
    >;
    invite?: Record<string, unknown>;
  };
}

function jsonObject(text: string) {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function createMatrixApi(options: {
  homeserver: string;
  accessToken: string;
  request?: typeof fetch;
}) {
  const request = options.request ?? fetch;
  let transaction = 0;
  const txn = () => 'nod-' + Date.now().toString(36) + '-' + (transaction++).toString(36);
  const redactToken = (value: string) => {
    const token = options.accessToken;
    if (!token) return value;
    return value.split(token).join('[redacted]').split(encodeURIComponent(token)).join('[redacted]');
  };
  async function call(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const headers: Record<string, string> = { Authorization: 'Bearer ' + options.accessToken };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await request(options.homeserver + path, {
      method,
      headers,
      redirect: 'error',
      ...(signal ? { signal } : {}),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const parsed = jsonObject(await response.text().catch(() => ''));
      const errcode = typeof parsed.errcode === 'string' ? redactToken(parsed.errcode).slice(0, 64) : undefined;
      const reason = redactToken(
        typeof parsed.error === 'string' ? parsed.error.slice(0, 400) : response.statusText || 'request failed',
      ).slice(0, 200);
      throw new MatrixRequestError(response.status, path.split('?')[0]!, errcode, reason);
    }
    if (response.status === 204) return undefined;
    return response.json();
  }
  const rooms = '/_matrix/client/v3/rooms/';
  return {
    async join(roomId: string, signal?: AbortSignal) {
      await call('POST', rooms + encodeURIComponent(roomId) + '/join', {}, signal);
    },
    async whoami(signal?: AbortSignal) {
      const answer = (await call('GET', '/_matrix/client/v3/account/whoami', undefined, signal)) as { user_id?: unknown };
      return typeof answer.user_id === 'string' ? answer.user_id : undefined;
    },
    async sync(input: { since?: string; timeoutMs: number; signal?: AbortSignal }) {
      const query = new URLSearchParams({ timeout: String(input.timeoutMs) });
      if (input.since) query.set('since', input.since);
      query.set('filter', JSON.stringify({ room: { timeline: { limit: 25 } } }));
      const answer = (await call(
        'GET',
        '/_matrix/client/v3/sync?' + query.toString(),
        undefined,
        input.signal,
      )) as MatrixSyncResponse;
      if (typeof answer.next_batch !== 'string')
        throw new MessagingConnectionError('The Matrix sync answer is invalid.');
      return answer;
    },
    async messages(roomId: string, from: string, limit: number, signal?: AbortSignal) {
      const query = new URLSearchParams({ from, dir: 'b', limit: String(limit) });
      return (await call(
        'GET',
        rooms + encodeURIComponent(roomId) + '/messages?' + query.toString(),
        undefined,
        signal,
      )) as { chunk?: MatrixSyncEvent[]; end?: string };
    },
    async send(
      roomId: string,
      type: string,
      content: Record<string, unknown>,
      signal?: AbortSignal,
    ) {
      const answer = (await call(
        'PUT',
        rooms + encodeURIComponent(roomId) + '/send/' + encodeURIComponent(type) + '/' + txn(),
        content,
        signal,
      )) as { event_id?: unknown };
      if (typeof answer.event_id !== 'string')
        throw new MessagingConnectionError('The Matrix homeserver did not return an event id.');
      return answer.event_id;
    },
    react(roomId: string, eventId: string, key: string) {
      return this.send(roomId, 'm.reaction', {
        'm.relates_to': { rel_type: 'm.annotation', event_id: eventId, key },
      });
    },
    redact(roomId: string, eventId: string) {
      return call('PUT', rooms + encodeURIComponent(roomId) + '/redact/' + encodeURIComponent(eventId) + '/' + txn(), {});
    },
    typing(roomId: string, userId: string, typing: boolean) {
      return call('PUT', rooms + encodeURIComponent(roomId) + '/typing/' + encodeURIComponent(userId), {
        typing,
        timeout: typing ? 20000 : 0,
      });
    },
    async download(mxc: string, signal?: AbortSignal) {
      const url = matrixMediaUrl(options.homeserver, mxc);
      const response = await request(url, {
        headers: { Authorization: 'Bearer ' + options.accessToken },
        redirect: 'follow',
        ...(signal ? { signal } : {}),
      });
      if (!response.ok)
        throw new MatrixRequestError(response.status, 'media download', undefined, response.statusText || 'request failed');
      if (new URL(response.url).origin !== new URL(options.homeserver).origin)
        throw new Error('The Matrix file address is invalid.');
      if (!response.body) throw new Error('The Matrix file is unavailable.');
      const chunks: Uint8Array[] = [];
      let size = 0;
      const reader = response.body.getReader();
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          size += next.value.length;
          if (size > matrixMediaMaxBytes) throw new MessagingAttachmentError(matrixMediaMaxBytes);
          chunks.push(next.value);
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      return Buffer.concat(chunks, size);
    },
  };
}
