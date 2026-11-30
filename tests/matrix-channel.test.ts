import assert from 'node:assert/strict';
import test from 'node:test';
import { matrixHomeserver, matrixMediaUrl } from '../src/providers/matrix/api.ts';
import { createMatrixTransport, type MatrixCursor } from '../src/providers/matrix/index.ts';
import { matrixRelation } from '../src/providers/matrix/content.ts';
import { MessagingConnectionError } from '../src/ports/messaging.ts';

const room = '!ops:example.org';
const other = '!elsewhere:example.org';
const user = '@nod:example.org';
const sender = '@riley:example.org';
const homeserver = 'https://matrix.example.org';

function memoryCursor(value?: string): MatrixCursor {
  let current = value;
  return {
    async read() {
      return current;
    },
    async write(next) {
      current = next;
    },
  };
}

test('the homeserver and file addresses are constrained', () => {
  assert.equal(matrixHomeserver('https://matrix.example.org/'), homeserver);
  assert.throws(() => matrixHomeserver('http://matrix.example.org'));
  assert.throws(() => matrixHomeserver('https://user:pass@matrix.example.org'));
  assert.throws(() => matrixMediaUrl(homeserver, 'https://evil.example.org/file'));
  assert.equal(
    matrixMediaUrl(homeserver, 'mxc://example.org/abc123'),
    homeserver + '/_matrix/client/v1/media/download/example.org/abc123',
  );
});

test('a sync accepts allowlisted rooms and ignores our own events', async () => {
  const calls: { method: string; url: string; body?: unknown }[] = [];
  const event = (id: string, who: string, content: Record<string, unknown>) => ({
    type: 'm.room.message',
    event_id: id,
    sender: who,
    origin_server_ts: 1,
    content,
  });
  const request = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ method: init?.method ?? 'GET', url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.includes('/sync?'))
      return Response.json({
        next_batch: 'batch-2',
        rooms: {
          join: {
            [room]: {
              timeline: {
                events: [
                  event('$1', sender, { msgtype: 'm.text', body: 'hello' }),
                  event('$2', sender, {
                    msgtype: 'm.text',
                    body: '> <@x:y> quote\n\nreply text',
                    'm.relates_to': { 'm.in_reply_to': { event_id: '$1' } },
                  }),
                  event('$3', user, { msgtype: 'm.text', body: 'mine' }),
                  event('$4', sender, {
                    msgtype: 'm.text',
                    body: '* edited',
                    'm.new_content': { msgtype: 'm.text', body: 'edited' },
                    'm.relates_to': { rel_type: 'm.replace', event_id: '$1' },
                  }),
                ],
              },
            },
            [other]: {
              timeline: { events: [event('$9', sender, { msgtype: 'm.text', body: 'elsewhere' })] },
            },
          },
        },
      });
    return Response.json({ event_id: '$new' });
  };
  const accepted: { text: string; replyToMessageId?: string }[] = [];
  const transport = createMatrixTransport({
    homeserver,
    accessToken: 'access-token',
    userId: user,
    rooms: [room],
    cursor: memoryCursor('batch-1'),
    request: request as typeof fetch,
  });
  let arrived = () => {};
  const ready = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  transport.onInput?.(arrived);
  const accept = async (message: { text: string; replyToMessageId?: string }) => {
    accepted.push({ text: message.text, replyToMessageId: message.replyToMessageId });
  };
  await transport.poll?.(accept);
  await ready;
  await transport.poll?.(accept);
  assert.deepEqual(
    accepted.map((message) => message.text),
    ['hello', 'reply text'],
  );
  assert.equal(accepted[1]?.replyToMessageId, '$1');
  assert.equal(transport.channels[0]?.status, 'configured');
  const sync = calls.find((call) => call.url.includes('/sync?'));
  assert.ok(sync?.url.includes('since=batch-1'));
  await transport.close?.();
});

test('a reply carries the transaction id, typing and edits go out', async () => {
  const calls: { method: string; url: string; body?: Record<string, unknown> }[] = [];
  const request = async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      method: init?.method ?? 'GET',
      url: String(input),
      body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined,
    });
    return Response.json({ event_id: '$sent' });
  };
  const transport = createMatrixTransport({
    homeserver,
    accessToken: 'access-token',
    userId: user,
    rooms: [room],
    cursor: memoryCursor('batch-1'),
    request: request as typeof fetch,
  });
  const posted = await transport.post({
    channelId: 'matrix',
    accountId: user,
    threadId: room,
    text: 'hello there',
  });
  assert.equal(posted.id, '$sent');
  const send = calls.find((call) => call.url.includes('/send/m.room.message/'));
  assert.ok(send?.url.includes('rooms/' + encodeURIComponent(room) + '/send/'));
  assert.deepEqual(send?.body, { msgtype: 'm.text', body: 'hello there' });
  await transport.presence({ channelId: 'matrix', accountId: user, threadId: room, messageId: '$sent', status: 'typing' });
  const typing = calls.find((call) => call.url.includes('/typing/'));
  assert.deepEqual(typing?.body, { typing: true, timeout: 20000 });
  await transport.progress({ channelId: 'matrix', accountId: user, threadId: room, messageId: '$sent', text: 'done', status: null, signal: new AbortController().signal });
  const edit = calls.find((call) => JSON.stringify(call.body ?? {}).includes('m.replace'));
  assert.equal((edit?.body?.['m.relates_to'] as { rel_type?: string } | undefined)?.rel_type, 'm.replace');
});

test('a limited timeline is recovered before the cursor advances', async () => {
  const calls: string[] = [];
  const request = async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('/sync?'))
      return Response.json({
        next_batch: 'batch-3',
        rooms: {
          join: {
            [room]: {
              timeline: {
                limited: true,
                prev_batch: 'before-2',
                events: [
                  {
                    type: 'm.room.message',
                    event_id: '$5',
                    sender,
                    origin_server_ts: 5,
                    content: { msgtype: 'm.text', body: 'latest' },
                  },
                ],
              },
            },
          },
        },
      });
    if (url.includes('/messages?'))
      return Response.json({
        end: 'before-2',
        chunk: [
          {
            type: 'm.room.message',
            event_id: '$4',
            sender,
            origin_server_ts: 4,
            content: { msgtype: 'm.text', body: 'missed' },
          },
        ],
      });
    return Response.json({ event_id: '$x' });
  };
  const accepted: string[] = [];
  const cursor = memoryCursor('batch-2');
  const transport = createMatrixTransport({
    homeserver,
    accessToken: 'access-token',
    userId: user,
    rooms: [room],
    cursor,
    request: request as typeof fetch,
  });
  let arrived = () => {};
  const ready = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  transport.onInput?.(arrived);
  const accept = async (message: { text: string }) => {
    accepted.push(message.text);
  };
  await transport.poll?.(accept);
  await ready;
  await transport.poll?.(accept);
  await transport.close?.();
  assert.deepEqual(accepted, ['missed', 'latest']);
  assert.ok(calls.some((url) => url.includes('/messages?') && url.includes('dir=b')));
  assert.equal(await cursor.read(), 'batch-3');
});

test('a baseline marks the recovery boundary so skipped history is not accepted', async () => {
  const calls: string[] = [];
  let syncs = 0;
  const request = async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('/sync?')) {
      syncs += 1;
      if (syncs === 1)
        return Response.json({
          next_batch: 'batch-1',
          rooms: {
            join: {
              [room]: {
                timeline: {
                  events: [
                    {
                      type: 'm.room.message',
                      event_id: '$old',
                      sender,
                      origin_server_ts: 1,
                      content: { msgtype: 'm.text', body: 'old instruction' },
                    },
                  ],
                },
              },
            },
          },
        });
      return Response.json({
        next_batch: 'batch-2',
        rooms: {
          join: {
            [room]: {
              timeline: {
                limited: true,
                prev_batch: 'before-1',
                events: [
                  {
                    type: 'm.room.message',
                    event_id: '$new',
                    sender,
                    origin_server_ts: 2,
                    content: { msgtype: 'm.text', body: 'new instruction' },
                  },
                ],
              },
            },
          },
        },
      });
    }
    if (url.includes('/messages?'))
      return Response.json({
        end: 'before-1',
        chunk: [
          {
            type: 'm.room.message',
            event_id: '$old',
            sender,
            origin_server_ts: 1,
            content: { msgtype: 'm.text', body: 'old instruction' },
          },
        ],
      });
    return Response.json({ event_id: '$x' });
  };
  const accepted: string[] = [];
  const cursor = memoryCursor();
  const transport = createMatrixTransport({
    homeserver,
    accessToken: 'access-token',
    userId: user,
    rooms: [room],
    cursor,
    request: request as typeof fetch,
  });
  let arrived = () => {};
  const ready = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  transport.onInput?.(arrived);
  const accept = async (message: { text: string }) => {
    accepted.push(message.text);
  };
  await transport.poll?.(accept);
  await ready;
  await transport.poll?.(accept);
  await transport.close?.();
  assert.deepEqual(accepted, ['new instruction']);
  assert.ok(calls.some((url) => url.includes('/sync?') && url.includes('timeout=0')));
  assert.equal(await cursor.read(), 'batch-2');
});

test('a sync failure keeps the underlying cause', async () => {
  const failure = new TypeError('fetch failed');
  const request = async (input: string | URL | Request) => {
    if (String(input).includes('/sync?')) throw failure;
    return Response.json({ event_id: '$x' });
  };
  const transport = createMatrixTransport({
    homeserver,
    accessToken: 'access-token',
    userId: user,
    rooms: [room],
    cursor: memoryCursor('batch-1'),
    request: request as typeof fetch,
  });
  let failed = () => {};
  const ready = new Promise<void>((resolve) => {
    failed = resolve;
  });
  transport.onInput?.(failed);
  await transport.poll?.(async () => {});
  await ready;
  const attempt = transport.poll?.(async () => {}) ?? Promise.resolve();
  await assert.rejects(attempt, (error: Error) => {
    assert.ok(error instanceof MessagingConnectionError);
    assert.equal(error.cause, failure);
    assert.equal(error.message, 'The Matrix sync failed.');
    return true;
  });
  await transport.close?.();
});

test('a rejected request never repeats the access token in its error', async () => {
  const token = 'syt-secret-token';
  const request = async (input: string | URL | Request) => {
    if (String(input).includes('/sync?'))
      return new Response(JSON.stringify({ errcode: 'M_UNKNOWN', error: 'bad token ' + token }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    return Response.json({ event_id: '$x' });
  };
  const transport = createMatrixTransport({
    homeserver,
    accessToken: token,
    userId: user,
    rooms: [room],
    cursor: memoryCursor('batch-1'),
    request: request as typeof fetch,
  });
  let failed = () => {};
  const ready = new Promise<void>((resolve) => {
    failed = resolve;
  });
  transport.onInput?.(failed);
  await transport.poll?.(async () => {});
  await ready;
  const attempt = transport.poll?.(async () => {}) ?? Promise.resolve();
  await assert.rejects(attempt, (error: Error) => {
    assert.ok(!error.message.includes(token));
    assert.match(error.message, /The Matrix homeserver refused/);
    return true;
  });
  await transport.close?.();
});

test('every event id from a split message is returned', async () => {
  const request = async () => Response.json({ event_id: '$part' });
  const transport = createMatrixTransport({
    homeserver,
    accessToken: 'access-token',
    userId: user,
    rooms: [room],
    cursor: memoryCursor('batch-1'),
    request: request as typeof fetch,
  });
  const posted = await transport.post({
    channelId: 'matrix',
    accountId: user,
    threadId: room,
    text: 'x'.repeat(16001),
  });
  assert.equal(posted.ids?.length, 2);
  assert.equal(posted.id, '$part');
});

test('an outbound message cannot leave the configured rooms', async () => {
  const request = async () => Response.json({ event_id: '$x' });
  const transport = createMatrixTransport({
    homeserver,
    accessToken: 'access-token',
    userId: user,
    rooms: [room],
    cursor: memoryCursor('batch-1'),
    request: request as typeof fetch,
  });
  await assert.rejects(
    transport.post({ channelId: 'matrix', accountId: user, threadId: other, text: 'hello' }),
    /The Matrix room is not configured/,
  );
  assert.equal(
    await transport.react?.({
      channelId: 'matrix',
      accountId: user,
      threadId: other,
      messageId: '$m',
      reaction: 'yes',
    }),
    'unsupported',
  );
});

test('nested reply relations drive both targeting and quote stripping', () => {
  const reply = matrixRelation({ 'm.relates_to': { 'm.in_reply_to': { event_id: '$1' } } });
  assert.equal(reply?.replyToEventId, '$1');
  const legacy = matrixRelation({ 'm.relates_to': { rel_type: 'm.in_reply_to', event_id: '$2' } });
  assert.equal(legacy?.replyToEventId, '$2');
  const thread = matrixRelation({
    'm.relates_to': {
      rel_type: 'm.thread',
      event_id: '$root',
      'm.in_reply_to': { event_id: '$3' },
    },
  });
  assert.equal(thread?.relType, 'm.thread');
  assert.equal(thread?.replyToEventId, '$3');
  const annotation = matrixRelation({ 'm.relates_to': { rel_type: 'm.annotation', event_id: '$4', key: 'ok' } });
  assert.equal(annotation?.eventId, '$4');
});

test('a stored reaction is redacted when it is cleared', async () => {
  const calls: { method: string; url: string }[] = [];
  const request = async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ method: init?.method ?? 'GET', url: String(input) });
    return Response.json({ event_id: '$reaction' });
  };
  const transport = createMatrixTransport({
    homeserver,
    accessToken: 'access-token',
    userId: user,
    rooms: [room],
    cursor: memoryCursor('batch-1'),
    request: request as typeof fetch,
  });
  assert.equal(
    await transport.react?.({ channelId: 'matrix', accountId: user, threadId: room, messageId: '$m', reaction: 'ok' }),
    'sent',
  );
  assert.equal(
    await transport.react?.({ channelId: 'matrix', accountId: user, threadId: room, messageId: '$m', reaction: null }),
    'sent',
  );
  await transport.close?.();
  const redact = calls.find((call) => call.url.includes('/redact/'));
  assert.ok(redact?.url.includes(encodeURIComponent('$reaction')));
});
test('a recovered page is replayed in chronological order', async () => {
  const request = async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/sync?'))
      return Response.json({
        next_batch: 'batch-3',
        rooms: {
          join: {
            [room]: {
              timeline: {
                limited: true,
                prev_batch: 'before-2',
                events: [
                  {
                    type: 'm.room.message',
                    event_id: 'e5',
                    sender,
                    origin_server_ts: 5,
                    content: { msgtype: 'm.text', body: 'latest' },
                  },
                ],
              },
            },
          },
        },
      });
    if (url.includes('/messages?'))
      return Response.json({
        end: 'before-2',
        chunk: [
          {
            type: 'm.room.message',
            event_id: 'e4',
            sender,
            origin_server_ts: 4,
            content: { msgtype: 'm.text', body: 'missed' },
          },
          {
            type: 'm.room.message',
            event_id: 'e3',
            sender,
            origin_server_ts: 3,
            content: { msgtype: 'm.text', body: 'oldest' },
          },
        ],
      });
    return Response.json({ event_id: 'e9' });
  };
  const accepted: string[] = [];
  const transport = createMatrixTransport({
    homeserver,
    accessToken: 'access-token',
    userId: user,
    rooms: [room],
    cursor: memoryCursor('batch-2'),
    request: request as typeof fetch,
  });
  let arrived = () => {};
  const ready = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  transport.onInput?.(arrived);
  const accept = async (message: { text: string }) => {
    accepted.push(message.text);
  };
  await transport.poll?.(accept);
  await ready;
  await transport.poll?.(accept);
  await transport.close?.();
  assert.deepEqual(accepted, ['oldest', 'missed', 'latest']);
});


test('an event is retried after acceptance throws', async () => {
  const request = async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/sync?'))
      return Response.json({
        next_batch: 'batch-2',
        rooms: {
          join: {
            [room]: {
              timeline: {
                events: [
                  {
                    type: 'm.room.message',
                    event_id: 'e1',
                    sender,
                    origin_server_ts: 1,
                    content: { msgtype: 'm.text', body: 'hello' },
                  },
                ],
              },
            },
          },
        },
      });
    return Response.json({ event_id: 'e9' });
  };
  const cursor = memoryCursor('batch-1');
  const transport = createMatrixTransport({
    homeserver,
    accessToken: 'access-token',
    userId: user,
    rooms: [room],
    cursor,
    request: request as typeof fetch,
  });
  const accepted: string[] = [];
  let attempts = 0;
  const accept = async (message: { text: string }) => {
    attempts += 1;
    if (attempts === 1) throw new Error('the database is unavailable');
    accepted.push(message.text);
  };
  let arrived = () => {};
  const ready = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  transport.onInput?.(arrived);
  await transport.poll?.(accept);
  await ready;
  await assert.rejects(transport.poll?.(accept));
  assert.equal(await cursor.read(), 'batch-1');
  await transport.poll?.(accept);
  await transport.close?.();
  assert.deepEqual(accepted, ['hello']);
  assert.equal(attempts, 2);
});

test('a redacted inbound reaction is delivered as a removal, once', async () => {
  const request = async (input: string | URL | Request) => {
    if (String(input).includes('/sync?'))
      return Response.json({
        next_batch: 'batch-2',
        rooms: {
          join: {
            [room]: {
              timeline: {
                events: [
                  {
                    type: 'm.reaction',
                    event_id: '$r1',
                    sender,
                    origin_server_ts: 1,
                    content: {
                      'm.relates_to': { rel_type: 'm.annotation', event_id: '$sent', key: 'ok' },
                    },
                  },
                  {
                    type: 'm.room.redaction',
                    event_id: '$d1',
                    sender,
                    origin_server_ts: 2,
                    redacts: '$r1',
                    content: {},
                  },
                  {
                    type: 'm.reaction',
                    event_id: '$r1',
                    sender,
                    origin_server_ts: 1,
                    content: {
                      'm.relates_to': { rel_type: 'm.annotation', event_id: '$sent', key: 'ok' },
                    },
                  },
                ],
              },
            },
          },
        },
      });
    return Response.json({ event_id: '$new' });
  };
  const transport = createMatrixTransport({
    homeserver,
    accessToken: 'access-token',
    userId: user,
    rooms: [room],
    cursor: memoryCursor('batch-1'),
    request: request as typeof fetch,
  });
  const received: { messageId: string; senderId: string; reaction: string | null }[] = [];
  let arrived = () => {};
  const ready = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  transport.onInput?.(arrived);
  const accept = async () => {};
  const react = async (reaction: { messageId: string; senderId: string; reaction: string | null }) => {
    received.push(reaction);
  };
  await transport.poll?.(accept, undefined, react);
  await ready;
  await transport.poll?.(accept, undefined, react);
  await transport.close?.();
  assert.deepEqual(
    received.map((reaction) => [reaction.messageId, reaction.senderId, reaction.reaction]),
    [
      ['$sent', sender, 'ok'],
      ['$sent', sender, null],
    ],
  );
});
