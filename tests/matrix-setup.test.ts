import assert from 'node:assert/strict';
import test from 'node:test';
import { ChannelSetupFailure } from '../src/ports/channel-settings.ts';
import { matrixVerify } from '../src/providers/chat-sdk/matrix-settings.ts';

const homeserver = 'https://matrix.example.org';
const base = {
  homeserverUrl: homeserver,
  accessToken: 'syt_test_token_value',
  allowedUserIds: '@riley:example.org',
};

const unknownToken = async () =>
  Response.json({ errcode: 'M_UNKNOWN_TOKEN', error: 'Invalid access token' }, { status: 401 });

const never = async () => {
  throw new Error('the homeserver must not be called');
};

test('matrix setup verifies the token and returns the allowlist environment', async () => {
  let url: string | undefined;
  let authorization: string | null = null;
  const result = await matrixVerify(
    { ...base, allowedUserIds: '@riley:example.org,@riley:example.org' },
    async (input, init) => {
      url = typeof input === 'string' ? input : input.toString();
      authorization = new Headers(init?.headers).get('authorization');
      return Response.json({ user_id: '@nod:example.org' });
    },
  );
  assert.equal(url, homeserver + '/_matrix/client/v3/account/whoami');
  assert.equal(authorization, 'Bearer ' + base.accessToken);
  assert.deepEqual(result.environment, {
    MATRIX_ENABLED: 'true',
    MATRIX_HOMESERVER_URL: homeserver,
    MATRIX_ACCESS_TOKEN: base.accessToken,
    MATRIX_USER_ID: '@nod:example.org',
    MATRIX_ALLOWED_USER_IDS: '@riley:example.org',
  });
  assert.equal(result.summary.accountName, 'matrix.example.org');
  assert.equal(result.summary.accountHandle, '@nod:example.org');
  assert.equal(result.summary.mode, 'polling');
});

test('rooms stay optional and narrow the channel when given', async () => {
  const result = await matrixVerify({ ...base, roomIds: '!ops:example.org' }, async () =>
    Response.json({ user_id: '@nod:example.org' }),
  );
  assert.equal(result.environment.MATRIX_ROOM_IDS, '!ops:example.org');
});

test('the allowlist refuses blanks and room ids before dialling', async () => {
  for (const allowedUserIds of [
    '',
    '   ',
    '!ops:example.org',
    'riley',
    '@riley:example.org !ops:example.org',
  ])
    await assert.rejects(matrixVerify({ ...base, allowedUserIds }, never), { reason: 'invalid_input' });
  await assert.rejects(
    matrixVerify({ homeserverUrl: homeserver, accessToken: base.accessToken }, never),
    { reason: 'invalid_input' },
  );
  await assert.rejects(matrixVerify({ ...base, roomIds: 'ops:example.org' }, never), {
    reason: 'invalid_input',
  });
});

test('matrix setup reports a rejected token as a verification failure', async () => {
  await assert.rejects(matrixVerify(base, unknownToken), (error: unknown) => {
    assert.ok(error instanceof ChannelSetupFailure);
    assert.equal(error.reason, 'verification_failed');
    assert.match(String(error.details), /M_UNKNOWN_TOKEN/);
    return true;
  });
});
