import assert from 'node:assert/strict';
import test from 'node:test';
import { matrixHomeserver, matrixMediaUrl } from '../src/providers/matrix/api.ts';
import { createMatrixTransport, type MatrixCursor } from '../src/providers/matrix/index.ts';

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
                    'm.relates_to': { rel_type: 'm.in_reply_to', event_id: '$1' },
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
    allowedSenderIds: [sender],
    cursor: memoryCursor('batch-1'),
    request: request as typeof fetch,
  });
  await transport.poll?.(async (message) => {
    accepted.push({ text: message.text, replyToMessageId: message.replyToMessageId });
  });
  assert.deepEqual(
    accepted.map((message) => message.text),
    ['hello', 'reply text'],
  );
  assert.equal(accepted[1]?.replyToMessageId, '$1');
  assert.equal(transport.channels[0]?.status, 'configured');
  const sync = calls.find((call) => call.url.includes('/sync?'));
  assert.ok(sync?.url.includes('since=batch-1'));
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


test('allowlisted users reach Nod in DMs and rooms while strangers are dropped', async () => {
  const calls: { method: string; url: string }[] = [];
  const dm = '!dm-riley:example.org';
  const group = '!group:example.org';
  const stranger = '@mallory:example.org';
  const request = async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ method: init?.method ?? 'GET', url: String(input) });
    if (String(input).includes('invite=')) return Response.json({ event_id: '$stranger' });
    if (String(input).includes('/sync?'))
      return Response.json({
        next_batch: 'batch-2',
        rooms: {
          invite: {
            [dm]: {
              invite_state: {
                events: [{ type: 'm.room.member', sender, content: { membership: 'invite' } }],
              },
            },
            [group]: {
              invite_state: {
                events: [{ type: 'm.room.member', sender: stranger, content: { membership: 'invite' } }],
              },
            },
          },
          join: {
            [dm]: {
              timeline: {
                events: [
                  {
                    type: 'm.room.message',
                    event_id: '$d1',
                    sender,
                    origin_server_ts: 1,
                    content: { msgtype: 'm.text', body: 'dm hello' },
                  },
                ],
              },
            },
            [group]: {
              timeline: {
                events: [
                  {
                    type: 'm.room.message',
                    event_id: '$g1',
                    sender,
                    origin_server_ts: 2,
                    content: { msgtype: 'm.text', body: 'room hello' },
                  },
                  {
                    type: 'm.room.message',
                    event_id: '$g2',
                    sender: stranger,
                    origin_server_ts: 3,
                    content: { msgtype: 'm.text', body: 'let me in' },
                  },
                ],
              },
            },
          },
        },
      });
    return Response.json({ event_id: '$joined' });
  };
  const accepted: string[] = [];
  const transport = createMatrixTransport({
    homeserver,
    accessToken: 'access-token',
    userId: user,
    rooms: [],
    allowedSenderIds: [sender],
    cursor: memoryCursor('batch-1'),
    request: request as typeof fetch,
  });
  assert.equal(transport.channels[0]?.status, 'configured');
  await transport.poll?.(async (message) => {
    accepted.push(message.text);
  });
  assert.deepEqual(accepted, ['dm hello', 'room hello']);
  const joins = calls.filter((call) => call.method === 'POST');
  assert.equal(joins.length, 1);
  assert.ok(joins[0]?.url.includes(encodeURIComponent(dm)));
  assert.equal(joins.some((call) => call.url.includes(encodeURIComponent(group))), false);
});

test('without an allowlist the channel stays unconfigured and accepts nothing', async () => {
  const calls: { method: string; url: string }[] = [];
  const request = async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ method: init?.method ?? 'GET', url: String(input) });
    if (String(input).includes('/sync?'))
      return Response.json({
        next_batch: 'batch-2',
        rooms: {
          join: {
            [room]: {
              timeline: {
                events: [
                  {
                    type: 'm.room.message',
                    event_id: '$1',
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
    return Response.json({ event_id: '$x' });
  };
  const accepted: string[] = [];
  const transport = createMatrixTransport({
    homeserver,
    accessToken: 'access-token',
    userId: user,
    rooms: [room],
    cursor: memoryCursor('batch-1'),
    request: request as typeof fetch,
  });
  assert.equal(transport.channels[0]?.status, 'setup_required');
  assert.deepEqual(transport.channels[0]?.missing, ['MATRIX_ALLOWED_USER_IDS']);
  await transport.poll?.(async (message) => {
    accepted.push(message.text);
  });
  assert.deepEqual(accepted, []);
});
