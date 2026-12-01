import {
  mapFrame,
  pictureAlt,
  pictureSlots,
  presentationAttachments,
  presentationImages,
  presentationSchema,
  presentationText,
  scheduleRunText,
  type Presentation,
  type ScheduleRunPresentation,
  withPictures,
} from '../shared/presentation.ts';
import {
  answerChoicesSchema,
  choiceAnswerText,
  writtenAnswer,
  questionAnswerSchema,
  questionWithChoices,
  type AnswerChoices,
  type QuestionAnswer,
} from '../shared/answer-choices.ts';
import { logFailure } from './failure-log.ts';
import { cancelTurnOperations } from './turn-cancellation.ts';
import { modelFailureAdvice, modelFailureReason } from '../shared/model-quota.ts';
import { appPages } from '../shared/app-links.ts';
import { errorCode } from '../shared/error-code.ts';
import { loopbackHost } from '../shared/loopback.ts';
import { pendingAnswerChoicesSql } from './answer-choices.ts';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join, posix } from 'node:path';
import { PgBoss } from 'pg-boss';
import type { Pool, PoolClient } from 'pg';
import { cancellationTransaction, pool } from './db.ts';
import { afterCommit, afterRollback, transaction } from './transaction.ts';
import {
  laterSupersedingTurnSql,
  turnChainSql,
  withdrawnSql,
  workKindSql,
  workOriginSql,
  taskMessageSql,
} from './turn-chain.ts';
import { dataRoot, databaseUrl, ownerId } from './config.ts';
import { delta, refresh, working } from './events.ts';
import {
  artifactView,
  localArtifacts,
  replyFileReferences,
  type ArtifactService,
} from './artifacts.ts';
import type { SpeechService } from './speech.ts';
import type { GeneratedAudio } from '../ports/speech.ts';
import type { PreviewImage } from '../ports/link-preview.ts';
import type { Artifact, MessageReaction, SpeechReplyMode } from '../shared/contracts.ts';
import type { BrowserStep, RuntimeContext, RuntimeResult } from '../ports/agent.ts';
import {
  appConfirmation,
  ContextLimitError,
  ModelRequestError,
  modelOutputFailure,
  OutputLimitError,
  ToolFailureError,
  type ModelFailure,
} from '../ports/agent.ts';
import { isMessageReaction, reactionEmoji } from '../shared/emoji.ts';
import { defaultPreferences, isQuietTime } from './preferences.ts';
import { formattingLocale, timeZoneRegion } from '../shared/date-locale.ts';
import type { AgentReactionInput } from './agent-reactions.ts';
import type { ChatConfirmationInput, ChatConfirmationResult } from './approvals.ts';
import type { WorkConsumers } from './work-admission.ts';
import {
  analyticsModel,
  snapshotAnalytics,
  type AnalyticsEvent,
  type CaptureAnalytics,
} from './analytics.ts';
import { attachmentKind } from '../shared/attachment-kind.ts';
import { inlineAppResult, noMailCheck, type MailCheck } from './integration-result.ts';
import { saveIntegrationFiles } from './integration-files.ts';
import { spendingLimitReached, spendingLimitText } from './ledger.ts';
import type { ExecutionEvent } from '../shared/execution.ts';
import { modelProviderNames, type ModelSelection, type WorkKind } from '../shared/models.ts';
import { lockKey } from './locks.ts';
import { redactSecretText } from './redaction.ts';
import { backgroundVisibilitySql, loadConversationLanguage } from './communication.ts';
import { resemblesTaskAcknowledgement } from '../shared/task-ack.ts';
import { createCardInteractions } from './card-interactions.ts';

const queue = 'thread-drain';
const cardInteractions = createCardInteractions(pool, ownerId);
const turnLeaseMs = 60_000;
const turnHeartbeatMs = 20_000;
const turnMaxWallClockMs = 30 * 60_000;
const maxReadOnlyRetries = 1;
const readOnlyRetryDelayMs = 2_000;
const rasterTypes = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/bmp',
]);
export const boss = new PgBoss({
  connectionString: databaseUrl,
  schema: process.env.PGBOSS_SCHEMA || 'pgboss',
  max: 10,
});
async function cardPictures(
  presentation: Presentation | undefined,
  fetchImage: ((url: string, signal: AbortSignal) => Promise<PreviewImage | null>) | undefined,
  signal: AbortSignal,
): Promise<Array<PreviewImage | null>> {
  if (!fetchImage) return [];
  const wanted = pictureSlots(presentation);
  if (!wanted.some(Boolean)) return [];
  const deadline = new Promise<null>((resolve) => setTimeout(resolve, 5000, null).unref());
  const stop = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  const fetched = await Promise.all(
    wanted.map((want) =>
      want ? Promise.race([fetchImage(want.url, stop).catch(() => null), deadline]) : null,
    ),
  );
  const keys = fetched.map((picture) =>
    picture ? createHash('sha256').update(picture.bytes).digest('hex') : '',
  );
  const repeated = (key: string) => keys.filter((other) => other === key).length > 1;
  return fetched.map((picture, index) =>
    picture && !(wanted[index]?.fallback && repeated(keys[index]!)) ? picture : null,
  );
}

async function cardMap(
  presentation: Presentation | undefined,
  fetchTile:
    | ((zoom: number, x: number, y: number, signal: AbortSignal) => Promise<PreviewImage | null>)
    | undefined,
  signal: AbortSignal,
) {
  if (presentation?.type !== 'items' || !fetchTile || presentation.items.length < 2) return null;
  const locations = presentation.items.map((item) => item.location);
  if (!locations.every((location) => location)) return null;
  const frame = mapFrame(locations as Array<NonNullable<(typeof locations)[number]>>);
  if (!frame) return null;
  const deadline = new Promise<null>((resolve) => setTimeout(resolve, 5000, null).unref());
  const stop = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  const tiles = await Promise.all(
    Array.from({ length: frame.columns * frame.rows }, (_, index) =>
      Promise.race([
        fetchTile(
          frame.zoom,
          frame.x + (index % frame.columns),
          frame.y + Math.floor(index / frame.columns),
          stop,
        ).catch(() => null),
        deadline,
      ]),
    ),
  );
  return tiles.every((tile) => tile) ? { frame, tiles: tiles as PreviewImage[] } : null;
}

const running = new Map<string, AbortController>();
const inflight = new Set<Promise<void>>();
let stopping = false;
let nextStop = new AbortController();
let chatStop = new AbortController();
const chatIntakes = new WeakMap<AbortSignal, AbortSignal>();
export const stopSignal = () => {
  const signal = AbortSignal.any([nextStop.signal]);
  chatIntakes.set(signal, chatStop.signal);
  return signal;
};

const burstCoalesceMs = (() => {
  const raw = process.env.NOD_BURST_COALESCE_MS;
  if (raw !== undefined) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.min(parsed, 5000);
  }
  return process.env.NODE_ENV === 'test' ||
    process.env.NODE_TEST_CONTEXT !== undefined ||
    process.execArgv.includes('--test') ||
    process.argv.some((arg) => /(?:^|\/)tests\//.test(arg) || arg.endsWith('.test.ts'))
    ? 0
    : 900;
})();

const delayedDrains = new Map<string, ReturnType<typeof setTimeout>>();

function scheduleDelayedWake(threadId: string, startAfter: Date) {
  const delay = Math.max(0, startAfter.getTime() - Date.now()) + 15;
  if (delay > 10_000) return;
  const previous = delayedDrains.get(threadId);
  if (previous) clearTimeout(previous);
  const timer = setTimeout(() => {
    if (delayedDrains.get(threadId) === timer) delayedDrains.delete(threadId);
    if (drainWorker && !stopping) boss.notifyWorker(drainWorker);
  }, delay);
  timer.unref();
  delayedDrains.set(threadId, timer);
}

export type TurnSource = 'user' | 'schedule' | 'event' | 'resume' | 'task';
export const ownerStarted = (turn = 'u') => `${turn}.source IN ('user','task','resume')`;
export interface TurnRef {
  threadId: string;
  turnId: string;
  browserId?: string;
  taskMessageId?: string;
}
interface EnqueueTurnOptions {
  source: Exclude<TurnSource, 'user'>;
  sourceId?: string;
  channel?: string;
  channelSourceId?: string | null;
  background?: boolean;
  sessionId?: string;
  parentTurnId?: string;
  proactive?: boolean;
  startAfter?: Date;
  client?: PoolClient;
}
interface SubmitUserMessageOptions {
  chatClearedAt?: string | null;
  threadId?: string;
  sourceId?: string;
  channel?: string;
  client?: PoolClient;
  displayText?: string;
  replyToMessageId?: string;
  replyQuote?: string;
  seenMessageId?: string;
  clientMessageId?: string;
  questionAnswer?: QuestionAnswer;
  cardChoice?: boolean;
  approvalAnswer?: { approvalId: string; approved: boolean };
  audioCaption?: string;
  prompt?: string;
  answer?: ChatConfirmationInput['answer'];
  prepareAttachments?: (client: PoolClient, threadId: string) => Promise<Artifact[]>;
  persistSubmission?: (client: PoolClient, result: SubmitUserMessageResult) => Promise<void>;
  onInserted?: () => void;
  stopSignal?: AbortSignal;
}
export interface SubmitUserMessageResult {
  threadId: string;
  turnId: string;
  messageId: string;
}
type ConfirmAction = {
  answer(input: ChatConfirmationInput): Promise<ChatConfirmationInput['answer']>;
  accept(
    client: PoolClient,
    input: ChatConfirmationInput,
    onInserted?: () => void,
  ): Promise<ChatConfirmationResult>;
  close(client: PoolClient, sessionId: string, turnId: string): Promise<void>;
};

export interface ThreadDependencies {
  proactivity?: (turn: TurnRef, signal: AbortSignal) => Promise<RuntimeContext['proactivity']>;
  analytics?: CaptureAnalytics;
  currentModel?: () => { provider: string; name: string; configured: boolean };
  workModel?: (
    turnId: string,
  ) => Promise<{ selection: ModelSelection; provider: string; name: string } | undefined>;
  modelAlternative?: () => string | undefined;
  desktopRuntime?: boolean;
  present?: (
    threadId: string,
    input:
      | { kind: 'interrupted'; work?: string; outsideAction: boolean }
      | { kind: 'failed'; error: string; next?: string; work?: string },
    signal?: AbortSignal,
    turnId?: string,
  ) => Promise<string>;
  observeTurn?: (
    turnId: string,
    operation: () => Promise<void>,
    sessionId: string,
  ) => Promise<void>;
  taskChecks?: (threadId: string) => Promise<void>;
  taskClassification?: boolean;
  activityLine?: (
    turnId: string,
    input: { text: string; question?: string },
    signal: AbortSignal,
  ) => Promise<string>;
  consumers?: WorkConsumers;
  artifacts?: ArtifactService;
  writeArtifact?: (
    threadId: string,
    path: string,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ) => Promise<void>;
  readArtifact?: (threadId: string, path: string, maxBytes: number) => Promise<Uint8Array>;
  workspaceAvailable?: () => boolean;
  cardImage?: (url: string, signal: AbortSignal) => Promise<PreviewImage | null>;
  mapTile?: (
    zoom: number,
    x: number,
    y: number,
    signal: AbortSignal,
  ) => Promise<PreviewImage | null>;
  mailCheck?: MailCheck;
  executeConfirmation?: (
    turnId: string,
    signal: AbortSignal,
  ) => Promise<{ prompt: string } | undefined>;
  stoppedOutcomes?: (turnId: string) => Promise<string[]>;
  bindVerificationQuestion?: (
    turnId: string,
    messageId: string,
    client: PoolClient,
  ) => Promise<void>;
  spendingLimit?: () => Promise<{ monthlyUsd: number } | null>;
  checkIn?: (sessionId: string, turnId: string) => Promise<RuntimeContext['checkIn']>;
  scheduleCache?: (turnId: string) => Promise<RuntimeContext['scheduleCache']>;
  skipTurn?: (sourceId: string) => Promise<boolean>;
  accountProfile?: () => Promise<RuntimeContext['account']>;
  connectedApps?: () => Promise<NonNullable<RuntimeContext['connectedApps']>>;
  localFiles?: boolean;
  computerUse?: boolean;
  mcpServers?: () => Promise<NonNullable<RuntimeContext['mcpServers']>>;
  memoryContext?: () => Promise<RuntimeContext['memory']>;
  identityContext?: () => Promise<RuntimeContext['identity']>;
  recall?: (
    text: string,
    before: Date | undefined,
    exclude: string | null,
  ) => Promise<NonNullable<RuntimeContext['relatedConversation']>>;
  learnedSkills?: () => Promise<RuntimeContext['learnedSkills']>;
  task?: (
    turn: TurnRef,
    input: unknown,
    sourceMessageId: string | null,
    priorMessageId?: string,
    priorHandoff?: boolean,
    sourcePrompt?: string,
  ) => Promise<unknown>;
  taskContext?: (turn: TurnRef) => Promise<RuntimeContext['taskContext']>;
  settleTask?: (turn: TurnRef, result: string) => Promise<void>;
  taskLedger?: (threadId: string) => Promise<NonNullable<RuntimeContext['tasks']>>;
  startTurn?: (turn: TurnRef) => Promise<void>;
  runTurn: (context: RuntimeContext) => Promise<RuntimeResult>;
  speech: Pick<SpeechService, 'synthesize'> & Partial<Pick<SpeechService, 'configured'>>;
  audioReplies?: () => Promise<SpeechReplyMode>;
  requestCredential: (
    turn: TurnRef,
    input: Parameters<RuntimeContext['requestCredential']>[0],
    admit?: (asks: boolean, read?: boolean) => Promise<void>,
  ) => ReturnType<RuntimeContext['requestCredential']>;
  requestPayment?: (
    turn: TurnRef,
    input: unknown,
    show: (image: Uint8Array) => Promise<void>,
    admit?: (asks: boolean, read?: boolean) => Promise<void>,
  ) => ReturnType<NonNullable<RuntimeContext['requestPayment']>>;
  integration: (
    turn: TurnRef,
    action: string,
    args: Record<string, unknown>,
    options: { signal: AbortSignal; admit?: (asks: boolean, read?: boolean) => Promise<void> },
  ) => Promise<unknown>;
  connections?: (
    action: 'list' | 'discover' | 'connect' | 'propose',
    service?: string,
    turn?: TurnRef,
    proposal?: unknown,
    newAccount?: boolean,
    query?: string,
    connectionId?: string,
  ) => Promise<unknown>;
  browserStep: (
    turn: TurnRef,
    request: BrowserStep,
    signal: AbortSignal,
    admit?: (asks: boolean, read?: boolean) => Promise<void>,
  ) => ReturnType<NonNullable<RuntimeContext['browserStep']>>;
  reactToMessage?: (
    input: AgentReactionInput,
  ) => ReturnType<NonNullable<RuntimeContext['reactToMessage']>>;
  manage: (
    turn: TurnRef,
    action: string,
    args: Record<string, unknown>,
    provenance: {
      sourceMessageId: string | null;
      signal: AbortSignal;
      admit?: (asks: boolean, read?: boolean) => Promise<void>;
    },
  ) => Promise<unknown>;
}

export async function activeThread(database: Pool | PoolClient = pool, owner = ownerId) {
  const select = () =>
    database.query('SELECT id FROM threads WHERE owner_id=$1 AND archived_at IS NULL', [owner]);
  const found = await select();
  if (found.rows[0]) return found.rows[0] as { id: string };
  await database.query(
    'INSERT INTO threads(id,owner_id) VALUES($1,$2) ON CONFLICT (owner_id) WHERE archived_at IS NULL DO NOTHING',
    [randomUUID(), owner],
  );
  return (await select()).rows[0] as { id: string };
}

export async function lockThread(client: PoolClient, owner = ownerId) {
  await lockKey(client, `thread:${owner}`);
  return activeThread(client, owner);
}

function httpError(message: string, statusCode = 409) {
  return Object.assign(new Error(message), { statusCode });
}

const turnStopped = () => httpError('This turn is no longer active.');
const messageIdInUse = () =>
  httpError('This message ID is already in use. Send this as a new message.');

export async function withTurnLock<T>(
  turn: string | { turnId: string; signal: AbortSignal; fenceToken?: number },
  operation: (client: PoolClient) => Promise<T>,
  database?: PoolClient,
) {
  const turnId = typeof turn === 'string' ? turn : turn.turnId;
  const signal = typeof turn === 'string' ? running.get(turn)?.signal : turn.signal;
  const expectedFence = typeof turn === 'string' ? undefined : turn.fenceToken;
  const execute = async (client: PoolClient) => {
    signal?.throwIfAborted();
    const { rows } = await client.query<{ status: string; fence_token: number; expired: boolean }>(
      `SELECT u.status,u.fence_token,(u.lease_expires_at IS NOT NULL AND u.lease_expires_at<=now()) AS expired
       FROM turns u JOIN threads th ON th.id=u.thread_id
       WHERE u.id=$1 AND u.owner_id=$2 AND th.archived_at IS NULL FOR NO KEY UPDATE OF u`,
      [turnId, ownerId],
    );
    signal?.throwIfAborted();
    if (rows[0]?.status !== 'running' || rows[0]?.expired) throw turnStopped();
    if (expectedFence !== undefined && rows[0].fence_token !== expectedFence) throw turnStopped();
    return operation(client);
  };
  return database ? execute(database) : transaction(execute, pool, signal);
}

let drainWorker: string | undefined;

export async function wakeThreadAt(client: PoolClient, at: Date) {
  await sendDrain(client, (await lockThread(client)).id, at);
}

async function sendDrain(client: PoolClient | undefined, threadId: string, startAfter?: Date) {
  await boss.send(
    queue,
    { threadId },
    {
      ...(client
        ? { db: { executeSql: (sql: string, values: unknown[]) => client.query(sql, values) } }
        : {}),
      ...(startAfter ? { startAfter } : {}),
      retryLimit: 2,
    },
  );
  if (!startAfter) afterCommit(client ?? {}, () => drainWorker && boss.notifyWorker(drainWorker));
  else afterCommit(client ?? {}, () => scheduleDelayedWake(threadId, startAfter));
}

async function insertEvent(
  client: PoolClient,
  turnId: string,
  type: string,
  summary: string,
  event?: ExecutionEvent,
) {
  await client.query(
    'INSERT INTO turn_events(id,turn_id,type,summary,run_id,parent_run_id,session_id,browser_id,call_id,site,command,detail) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
    [
      randomUUID(),
      turnId,
      type,
      summary,
      event?.execution.runId ?? null,
      event?.execution.parentRunId ?? null,
      event?.execution.sessionId ?? null,
      event?.execution.browserId ?? null,
      event?.callId ?? null,
      event?.site ?? null,
      event?.command ?? null,
      event?.detail ?? null,
    ],
  );
}

export async function recordIntent(client: PoolClient, turnId: string, line: string, steers = 0) {
  await client.query(
    `WITH s AS (SELECT COALESCE(max(created_at),'-infinity') AS at,count(*)::int AS n FROM turn_events
       WHERE turn_id=$2 AND type='steered')
     INSERT INTO turn_events(id,turn_id,type,summary) SELECT $1,$2,'intent',$3 FROM s
     WHERE s.n=$4
       AND NOT EXISTS (SELECT 1 FROM turn_events e WHERE e.turn_id=$2
         AND e.type IN ('intent','step','thought','retry','final') AND e.created_at>=s.at)
       AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.turn_id=$2 AND m.role='assistant'
         AND m.created_at>=s.at)`,
    [randomUUID(), turnId, line, steers],
  );
}

async function showIntent(
  turn: { id: string; owner_id: string; parent_turn_id: string | null },
  text: string,
  steers: number,
  write: NonNullable<ThreadDependencies['activityLine']>,
  signal: AbortSignal,
  current: <T>(operation: (client: PoolClient) => Promise<T>) => Promise<T>,
) {
  let question: string | undefined;
  if (turn.parent_turn_id && !steers) {
    const asked = (
      await pool.query<{ text: string }>(
        `SELECT m.text FROM turns p JOIN messages m ON m.turn_id=p.id AND m.owner_id=p.owner_id
         WHERE p.id=$1 AND p.owner_id=$2 AND p.waiting_reason='question' AND m.role='assistant'
         ORDER BY m.created_at DESC,m.id DESC LIMIT 1`,
        [turn.parent_turn_id, turn.owner_id],
      )
    ).rows[0];
    if (!asked) return;
    question = asked.text;
  }
  const line = await write(
    turn.id,
    { text, ...(question ? { question } : {}) },
    AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  );
  if (!line) return;
  await current((client) => recordIntent(client, turn.id, line, steers));
  working();
}

async function assertReplyTarget(
  client: PoolClient,
  threadId: string,
  messageId?: string,
  lock = false,
) {
  if (!messageId) return;
  const target = await client.query(
    `SELECT 1 FROM messages WHERE id=$1 AND owner_id=$2 AND thread_id=$3 AND hidden_at IS NULL${lock ? ' FOR SHARE' : ''}`,
    [messageId, ownerId, threadId],
  );
  if (!target.rowCount) throw httpError('The reply is unavailable in this conversation.', 404);
}

export { pendingAnswerChoicesSql };

export async function insertBugReportDraft(
  client: PoolClient,
  turn: TurnRef,
  text: string,
  summary: string,
  streamId?: string,
) {
  const draftId = randomUUID();
  await client.query(
    'INSERT INTO feedback_drafts(id,owner_id,thread_id,summary) VALUES($1,$2,$3,$4)',
    [draftId, ownerId, turn.threadId, summary],
  );
  return insertAssistantMessage(client, turn, text, [], streamId, undefined, {
    version: 1,
    title: 'Bug report for the Nod team',
    sources: [],
    type: 'bug-report',
    draftId,
    summary,
  });
}

export async function insertAssistantMessage(
  client: PoolClient,
  turn: TurnRef,
  text: string,
  attachments: Artifact[] = [],
  streamId?: string,
  replyToMessageId?: string | null,
  presentation?: Presentation,
  answerChoices?: AnswerChoices,
  analytics?: CaptureAnalytics,
) {
  const visual =
    presentation === undefined
      ? streamId?.includes('failure:')
        ? undefined
        : await scheduleRunNotice(client, turn.turnId, { outcome: 'ran' })
      : presentationSchema.parse(presentation);
  const choices =
    answerChoices === undefined ? undefined : answerChoicesSchema.parse(answerChoices);
  if (choices) {
    const waiting = await client.query(
      `SELECT 1 FROM turns WHERE id=$1 AND owner_id=$2 AND thread_id=$3
        AND status='waiting' AND waiting_reason='question' AND handoff_browser_id IS NULL`,
      [turn.turnId, ownerId, turn.threadId],
    );
    if (!waiting.rowCount || !text.trim()) throw new Error('Choices require a waiting question.');
  }
  if (!text.trim() && !attachments.length && !visual)
    throw new Error('A message needs text, an attachment or a presentation.');
  const images = visual ? presentationImages(visual) : [];
  if (images.length) {
    const rows = (
      await client.query(
        'SELECT * FROM artifacts WHERE id=ANY($1::uuid[]) AND owner_id=$2 AND thread_id=$3',
        [
          [...new Set(images.map((image) => image.artifactId.toLowerCase()))],
          ownerId,
          turn.threadId,
        ],
      )
    ).rows;
    const owned = new Map(rows.map((row) => [row.id, row]));
    for (const image of images) {
      const stored = owned.get(image.artifactId.toLowerCase());
      if (!stored || !rasterTypes.has(stored.mime_type))
        throw new Error('The presentation image is unavailable in this conversation.');
      image.artifactId = stored.id;
    }
    const attached = new Map(attachments.map((item) => [item.id, item]));
    const sharedIds = new Set(presentationAttachments(visual!).map((image) => image.artifactId));
    for (const row of rows) {
      if (!sharedIds.has(row.id)) continue;
      attached.set(row.id, {
        ...artifactView(row),
        ...(attached.get(row.id)?.source ? { source: attached.get(row.id)!.source } : {}),
      });
    }
    attachments = [...attached.values()];
  }
  if (replyToMessageId === undefined) replyToMessageId = turn.taskMessageId ?? null;
  await assertReplyTarget(client, turn.threadId, replyToMessageId ?? undefined);
  const id = randomUUID();
  await client.query(
    'INSERT INTO messages(id,owner_id,role,text,thread_id,turn_id,attachments,stream_id,reply_to_message_id,presentation,answer_choices) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
    [
      id,
      ownerId,
      'assistant',
      text,
      turn.threadId,
      turn.turnId,
      JSON.stringify(attachments),
      streamId ?? null,
      replyToMessageId ?? null,
      visual ? JSON.stringify(visual) : null,
      choices ? JSON.stringify(choices) : null,
    ],
  );
  if (analytics) {
    const kinds = new Map<NonNullable<ReturnType<typeof attachmentKind>> | 'file', number>();
    for (const attachment of new Map(attachments.map((item) => [item.id, item])).values()) {
      const kind = attachmentKind(attachment.mimeType, attachment.name) ?? 'file';
      kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
    }
    afterCommit(client, () => {
      if (visual && visual.type !== 'bug-report' && visual.type !== 'schedule-run')
        analytics({
          event: 'output_created',
          properties: { presentation_kind: visual.type, count: 1 },
        });
      for (const [artifact_kind, count] of kinds)
        analytics({ event: 'output_created', properties: { artifact_kind, count } });
    });
  }
  return id;
}

export async function reply(
  turn: TurnRef,
  text: string,
  attachments: Artifact[] = [],
  streamId?: string,
  replyToMessageId?: string,
  presentation?: Presentation,
) {
  await withTurnLock(turn.turnId, (client) =>
    insertAssistantMessage(
      client,
      turn,
      text,
      attachments,
      streamId,
      replyToMessageId,
      presentation,
    ),
  );
  refresh();
}

function validateSource(sourceId?: string, channel?: string) {
  if (sourceId !== undefined && (!sourceId.trim() || sourceId.length > 500))
    throw new Error('Invalid turn source identity.');
  if (channel !== undefined && !/^[a-z][a-z0-9:_-]{0,79}$/.test(channel))
    throw new Error('Invalid conversation channel.');
}

export async function enqueueTurn(prompt: string, options: EnqueueTurnOptions) {
  validateSource(options.sourceId, options.channel);
  const create = async (client: PoolClient) => {
    const thread = await lockThread(client);
    const sessionId = options.proactive
      ? (
          await client.query<{ observer_session_id: string }>(
            'SELECT observer_session_id FROM threads WHERE id=$1 AND owner_id=$2',
            [thread.id, ownerId],
          )
        ).rows[0]!.observer_session_id
      : options.sessionId;
    const id = randomUUID();
    const inserted = await client.query(
      `INSERT INTO turns(id,owner_id,thread_id,source,source_id,prompt,channel,background,channel_source_id,session_id,parent_turn_id,proactive,start_after)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,COALESCE($12,(SELECT proactive FROM turns WHERE id=$11 AND owner_id=$2),false),$13)
       ON CONFLICT (owner_id,source_id) WHERE source_id IS NOT NULL DO NOTHING RETURNING id`,
      [
        id,
        ownerId,
        thread.id,
        options.source,
        options.sourceId ?? null,
        prompt,
        options.channel ?? 'web',
        options.background ?? options.source !== 'resume',
        options.channelSourceId ?? null,
        sessionId ?? null,
        options.parentTurnId ?? null,
        options.proactive ?? null,
        options.startAfter ?? null,
      ],
    );
    if (!inserted.rowCount)
      return (
        await client.query('SELECT id FROM turns WHERE owner_id=$1 AND source_id=$2', [
          ownerId,
          options.sourceId,
        ])
      ).rows[0].id as string;
    await sendDrain(client, thread.id, options.startAfter);
    return id;
  };
  const turnId = options.client ? await create(options.client) : await transaction(create, pool);
  if (!options.client) refresh();
  return turnId;
}

export function createUserMessageService(
  options: {
    confirmAction?: ConfirmAction;
    taskReply?: TaskReply;
    accepted?: () => (channel: string) => void;
  } = {},
) {
  return {
    submit: (text: string, attachments: Artifact[] = [], input: SubmitUserMessageOptions = {}) =>
      submitUserMessage(
        text,
        attachments,
        input,
        options.confirmAction,
        options.taskReply,
        options.accepted?.(),
      ),
    answer: (text: string, input: SubmitUserMessageOptions = {}) =>
      readAnswer(text, false, input, options.confirmAction),
    accepted: options.accepted,
  };
}

async function repliesOutsideChat(
  database: Pool | PoolClient,
  threadId: string,
  messageId: string | undefined,
) {
  if (!messageId) return false;
  return Boolean(
    (
      await database.query(
        `SELECT 1 FROM messages m LEFT JOIN turns u ON u.id=m.turn_id AND u.owner_id=m.owner_id AND u.thread_id=m.thread_id
         LEFT JOIN turns mt ON mt.id=m.turn_id AND mt.owner_id=m.owner_id
         LEFT JOIN messages parent ON parent.id=m.reply_to_message_id AND parent.owner_id=m.owner_id AND parent.thread_id=m.thread_id
         LEFT JOIN turns pt ON pt.id=parent.turn_id AND pt.owner_id=parent.owner_id
     WHERE m.id=$1 AND m.owner_id=$2 AND m.thread_id=$3 AND m.hidden_at IS NULL AND (
       EXISTS(SELECT 1 FROM tasks t JOIN turns current ON current.id=t.turn_id AND current.owner_id=t.owner_id AND current.thread_id=m.thread_id
         WHERE t.owner_id=$2 AND t.session_id<>$3
         AND ${taskMessageSql})
       OR (u.session_id<>$3 AND u.status='waiting' AND u.waiting_reason IN ('question','approval')
         AND NOT ${laterSupersedingTurnSql}
         AND m.id=(SELECT q.id FROM messages q WHERE q.owner_id=$2 AND q.turn_id=u.id
           AND q.role='assistant' AND q.hidden_at IS NULL ORDER BY q.created_at DESC,q.id DESC LIMIT 1)))`,
        [messageId, ownerId, threadId],
      )
    ).rowCount,
  );
}

export async function messageIntakeSignal(
  arrival: AbortSignal,
  input: Pick<SubmitUserMessageOptions, 'threadId' | 'replyToMessageId' | 'chatClearedAt'>,
  database: Pool | PoolClient = pool,
) {
  const chat = chatIntakes.get(arrival);
  if (!chat && input.chatClearedAt === undefined) return undefined;
  const threadId = input.threadId ?? (await activeThread(database)).id;
  if (await repliesOutsideChat(database, threadId, input.replyToMessageId)) return undefined;
  if (input.chatClearedAt !== undefined) {
    const current = await database.query<{ current: boolean }>(
      'SELECT chat_cleared_at IS NOT DISTINCT FROM $3::timestamptz AS current FROM threads WHERE id=$1 AND owner_id=$2',
      [threadId, ownerId, input.chatClearedAt],
    );
    if (current.rows[0]?.current === false) throw clearedIntakeError();
  }
  chat?.throwIfAborted();
  return chat;
}

const clearedIntakeError = () =>
  Object.assign(httpError('This message was cancelled when the chat was cleared.', 409), {
    code: 'chat_cleared',
    retryable: true,
  });

async function readAnswer(
  text: string,
  hasAttachments: boolean,
  options: SubmitUserMessageOptions,
  confirmAction?: ConfirmAction,
  arrival = options.stopSignal,
) {
  if (!confirmAction) return undefined;
  const threadId = options.threadId ?? (await activeThread(pool)).id;
  if (arrival) await messageIntakeSignal(arrival, { ...options, threadId });
  return confirmAction?.answer({
    text,
    channel: options.channel ?? 'web',
    threadId,
    replyToMessageId: options.replyToMessageId,
    seenMessageId: options.seenMessageId,
    hasAttachments,
  });
}

type TaskReply = (
  client: PoolClient,
  threadId: string,
  messageId: string,
) => Promise<
  | { id: string; session_id: string; background: boolean; record(turnId: string): Promise<void> }
  | undefined
>;

export async function submitUserMessage(
  text: string,
  attachments: Artifact[] = [],
  options: SubmitUserMessageOptions = {},
  confirmAction?: ConfirmAction,
  taskReply?: TaskReply,
  onAccepted?: (channel: string) => void,
): Promise<SubmitUserMessageResult> {
  const stop = options.stopSignal ?? stopSignal();
  validateSource(options.sourceId, options.channel);
  const channel = options.channel ?? 'web';
  const confirmation = {
    text,
    displayText: options.displayText,
    channel,
    replyToMessageId: options.replyToMessageId,
    seenMessageId: options.seenMessageId,
    clientMessageId: options.clientMessageId,
    sourceId: options.sourceId,
    hasAttachments: attachments.length > 0 || Boolean(options.prepareAttachments),
  };
  if (
    options.approvalAnswer &&
    (options.questionAnswer ||
      !options.replyToMessageId ||
      !text.trim() ||
      confirmation.hasAttachments)
  )
    throw httpError('Answer the approval with the button you chose.', 400);
  const answer = options.questionAnswer
    ? undefined
    : options.approvalAnswer
      ? options.approvalAnswer
      : options.client
        ? options.answer
        : await readAnswer(text, confirmation.hasAttachments, options, confirmAction, stop);
  let inserted = false;
  const markInserted = () => {
    inserted = true;
    options.onInserted?.();
  };
  const submit = async (client: PoolClient): Promise<SubmitUserMessageResult> => {
    const thread = await lockThread(client);
    if (options.threadId !== undefined && options.threadId !== thread.id)
      throw httpError('This conversation has been reset. Reload it before continuing.');
    if (options.clientMessageId) {
      const previous = (
        await client.query(
          'SELECT id,owner_id,role,text,display_text,audio_caption,thread_id,turn_id,attachments,reply_to_message_id,reply_quote,question_answer,card_choice,approval_answer,(SELECT a.id FROM approvals a WHERE a.execution_turn_id=messages.turn_id AND a.owner_id=messages.owner_id LIMIT 1) AS approval_id FROM messages WHERE id=$1',
          [options.clientMessageId],
        )
      ).rows[0];
      if (previous) {
        if (
          previous.owner_id !== ownerId ||
          previous.role !== 'user' ||
          previous.thread_id !== thread.id ||
          previous.text !== text ||
          previous.display_text !== (options.displayText ?? null) ||
          previous.audio_caption !== (options.audioCaption ?? null) ||
          previous.reply_to_message_id !== (options.replyToMessageId ?? null) ||
          previous.reply_quote !== (options.replyQuote ?? null) ||
          JSON.stringify(previous.question_answer) !==
            JSON.stringify(options.questionAnswer ?? null) ||
          Boolean(previous.card_choice) !== Boolean(options.cardChoice) ||
          previous.approval_answer !== (options.approvalAnswer?.approved ?? null) ||
          (options.approvalAnswer && previous.approval_id !== options.approvalAnswer.approvalId) ||
          JSON.stringify((previous.attachments as Artifact[]).map((item) => item.id)) !==
            JSON.stringify(attachments.map((item) => item.id))
        )
          throw messageIdInUse();
        return { threadId: thread.id, turnId: previous.turn_id, messageId: previous.id };
      }
    }
    if (options.sourceId) {
      const prior = (
        await client.query('SELECT id,message_id FROM turns WHERE owner_id=$1 AND source_id=$2', [
          ownerId,
          options.sourceId,
        ])
      ).rows[0];
      if (prior) return { threadId: thread.id, turnId: prior.id, messageId: prior.message_id };
    }
    await messageIntakeSignal(stop, { ...options, threadId: thread.id }, client);
    await assertReplyTarget(client, thread.id, options.replyToMessageId);
    let choiceQuestion: { id: string; session_id: string; background: boolean } | undefined;
    if (options.questionAnswer !== undefined) {
      const submitted = questionAnswerSchema.parse(options.questionAnswer);
      if (
        !options.replyToMessageId ||
        !text.trim() ||
        (options.prompt !== undefined && options.prompt !== text)
      )
        throw httpError('Answer the question with the text you want to send.', 400);
      const question = (
        await client.query(
          `SELECT u.id,u.session_id,u.background,m.answer_choices FROM messages m
          JOIN turns u ON u.id=m.turn_id AND u.owner_id=m.owner_id
          WHERE m.id=$1 AND m.owner_id=$2 AND m.thread_id=$3 AND ${pendingAnswerChoicesSql}`,
          [options.replyToMessageId, ownerId, thread.id],
        )
      ).rows[0];
      if (!question)
        throw Object.assign(httpError('This question is no longer waiting for an answer.', 409), {
          code: 'question_unavailable',
        });
      const choices = answerChoicesSchema.parse(question.answer_choices);
      if ('choiceIds' in submitted) {
        const ids = new Set(submitted.choiceIds);
        const selected = choices.options.filter((option) => ids.has(option.id));
        if (
          ids.size !== submitted.choiceIds.length ||
          selected.length !== ids.size ||
          (!choices.multiple && (selected.length !== 1 || submitted.custom)) ||
          (submitted.custom ? !writtenAnswer(selected, text) : text !== choiceAnswerText(selected))
        )
          throw httpError('Choose an available answer or write your own.', 400);
      }
      choiceQuestion = question;
    }
    if (
      options.replyQuote !== undefined &&
      (!options.replyToMessageId || !options.replyQuote.trim() || options.replyQuote.length > 4000)
    )
      throw httpError('Select a passage of 4,000 characters or fewer.');
    const live = !stop.aborted;
    const confirmed =
      options.questionAnswer || !live
        ? undefined
        : await confirmAction?.accept(
            client,
            {
              ...confirmation,
              threadId: thread.id,
              answer,
              ...(options.approvalAnswer ? { clicked: true } : {}),
            },
            markInserted,
          );
    await assertReplyTarget(client, thread.id, options.replyToMessageId, true);
    if (confirmed && 'turnId' in confirmed) return confirmed;
    if (options.approvalAnswer)
      throw Object.assign(httpError('This approval is no longer waiting for an answer.', 409), {
        code: 'approval_unavailable',
      });
    await localArtifacts.retainArtifacts(
      attachments.map((attachment) => attachment.id),
      client,
    );
    const messageId = options.clientMessageId ?? randomUUID();
    const turnId = randomUUID();
    const taskTarget =
      live &&
      options.replyToMessageId &&
      (await taskReply?.(client, thread.id, options.replyToMessageId));
    const question = live
      ? taskTarget ||
        choiceQuestion ||
        confirmed?.waiting ||
        (
          await client.query(
            `SELECT u.id,u.session_id,u.background FROM turns u JOIN messages m ON m.turn_id=u.id AND m.owner_id=u.owner_id
       WHERE u.owner_id=$1 AND u.thread_id=$2 AND (u.channel=$3 OR $4::uuid IS NOT NULL) AND u.status='waiting' AND u.waiting_reason='question'
         AND m.role='assistant' AND (($4::uuid IS NOT NULL AND m.id=$4) OR ($4::uuid IS NULL AND u.session_id=$2))
         AND m.id=(SELECT q.id FROM messages q WHERE q.turn_id=u.id AND q.owner_id=u.owner_id AND q.role='assistant' ORDER BY q.created_at DESC,q.id DESC LIMIT 1)
         AND NOT ${laterSupersedingTurnSql}
       ORDER BY m.created_at DESC,m.id DESC LIMIT 1`,
            [ownerId, thread.id, channel, options.replyToMessageId ?? null],
          )
        ).rows[0]
      : undefined;
    const sessionId = question?.session_id ?? thread.id;
    const coalesce =
      live &&
      burstCoalesceMs > 0 &&
      !question &&
      !options.questionAnswer &&
      !options.approvalAnswer &&
      sessionId === thread.id &&
      !String(options.sourceId ?? '').startsWith('reaction-reply:');
    const startAfter = coalesce ? new Date(Date.now() + burstCoalesceMs) : null;
    await client.query(
      `INSERT INTO turns(id,owner_id,thread_id,source,source_id,message_id,prompt,channel,session_id,background,parent_turn_id,status,finished_at,withdrawn,start_after)
       VALUES($1,$2,$3,'user',$4,$5,$6,$7,$8,$9,$10,$11,CASE WHEN $11='cancelled' THEN now() END,$11='cancelled',$12)`,
      [
        turnId,
        ownerId,
        thread.id,
        options.sourceId ?? null,
        messageId,
        options.prompt ?? text,
        channel,
        sessionId,
        question?.background ?? false,
        question?.id ?? null,
        live ? 'queued' : 'cancelled',
        startAfter,
      ],
    );
    if (taskTarget) await taskTarget.record(turnId);
    if (live) {
      await confirmAction?.close(client, sessionId, turnId);
      if (
        choiceQuestion &&
        options.replyToMessageId &&
        options.questionAnswer &&
        'choiceIds' in options.questionAnswer
      ) {
        await client.query(
          `UPDATE card_interactions SET status='selected',selected_option_ids=$3::jsonb,updated_at=now()
           WHERE owner_id=$1 AND message_id=$2 AND status='open'`,
          [ownerId, options.replyToMessageId, JSON.stringify(options.questionAnswer.choiceIds)],
        );
      } else {
        await cardInteractions.supersedeSession(client, sessionId, turnId, 'superseded');
      }
    }
    const prepared = (await options.prepareAttachments?.(client, thread.id)) ?? [];
    await client.query(
      "INSERT INTO messages(id,owner_id,role,text,display_text,thread_id,turn_id,attachments,reply_to_message_id,reply_quote,audio_caption,question_answer,card_choice) VALUES($1,$2,'user',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
      [
        messageId,
        ownerId,
        text,
        options.displayText ?? null,
        thread.id,
        turnId,
        JSON.stringify([...attachments, ...prepared]),
        options.replyToMessageId ?? null,
        options.replyQuote ?? null,
        options.audioCaption ?? null,
        options.questionAnswer ? JSON.stringify(options.questionAnswer) : null,
        options.cardChoice === true,
      ],
    );
    if (live) await sendDrain(client, thread.id, startAfter ?? undefined);
    markInserted();
    return { threadId: thread.id, turnId, messageId };
  };
  let result: SubmitUserMessageResult;
  try {
    const persist = async (client: PoolClient) => {
      const result = await submit(client);
      await options.persistSubmission?.(client, result);
      return result;
    };
    result = options.client ? await persist(options.client) : await transaction(persist, pool);
  } catch (error) {
    const { code, constraint } = (error ?? {}) as { code?: string; constraint?: string };
    if (options.clientMessageId && code === '23505' && constraint === 'messages_pkey')
      throw messageIdInUse();
    throw error;
  }
  if (!options.client && inserted) {
    try {
      onAccepted?.(channel);
    } catch {}
  }
  if (!options.client) refresh();
  return result;
}

async function withdraw(
  client: PoolClient,
  turnIds: string[],
  wholeRequest: boolean,
  requireOwnerWords = true,
) {
  if (!turnIds.length) return;
  if (!requireOwnerWords && !wholeRequest) {
    await client.query('UPDATE turns SET withdrawn=true WHERE owner_id=$2 AND id=ANY($1::uuid[])', [
      turnIds,
      ownerId,
    ]);
    return;
  }
  await client.query(
    `WITH RECURSIVE line(id,parent,session_id,start) AS (
       SELECT id,parent_turn_id,session_id,id FROM turns WHERE owner_id=$2 AND id=ANY($1::uuid[])
       UNION
       SELECT p.id,p.parent_turn_id,p.session_id,l.start FROM line l
       JOIN turns p ON $3 AND p.id=l.parent AND p.owner_id=$2 AND p.session_id=l.session_id)
     UPDATE turns t SET withdrawn=true FROM line l
     WHERE t.id=l.id AND EXISTS(SELECT 1 FROM line said JOIN turns c ON c.id=said.id WHERE said.start=l.start
       AND (c.message_id IS NOT NULL OR EXISTS(SELECT 1 FROM messages m WHERE m.owner_id=c.owner_id AND m.turn_id=c.id AND m.role='user')))`,
    [turnIds, ownerId, wholeRequest],
  );
}

export async function cancelTurns(
  client: PoolClient,
  threadId: string,
  scope: {
    sessionId?: string;
    background?: boolean;
    withdrawRequest?: boolean;
    withdrawWholeRequest?: boolean;
  } = {},
  analytics?: CaptureAnalytics,
  actor: 'owner' | 'agent' = 'owner',
) {
  const capture = snapshotAnalytics(analytics);
  if (!scope.sessionId && !scope.background) {
    nextStop.abort();
    nextStop = new AbortController();
  }
  const values = [threadId, ownerId, scope.sessionId ?? null, scope.background ?? false];
  const candidates = await client.query<{ id: string; live: boolean }>(
    `SELECT u.id,u.status<>'waiting' OR NOT ${laterSupersedingTurnSql} AS live FROM turns u
     WHERE u.thread_id=$1 AND u.owner_id=$2 AND ($3::uuid IS NULL OR u.session_id=$3) AND (NOT $4 OR u.session_id<>$1) AND u.status IN ('queued','running','waiting')`,
    values,
  );
  const cancelledIds = candidates.rows.map(({ id }) => id);
  abortTurns(cancelledIds);
  afterCommit(client, () => abortTurns(cancelledIds));
  const current = await client.query(
    "UPDATE turns SET status='cancelled',finished_at=now() WHERE thread_id=$1 AND owner_id=$2 AND ($3::uuid IS NULL OR session_id=$3) AND (NOT $4 OR session_id<>$1) AND status IN ('queued','running','waiting') RETURNING id,session_id",
    values,
  );
  if (actor === 'owner' && scope.withdrawRequest !== false) {
    const stopped = new Set(current.rows.map((row) => row.id as string));
    await withdraw(
      client,
      candidates.rows.flatMap(({ id, live }) => (live && stopped.has(id) ? [id] : [])),
      scope.withdrawWholeRequest !== false,
      scope.withdrawWholeRequest !== false,
    );
  }
  const taskIds = (
    await client.query(
      `SELECT DISTINCT to_jsonb(u)->>'task_id' AS id FROM turns u
       WHERE u.thread_id=$1 AND u.owner_id=$2 AND ($3::uuid IS NULL OR u.session_id=$3) AND (NOT $4 OR u.session_id<>$1)
         AND to_jsonb(u)->>'task_id' IS NOT NULL`,
      values,
    )
  ).rows.map((row) => row.id);
  const tasks = taskIds.length
    ? (
        await client.query(
          "UPDATE tasks SET state='cancelled',closed_at=now(),updated_at=now() WHERE id=ANY($1::uuid[]) AND owner_id=$2 AND state='open' RETURNING title,session_id",
          [taskIds, ownerId],
        )
      ).rows.map((row) => ({ title: row.title as string, sessionId: row.session_id as string }))
    : [];
  if (tasks.length)
    afterCommit(client, () => {
      for (const _task of tasks)
        capture?.({ event: 'task_finished', properties: { status: 'cancelled', actor } });
    });
  return {
    tasks,
    ids: current.rows.map((row) => row.id as string),
    browsers: [
      ...new Set(
        current.rows.map((row) => row.session_id as string).filter((id) => id !== threadId),
      ),
    ],
  };
}

export function abortTurns(ids: string[]) {
  cancelTurnOperations(ids);
  for (const id of ids) running.get(id)?.abort();
}

export async function stopThread(analytics?: CaptureAnalytics) {
  const capture = snapshotAnalytics(analytics);
  const cancelled = await cancellationTransaction(
    async (client) => cancelTurns(client, (await lockThread(client)).id, {}, capture),
    pool,
  );
  abortTurns(cancelled.ids);
  refresh();
  return { browsers: cancelled.browsers };
}

export async function resetThread(expectedThreadId: string, analytics?: CaptureAnalytics) {
  const capture = snapshotAnalytics(analytics);
  const result = await cancellationTransaction(async (client) => {
    const thread = await lockThread(client);
    if (thread.id !== expectedThreadId)
      throw httpError('This conversation has changed. Reload it before clearing messages.');
    const cancelled = await cancelTurns(client, thread.id, {}, capture);
    await client.query('UPDATE threads SET archived_at=now(),updated_at=now() WHERE id=$1', [
      thread.id,
    ]);
    return { cancelled, previousThreadId: thread.id, threadId: (await activeThread(client)).id };
  }, pool);
  abortTurns(result.cancelled.ids);
  const { browsers } = result.cancelled;
  refresh();
  return {
    ok: true,
    threadId: result.threadId,
    previousThreadId: result.previousThreadId,
    browsers,
  };
}

export async function chatRecovery(threadId: string, database: Pool | PoolClient = pool) {
  const { rows } = await database.query<{ turnId: string }>(
    `SELECT u.id AS "turnId" FROM (
       SELECT id,status,context_exhausted,created_at FROM turns
       WHERE owner_id=$1 AND thread_id=$2 AND session_id=$2
       ORDER BY created_at DESC,id DESC LIMIT 1
     ) u JOIN threads th ON th.id=$2 AND th.owner_id=$1 AND th.archived_at IS NULL
     WHERE u.status='failed' AND u.context_exhausted
       AND u.created_at>COALESCE(th.chat_restarted_at,'-infinity')
       AND NOT EXISTS (SELECT 1 FROM turns active WHERE active.owner_id=$1 AND active.thread_id=$2
         AND active.session_id=$2 AND active.status IN ('queued','running'))`,
    [ownerId, threadId],
  );
  return rows[0];
}

export async function restartChatContext(threadId: string, turnId: string) {
  await transaction(async (client) => {
    if (
      (await lockThread(client)).id !== threadId ||
      (await chatRecovery(threadId, client))?.turnId !== turnId
    )
      throw httpError(
        'This chat no longer needs a context restart. Reload it before trying again.',
      );
    await client.query(
      'UPDATE threads SET chat_restarted_at=now(),updated_at=now() WHERE id=$1 AND owner_id=$2',
      [threadId, ownerId],
    );
  }, pool);
  refresh();
  return { ok: true };
}

export const chatClearedMessage =
  'Started a fresh chat. Your tasks, files, accounts and memory are still here. Previous messages are available in search.';

export async function clearChatContext(
  expectedThreadId: string | undefined,
  messageId: string,
  options: { channel?: string; client?: PoolClient; acknowledge?: boolean } = {},
): Promise<SubmitUserMessageResult> {
  const channel = options.channel ?? 'web';
  const clear = async (client: PoolClient) => {
    const thread = await lockThread(client);
    if (expectedThreadId !== undefined && expectedThreadId !== thread.id)
      throw httpError('This conversation changed. Reload it before starting a fresh chat.', 409);
    const previous = (
      await client.query(
        'SELECT m.owner_id,m.thread_id,m.turn_id,u.source_id,u.channel FROM messages m LEFT JOIN turns u ON u.id=m.turn_id WHERE m.id=$1',
        [messageId],
      )
    ).rows[0];
    if (previous) {
      if (
        previous.owner_id !== ownerId ||
        previous.thread_id !== thread.id ||
        previous.source_id !== `clear:${messageId}` ||
        previous.channel !== channel
      )
        throw httpError('This message ID was already used for another request.', 409);
      return { threadId: thread.id, turnId: previous.turn_id as string, messageId };
    }
    afterCommit(client, () => {
      const previous = chatStop;
      chatStop = new AbortController();
      previous.abort(clearedIntakeError());
    });
    await cancelTurns(client, thread.id, { sessionId: thread.id, withdrawRequest: false });
    const turnId = randomUUID();
    await client.query(
      `INSERT INTO turns(id,owner_id,thread_id,session_id,source,source_id,message_id,prompt,channel,status,finished_at)
       VALUES($1,$2,$3,$3,'user',$4,$5,'/clear',$6,'succeeded',now())`,
      [turnId, ownerId, thread.id, `clear:${messageId}`, messageId, channel],
    );
    await client.query(
      'UPDATE threads SET chat_restarted_at=clock_timestamp(),chat_cleared_at=clock_timestamp(),updated_at=now() WHERE id=$1 AND owner_id=$2',
      [thread.id, ownerId],
    );
    await client.query(
      "INSERT INTO messages(id,owner_id,thread_id,turn_id,role,text,created_at) VALUES($1,$2,$3,$4,'user','/clear',clock_timestamp())",
      [messageId, ownerId, thread.id, turnId],
    );
    if (options.acknowledge !== false)
      await client.query(
        "INSERT INTO messages(id,owner_id,thread_id,turn_id,role,text,created_at) VALUES($1,$2,$3,$4,'assistant',$5,clock_timestamp())",
        [randomUUID(), ownerId, thread.id, turnId, chatClearedMessage],
      );

[Showing lines 1-1345 of 3389 (50.0KB limit). Use offset=1346 to continue.]