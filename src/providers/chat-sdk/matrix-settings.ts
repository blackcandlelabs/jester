import { z } from 'zod';
import { ChannelSetupFailure } from '../../ports/channel-settings.ts';
import { matrixRoomId, matrixUserId } from '../matrix/api.ts';

const matrixSetupInput = z
  .object({
    homeserverUrl: z
      .url()
      .max(2048)
      .refine(
        (value) =>
          /^https:\/\//i.test(value) || /^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(value),
        { message: 'Use an https homeserver URL.' },
      ),
    accessToken: z.string().trim().min(10).max(4096),
    allowedUserIds: z.string().trim().min(1).max(4096),
    roomIds: z.string().trim().max(4096).optional(),
  })
  .strict();

function list(value: string | undefined) {
  const items = (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return [...new Set(items)];
}

function reason(status: number, body: unknown) {
  const parsed = body as { errcode?: unknown; error?: unknown } | undefined;
  const errcode = typeof parsed?.errcode === 'string' ? parsed.errcode.slice(0, 64) : '';
  const error = typeof parsed?.error === 'string' ? parsed.error.slice(0, 200) : '';
  const detail = [errcode, error].filter(Boolean).join(': ');
  return 'The homeserver answered ' + status + (detail ? ' (' + detail + ')' : '') + '.';
}

export async function matrixVerify(value: unknown, request: typeof fetch = fetch) {
  const parsed = matrixSetupInput.safeParse(value);
  if (!parsed.success) throw new ChannelSetupFailure('invalid_input');
  const fields = parsed.data;
  const homeserver = fields.homeserverUrl.trim().replace(/\/+$/, '');
  const allowed = list(fields.allowedUserIds);
  const rooms = list(fields.roomIds);
  if (!allowed.length)
    throw new ChannelSetupFailure(
      'invalid_input',
      'Add at least one Matrix user id, for example @riley:example.org.',
    );
  if (allowed.some((user) => !matrixUserId(user)))
    throw new ChannelSetupFailure(
      'invalid_input',
      'The allowlist takes user ids only. Nod joins the rooms it is invited to.',
    );
  if (rooms.some((room) => !matrixRoomId(room)))
    throw new ChannelSetupFailure('invalid_input', 'Room ids start with !, for example !ops:example.org.');
  let response: Response;
  try {
    response = await request(homeserver + '/_matrix/client/v3/account/whoami', {
      headers: { Authorization: 'Bearer ' + fields.accessToken },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    const name = (error as { name?: unknown } | undefined)?.name;
    throw new ChannelSetupFailure(
      'verification_failed',
      'The homeserver could not be reached' +
        (name === 'TimeoutError' ? ': timed out after 15 seconds' : '') +
        '.',
    );
  }
  const body: unknown = await response.json().catch(() => undefined);
  const userId =
    body && typeof (body as { user_id?: unknown }).user_id === 'string'
      ? String((body as { user_id: string }).user_id)
      : undefined;
  if (!response.ok || !userId)
    throw new ChannelSetupFailure('verification_failed', reason(response.status, body));
  if (!matrixUserId(userId)) throw new ChannelSetupFailure('verification_failed');
  const environment: Record<string, string> = {
    MATRIX_ENABLED: 'true',
    MATRIX_HOMESERVER_URL: homeserver,
    MATRIX_ACCESS_TOKEN: fields.accessToken,
    MATRIX_USER_ID: userId,
    MATRIX_ALLOWED_USER_IDS: allowed.join(','),
  };
  if (rooms.length) environment.MATRIX_ROOM_IDS = rooms.join(',');
  return {
    environment,
    summary: {
      provider: 'matrix' as const,
      enabled: true as const,
      mode: 'polling' as const,
      accountName: new URL(homeserver).host,
      accountHandle: userId,
    },
  };
}
