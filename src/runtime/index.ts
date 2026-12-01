import type { FlightSearch } from '../ports/flights.ts';
import { presentationInputSchema, type Presentation } from '../shared/presentation.ts';
import { proactiveUpdateSchema, sourceReadSchema } from '../shared/proactivity.ts';
import { appPages } from '../shared/app-links.ts';
import { splitQuestion } from '../shared/answer-choices.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import { Value } from '@sinclair/typebox/value';
import { Kind, Type } from '@sinclair/typebox';
import type {
  Agent,
  AgentEvent,
  AgentImage,
  AgentSession,
  AgentSessionOptions,
  AgentTool,
  AgentToolOutcome,
  AgentToolResult,
  BrowserStep,
  Documentation,
  ModelFailure,
  RuntimeContext,
  RuntimeObservation,
  RuntimeResult,
  SkillLibrary,
} from '../ports/agent.ts';
import {
  appConfirmation,
  ContextLimitError,
  ModelRequestError,
  InvalidToolCallsError,
  OutputLimitError,
  ToolFailureError,
} from '../ports/agent.ts';
import type { Computer, Workspace, WorkspaceSession } from '../ports/computer.ts';
import { BrowserActionError } from '../ports/computer.ts';
import { threadIdentity } from '../ports/thread-identity.ts';
import {
  compactHistory,
  compactMemory,
  compactOwnerContext,
  firstInstruction,
  observerInstruction,
  scheduledInstruction,
  ownerContext,
  steeredInstruction,
  systemPrompt,
} from './prompt.ts';
import { untrustedBlock } from '../shared/untrusted.ts';
import { shorten } from '../shared/text.ts';
import { currentUserTime, localResultTimes } from './time-context.ts';
import { connectedTools, mcpNamespaces, nodTools, normalizePresentationInput } from './tools.ts';
import type { ReplyDelivery, Turn } from './turn.ts';
import type { ExecutionScope, WorkspaceCommandRecord } from '../shared/execution.ts';
import type { MemoryBrief } from '../ports/memory-recall.ts';
import { delimit } from './untrusted.ts';

const imageBytes = (5 * 1024 * 1024 * 3) / 4;
const invalidToolCall =
  /^(?:Validation failed for tool |Invalid (?:arguments for tool |[\w ]+ (?:input[.:]|arguments(?: at|[.:])))|Tool \S+ not found)/;
const repeatedToolFailure =
  /^(?:This source (?:failed during this check|check has reached its read limit)|Nod could not confirm it was still on the page and control it checked|(?:This connected|The selected) account changed\.|The trust check couldn|The action review model is unavailable|Nod could not write an accurate confirmation|The workspace command did not run)/;
function toolProgress() {
  const failures = new Map<string, { count: number; error: string }>();
  const failed = () => [...failures].find(([, failure]) => failure.count >= 5);
  return {
    rejected(name: string) {
      const failure = failures.get(name);
      return Boolean(failure && invalidToolCall.test(failure.error));
    },
    failure(redact: (text: string) => string) {
      const stop = failed();
      if (!stop) return;
      const [name, { error }] = stop;
      const message = redact(
        `The ${name} tool failed five times without a successful call. Last failure: ${error}`,
      );
      return invalidToolCall.test(error)
        ? new InvalidToolCallsError(message)
        : new ToolFailureError(message);
    },
    stopped(results: AgentToolOutcome[] = []) {
      for (const result of results) {
        if (result.error === undefined) failures.delete(result.name);
        else if (invalidToolCall.test(result.error) || repeatedToolFailure.test(result.error)) {
          failures.set(result.name, {
            count: (failures.get(result.name)?.count ?? 0) + 1,
            error: result.error,
          });
        }
      }
      return failed() !== undefined;
    },
  };
}
function withoutCard(error: { path: string; schema: unknown }, params: unknown) {
  if (
    error.path !== '/presentation' ||
    (error.schema as Record<symbol, unknown>)[Kind] !== 'NodPresentation'
  )
    return;
  if (!params || typeof params !== 'object' || Array.isArray(params)) return;
  const { presentation, ...rest } = params as Record<string, unknown>;
  if (typeof rest.text !== 'string' || !rest.text.trim()) return;
  if (!presentation || typeof presentation !== 'object' || Array.isArray(presentation)) return;
  if ('pick' in presentation) return;
  return rest;
}
function withNote(output: unknown, note: string) {
  if (isToolResult(output))
    return { ...output, content: [...output.content, { type: 'text' as const, text: note }] };
  return output && typeof output === 'object' && !Array.isArray(output)
    ? { ...output, note }
    : { result: output, note };
}
const inlineChars = 40_000;
const imageBudget = 16 * 1024 * 1024;
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/webp']);
const parentTools = new Set([
  'computer',
  'sign_in',
  'pay',
  'ask_user',
  'send_message',
  'create_audio',
  'manage_apps',
  'task',
]);
const parallelTools = new Set([
  'nod',
  'flights',
  'delegate',
  'share_file',
  'create_audio',
  'skills',
  'apps',
  'memory',
  'react_to_message',
]);
const orderedTools = new Set([
  'apps',
  'files',
  'computer',
  'memory',
  'nod',
  'skills',
  'read_source',
  'proactive_issue',
]);
const admissions = new AsyncLocalStorage<{
  asked: boolean;
  admit(asks: boolean, read?: boolean): Promise<void>;
}>();
const nestedCalls = new AsyncLocalStorage<boolean>();
const browserTools = new Set(['browser', 'browser_run', 'sign_in', 'pay']);
const confirmationNotice = 'The confirmation question is in chat. Wait for the reply.';
const reportingTools = new Set(['ask_user', 'send_message', 'share_file']);
const reportingTaskActions = new Set(['finish', 'list', 'stop', 'update']);
const limitActions = new Set(['usage_get', 'limits_update']);
const dollars = (value: number) => `$${Number.isInteger(value) ? value : value.toFixed(2)}`;
const delimitedTools = new Set([
  'read_source',
  'proactive_issue',
  'apps',
  'files',
  'computer',
  'delegate',
  'browser',
  'browser_run',
  'sign_in',
  'web_search',
  'fetch_content',
  'get_search_content',
  'source_check',
  'codemode',
  'flights',
]);
export function webTarget(name: string, params: unknown, redact: (text: string) => string) {
  const input = (params ?? {}) as Record<string, unknown>;
  const first = (one: unknown, many: unknown) =>
    [one, ...(Array.isArray(many) ? many : [])].find(
      (value): value is string => typeof value === 'string' && value.trim() !== '',
    );
  if (name === 'web_search') {
    const query = first(input.query, input.queries);
    if (!query) return {};
    const text = redact(query)
      .replace(/(^|\s)-?(?:[a-z]+:|site\.)\S+/gi, ' ')
      .replace(/["“”]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    return text ? { detail: shorten(text, 40) } : {};
  }
  if (name !== 'fetch_content') return {};
  const url = first(input.url, input.urls);
  if (!url || !URL.canParse(url)) return {};
  return { site: new URL(url).hostname.replace(/^www\./, '') };
}

function textResult(value: unknown): AgentToolResult {
  return {
    content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
    details: {},
  };
}

const commandOutputChars = 16_000;
const omittedOutput = '[Earlier output omitted]\n';

function commandOutput(redact: (text: string) => string, text: string) {
  const safe = redact(text);
  return safe.length > commandOutputChars
    ? `${omittedOutput}${safe.slice(-(commandOutputChars - omittedOutput.length))}`
    : safe;
}

function isToolResult(value: unknown): value is AgentToolResult {
  const content = value && typeof value === 'object' && (value as AgentToolResult).content;
  return (
    Array.isArray(content) &&
    content.every((part: unknown) => {
      const item = part as Record<string, unknown> | null;
      return (
        (item?.type === 'text' && typeof item.text === 'string') ||
        (item?.type === 'image' &&
          typeof item.data === 'string' &&
          typeof item.mimeType === 'string')
      );
    })
  );
}

function withFolders(session: WorkspaceSession, path: string, folders: string[]): WorkspaceSession {
  let created: Promise<void> | undefined;
  const ensure = (signal?: AbortSignal) =>
    (created ??= session
      .exec(`mkdir -p -- ${folders.map((folder) => `'${folder}'`).join(' ')}`, { signal })
      .then((result) => {
        if (result.exitCode)
          throw new Error(
            `Nod could not create the working folders for this work (exit code ${result.exitCode}).`,
          );
      })
      .catch((error) => {
        created = undefined;
        throw error;
      }));
  return {
    ...session,
    path,
    exec: async (command, options) => {
      await ensure(options?.signal);
      return session.exec(command, options);
    },
    ...(session.runConnectedCli
      ? {
          runConnectedCli: async (cli, args, environment, timeoutSeconds) => {
            await ensure();
            return session.runConnectedCli!(cli, args, environment, timeoutSeconds);
          },
        }
      : {}),
  };
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  work.catch(() => {});
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export function createAgentRuntime(dependencies: {
  agent: Agent;
  computer: Computer;
  workspace: Workspace;
  skills?: SkillLibrary;
  documentation?: Documentation;
  flights?: FlightSearch;
  redactError?(text: string): string;
  redactCommand?(text: string): string;
  observe?(turnId: string, event: RuntimeObservation): void;
  keepWarm?(threadId: string): Promise<boolean>;
  prepareMemory?(
    context: RuntimeContext,
    execution: ExecutionScope & { onEvent(event: AgentEvent): void },
    canContinue: () => boolean,
  ): Promise<MemoryBrief | undefined>;
  withExecution?<T>(
    execution: ExecutionScope & { onEvent(event: AgentEvent): void },
    work: () => T,
  ): T;
  analyzeImages?(
    images: AgentImage[],
    request: string,
    signal: AbortSignal,
    execution: ExecutionScope & { onEvent(event: AgentEvent): void },
  ): Promise<string | undefined>;
}) {
  const { agent, computer, skills } = dependencies;
  const activeTurns = new Map<string, { abort(): void; done: Promise<void> }>();
  let disposed = false;
  let disposal: Promise<void> | undefined;
  const completedDisposals = new Set<string>();

  async function runTurn(input: RuntimeContext): Promise<RuntimeResult> {
    if (disposed) throw new Error('The runtime has stopped.');
    threadIdentity(input.threadId);
    if (activeTurns.has(input.turnId)) throw new Error('This turn is already active.');
    const lifecycle = new AbortController();
    const context = { ...input, signal: AbortSignal.any([input.signal, lifecycle.signal]) };
    const { signal, threadId } = context;
    const sessionId = threadIdentity(context.sessionId);
    const browserId = sessionId;
    const execution: ExecutionScope = {
      threadId,
      sessionId,
      turnId: context.turnId,
      runId: context.turnId,
      browserId,
    };
    let finished!: () => void;
    const done = new Promise<void>((resolve) => {
      finished = resolve;
    });
    let browsed = false;
    let session: AgentSession | undefined;
    let status: RuntimeResult['status'] = 'succeeded';
    let waitingForUser = false;
    let waitingFor: RuntimeResult['waitingFor'];
    let waitingMessage: string | undefined;
    let answerChoices: RuntimeResult['answerChoices'];
    const sites = new Map<string, string>();
    let stopped = false;
    let modelError: string | undefined;
    let contextExhausted = false;
    let modelFailure: ModelFailure | undefined;
    let modelIncomplete: 'output' | 'context' | undefined;
    const progress = toolProgress();
    let completed = false;
    let lastReply = '';
    let lastReplyTo: string | null | undefined;
    let lastPresentation = '';
    let fallbackNoted: string | undefined;
    let checkInSpent = context.checkIn?.spentUsd ?? 0;
    let checkInPlan = context.checkIn?.planUsd ?? 0;
    let checkInBlocked = false;
    let checkInStrikes = 0;
    let checkInStopped = false;
    const overBudget = () =>
      context.checkIn !== undefined && checkInSpent >= context.checkIn.budgetUsd;
    const countUsage = (event: AgentEvent) => {
      const usage =
        event.type === 'model_usage'
          ? event
          : event.type === 'provider_usage'
            ? event.usage
            : undefined;
      if (usage) {
        checkInSpent += usage.costUsd ?? usage.estimateUsd ?? 0;
        if (usage.costUsd == null) checkInPlan += usage.estimateUsd ?? 0;
      }
    };
    const checkInUsed = () => {
      const plan = Math.min(checkInPlan, checkInSpent);
      if (plan < 0.005) return dollars(checkInSpent);
      return checkInSpent - plan < 0.005
        ? `${dollars(checkInSpent)} of ChatGPT plan usage at API prices`
        : `${dollars(checkInSpent)} (${dollars(plan)} of it ChatGPT plan usage at API prices)`;
    };
    let pendingReplies = Promise.resolve();
    const persistedStreams = new Set<string>();
    let streamId: string | undefined;
    let bufferedText = '';
    let streamedText = '';
    let streamSubmitted = false;
    let speakNext = !context.taskContext;
    let owed: string[] = [];
    let owedRefused = false;
    let spoke = false;
    let waitingReplyTo: string | undefined;
    let answered = false;
    let lastNote = '';
    let reported = false;
    let finalDelivered = false;
    let requestRevision = 0;
    let taskStartRevision: number | undefined;
    const activeToolCalls = new Set<Promise<unknown>>();
    const observe = (event: RuntimeObservation) => {
      if (signal.aborted && !(event.type === 'tool_end' && event.status === 'cancelled')) return;
      try {
        dependencies.observe?.(context.turnId, event);
      } catch {}
    };
    const children = new Set<AgentSession>();
    const abortSession = () => {
      for (const child of [session, ...children])
        void Promise.resolve()
          .then(() => child?.abort())
          .catch(() => {});
    };
    const abort = () => {
      stopped = true;
      lifecycle.abort();
      abortSession();
    };
    activeTurns.set(context.turnId, { abort, done });
    signal.addEventListener('abort', abort, { once: true });

    const coordinator = !context.taskContext && !context.background && !context.proactivity;
    let taskResult = '';
    let screened = false;
    const speaks = !context.proactivity && (!context.background || Boolean(context.taskContext));
    const stripToolMarkup = (text: string) =>
      text
        .replace(/<invoke\b[\s\S]*?(?:<\/invoke>|$)/gi, '')
        .replace(/<\/?(?:invoke|parameter|function_calls|antml:[a-z_]+)\b[^>]*>/gi, '')
        .replace(/[\u200b\ufeff]+$/g, '')
        .trim();
    const words = (text: string) => new Set(text.match(/[\p{L}\p{N}]+/gu) ?? []);
    const restates = (text: string, earlier: string) => {
      if (text === earlier) return true;
      if (!earlier) return false;
      const lower = (set: Set<string>) => new Set([...set].map((word) => word.toLowerCase()));
      const [a, b] = [lower(words(text)), lower(words(earlier))];
      if (a.size < 6 || !b.size) return false;
      for (const word of a) if (!b.has(word)) return false;
      return true;
    };
    const deliverReply = async (
      text: string,
      id?: string,
      replyToMessageId?: string | null,
      presentation?: Presentation,
      handoff?: boolean,
    ): Promise<ReplyDelivery> => {
      signal.throwIfAborted();
      const trimmed = stripToolMarkup(text);
      const visual = presentation ? JSON.stringify(presentation) : '';
      const outcome: ReplyDelivery['presentation'] = presentation ? 'original' : 'none';
      const sameTarget = !replyToMessageId || !lastReplyTo || replyToMessageId === lastReplyTo;
      if (
        (!trimmed && !visual) ||
        (sameTarget && restates(trimmed, lastReply) && (!visual || visual === lastPresentation))
      )
        return { delivered: false, presentation: outcome };
      if (handoff) await context.reply(trimmed, id, replyToMessageId, presentation, true);
      else await context.reply(trimmed, id, replyToMessageId, presentation);
      lastPresentation = visual;
      lastReplyTo = replyToMessageId;
      if (id) persistedStreams.add(id);
      lastReply = trimmed;
      return { delivered: true, presentation: outcome };
    };
    const reply = deliverReply;
    const answerFirst = (question = false) => {
      if (!owed.length || owedRefused || !speaks) return;
      owedRefused = true;
      throw new Error(
        `Not run, and no question was asked: the owner's latest messages have no answer yet. ${question ? 'Answer anything else they asked first with send_message (or one short lead line before the question), keep the question short, and call this again. If the question is all they need, call it again unchanged' : 'Answer them in text now, then call this again'}.`,
      );
    };
    let unreadRefused = -1;
    const unread = async () =>
      speaks && Boolean(context.hasQueuedMessages) && (await context.hasQueuedMessages!());
    const readFirst = async () => {
      if (unreadRefused === requestRevision || !(await unread())) return;
      unreadRefused = requestRevision;
      throw new Error(
        'Not run, and no question was asked: the owner sent new messages you have not read yet. They follow this result; read them, then ask only if you still need to.',
      );
    };
    let handoffBrowserId: string | undefined;
    let deferredPause:
      | {
          reason: Parameters<Turn['pause']>[0];
          message?: string;
          choices?: Parameters<Turn['pause']>[2];
          replyToMessageId?: string;
        }
      | undefined;
    let pausePromise: Promise<void> | undefined;
    const commitPause = async (
      reason: Parameters<Turn['pause']>[0],
      message?: string,
      choices?: Parameters<Turn['pause']>[2],
      replyToMessageId?: string,
    ) => {
      if (browsed) {
        const hold = computer.hold(browserId, true);
        if (reason === 'browser') await hold;
        else await hold.catch(() => {});
      }
      status = reason === 'credentials' ? 'waiting_credentials' : 'waiting_user';
      waitingFor = reason === 'browser' ? 'question' : reason;
      waitingMessage = message;
      waitingReplyTo = reason === 'question' ? replyToMessageId : undefined;
      answerChoices = reason === 'question' ? choices : undefined;
      if (reason === 'browser') handoffBrowserId = browserId;
      stopped = true;
      abortSession();
    };
    const pause: Turn['pause'] = async (reason, message, choices, options) => {
      if (reason === 'question') {
        if (!options?.answered && !splitQuestion(message ?? '').lead) answerFirst(true);
        if (options?.answered && options.deferred && (await unread())) return false;
        await readFirst();
      }
      if (options?.deferred) {
        deferredPause = {
          reason,
          message,
          choices,
          replyToMessageId: options.replyToMessageId,
        };
        return true;
      }
      deferredPause = undefined;
      await commitPause(reason, message, choices, options?.replyToMessageId);
      return true;
    };
    const confirm = async (result: unknown) => {
      if (!(result && typeof result === 'object' && appConfirmation in result)) return result;
      const gate = admissions.getStore();
      if (gate) gate.asked = true;
      await pause('approval');
      return confirmationNotice;
    };

    const flushText = () => {
      if (bufferedText && !stopped && speaks) {
        if ((speakNext || owed.length) && (taskStartRevision !== requestRevision || owed.length))
          context.delta(bufferedText, (streamId ??= randomUUID()));
        streamedText += bufferedText;
      }
      bufferedText = '';
    };
    const queueStreamReply = (text: string, id: string) => {
      streamSubmitted = true;
      if (!context.taskContext) {
        spoke = true;
      }
      pendingReplies = pendingReplies
        .then(async () => {
          await reply(text, id);
        })
        .finally(() => {
          if (!persistedStreams.delete(id)) context.delta('', id, true);
        });
      void pendingReplies.catch(() => {});
    };
    const completeStream = () => {
      flushText();
      if (streamId && speaks && !streamSubmitted) context.delta('', streamId, true);
      streamId = undefined;
      streamedText = '';
      streamSubmitted = false;
    };

    const spill = async (text: string) => {
      if (text.length <= inlineChars) return text;
      if (dependencies.workspace.available?.() === false) return text.slice(0, inlineChars);
      const name = `${randomUUID()}-error.txt`;
      try {
        await dependencies.workspace.writeArtifact(threadId, name, Buffer.from(text), signal);
        return `${text.slice(0, 2000)}\nThe full error is saved in the workspace file ${context.taskContext ? `/workspace/${threadId}/${name}` : name}. Read it there.`;
      } catch {
        return text.slice(0, inlineChars);
      }
    };
    const assertActive = () => {
      signal.throwIfAborted();
      if (stopped || status !== 'succeeded') throw new Error('This execution segment has stopped.');
      if (finalDelivered) throw new Error('The final answer is already delivered.');
    };
    const servers = new Map(
      mcpNamespaces(context.mcpServers ?? []).map(({ server, namespace }) => [
        namespace,
        server.name,
      ]),
    );
    const computerApps = new Map<string, string>();
    const refSnapshot = (ref: unknown) => /^@?([^:\s]+):/.exec(String(ref ?? ''))?.[1];
    const learnComputerApps = (params: unknown, output: unknown) => {
      const { action, pid } = (params ?? {}) as { action?: unknown; pid?: unknown };
      const found = (output ?? {}) as {
        apps?: { pid?: unknown; bundle?: unknown; name?: unknown }[];
        pid?: unknown;
        bundle?: unknown;
        name?: unknown;
      };
      for (const app of action === 'apps' ? (found.apps ?? []) : action === 'open' ? [found] : [])
        if (typeof app.name === 'string') {
          computerApps.set(`pid:${app.pid}`, app.name);
          computerApps.set(`bundle:${app.bundle}`, app.name);
        }
      const app = computerApps.get(`pid:${pid}`);
      if (app && (action === 'snapshot' || action === 'find'))
        for (const [, snapshot] of JSON.stringify(output ?? '').matchAll(/@([a-z0-9]+):e\d/gi))
          computerApps.set(`ref:${snapshot}`, app);
    };
    const appName = (name: string, params: unknown) => {
      if (name.startsWith('mcp__')) return servers.get(name.split('__')[1]);
      if (name === 'files') return 'local files';
      if (name === 'computer') {
        const { pid, bundle, ref } = (params ?? {}) as Record<string, unknown>;
        return (
          computerApps.get(`ref:${refSnapshot(ref)}`) ??
          computerApps.get(`pid:${pid}`) ??
          computerApps.get(`bundle:${bundle}`)
        );
      }
      if (name !== 'apps') return undefined;
      const { action, args } = (params ?? {}) as {
        action?: unknown;
        args?: { connectionId?: unknown };
      };
      if (typeof action !== 'string' || action === 'SEARCH_TOOLS') return undefined;
      const apps = context.connectedApps ?? [];
      return (
        apps.find((app) => app.connectionId && app.connectionId === args?.connectionId) ??
        apps.find((app) => action.startsWith(`${app.slug.toUpperCase()}_`))
      )?.name;
    };
    const guard = (
      name: string,
      params: unknown,
      execute: () => Promise<unknown>,
      { nested = false, execution: source = execution } = {},
    ): Promise<AgentToolResult> => {
      const label = name.replaceAll('_', ' ');
      const pending = (async () => {
        assertActive();
        const revision = requestRevision;
        if (context.proactivity) {
          const safe =
            name === 'read_source' ||
            name === 'proactive_issue' ||
            name === 'task' ||
            (name === 'ask_user' && overBudget()) ||
            (name === 'memory' &&
              [
                'memory_read',
                'memory_find',
                'history_search',
                'notification_preferences_get',
              ].includes(String((params as { action?: unknown })?.action)));
          if (!safe)
            throw new Error(
              'This tool is unavailable in proactive work. Only supported reads and private preparation are allowed.',
            );
        }
        if (
          context.spendingLimitReached &&
          !reportingTools.has(name) &&
          !(name === 'nod' && limitActions.has(String((params as { action?: unknown })?.action)))
        )
          throw new Error(
            `The owner's ${dollars(context.spendingLimitReached.monthlyUsd)} monthly spending limit is reached, so only changing spending limits and replying work now.`,
          );
        if (
          overBudget() &&
          !reportingTools.has(name) &&
          !(
            name === 'task' &&
            reportingTaskActions.has(String((params as { action?: unknown }).action))
          )
        ) {
          if (source === execution) checkInBlocked = true;
          throw new Error(
            `This work has passed the ${dollars(context.checkIn!.budgetUsd)} check-in since the owner's last message.${checkInPlan >= 0.005 ? ' Some of it is ChatGPT plan usage counted at API prices, which costs the owner nothing extra; write {plan} where you state that part.' : ''} Do no more work now. Call ask_user to state the cost and what continuing would do, then ask whether to keep going. Write {spent} exactly where the question states what this work has used; Nod puts in the current amount when it asks. Follow the shared reporting rules for any result you include.`,
          );
        }
        const id = randomUUID();
        const started = performance.now();
        const eventLabel =
          (name === 'browser' || name === 'computer') &&
          typeof (params as { action?: unknown })?.action === 'string'
            ? `${label} ${(params as { action: string }).action}`
            : label;
        const redactCommand = name === 'bash' ? dependencies.redactCommand : undefined;
        const commandLine = (params as { command?: unknown } | null)?.command;
        const command =
          redactCommand && typeof commandLine === 'string'
            ? redactCommand(commandLine).slice(0, 4000)
            : undefined;
        const event = (record?: WorkspaceCommandRecord) => {
          const web = webTarget(name, params, dependencies.redactError ?? String);
          const site =
            browserTools.has(name) && sites.has(source.browserId)
              ? sites.get(source.browserId)
              : (appName(name, params) ?? web.site);
          return {
            execution: source,
            callId: id,
            ...(site ? { site } : {}),
            ...(web.detail ? { detail: web.detail } : {}),
            ...(record && command !== undefined ? { command: record } : {}),
          };
        };
        const end = (fields: {
          status: 'succeeded' | 'failed' | 'cancelled';
          output?: unknown;
          error?: string;
        }) =>
          observe({
            execution: source,
            type: 'tool_end',
            id,
            name,
            ...fields,
            finishedAt: new Date().toISOString(),
            durationMs: performance.now() - started,
          });
        observe({
          execution: source,
          type: 'tool_start',
          id,
          name,
          input: params,
          startedAt: new Date().toISOString(),
        });
        const catalogResult =
          name === 'manage_apps' && (params as { action?: unknown })?.action === 'discover';
        let result: AgentToolResult;
        try {
          assertActive();
          await untilAborted(pendingReplies, signal);
          assertActive();
          await context.emit('tool_start', label, event({ command }));
          assertActive();
          const output = await untilAborted(nestedCalls.run(nested, execute), signal);
          signal.throwIfAborted();
          if (name === 'computer') learnComputerApps(params, output);
          if (
            name === 'send_message' &&
            (params as { intent?: unknown } | null)?.intent === 'final'
          ) {
            const delivery = output as ReplyDelivery;
            if (delivery.delivered && revision === requestRevision) finalDelivered = true;
          }
          if (
            name === 'send_message' ||
            name === 'create_audio' ||
            (name === 'task' &&
              ['start', 'reply'].includes(String((params as { action?: unknown } | null)?.action)))
          )
            reported = true;
          if (
            name === 'task' &&
            ['start', 'reply'].includes(String((params as { action?: unknown } | null)?.action))
          ) {
            taskStartRevision = revision;
            const request = (params as { request?: unknown }).request;
            owed = owed.filter((owedId) => owedId !== request);
          }
          const { commandOutput: fullOutput, ...toolResult } = isToolResult(output)
            ? output
            : textResult(output);
          result = toolResult;
          if (!stopped)
            await context.emit(
              'tool_complete',
              eventLabel,
              event(
                redactCommand && {
                  ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
                  output: commandOutput(
                    redactCommand,
                    fullOutput ??
                      result.content
                        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
                        .join('\n'),
                  ),
                },
              ),
            );
          const notice =
            output === confirmationNotice ||
            (name === 'browser_run' &&
              typeof output === 'object' &&
              output !== null &&
              Object.keys(output).join() === 'steps,stopped,result' &&
              (output as { result?: unknown }).result === confirmationNotice);
          if (
            !nested &&
            !notice &&
            (delimitedTools.has(name) || name.startsWith('mcp__') || catalogResult)
          )
            result = delimit(
              name,
              result,
              name === 'apps' ||
                name === 'computer' ||
                name === 'read_source' ||
                name === 'proactive_issue' ||
                name === 'codemode' ||
                name.startsWith('mcp__')
                ? context.timeZone
                : undefined,
            );
          else if (!nested && !notice) {
            const times = localResultTimes(
              result.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])),
              context.timeZone,
            );
            if (times)
              result = { ...result, content: [{ type: 'text', text: times }, ...result.content] };
          }
          end({ status: 'succeeded', output: fullOutput === undefined ? output : toolResult });
        } catch (error) {
          if (!stopped)
            await context
              .emit(
                'tool_failed',
                eventLabel,
                event(
                  redactCommand && {
                    output: commandOutput(
                      redactCommand,
                      error instanceof Error ? error.message : String(error),
                    ),
                  },
                ),
              )
              .catch(() => {});
          const browserFailure = error instanceof BrowserActionError ? error.message : undefined;
          const failure = signal.aborted
            ? 'The action was cancelled.'
            : await spill(
                (dependencies.redactError ?? String)(
                  browserFailure ?? (error instanceof Error ? error.message : String(error)),
                ),
              );
          end({ status: signal.aborted ? 'cancelled' : 'failed', error: failure });
          if (
            !signal.aborted &&
            !stopped &&
            status === 'succeeded' &&
            name === 'browser' &&
            (params as { action?: unknown }).action === 'click' &&
            error instanceof BrowserActionError &&
            error.code === 'browser_click_intercepted'
          )
            return textResult({ status: 'blocked', code: error.code, message: browserFailure });
          throw new Error(failure);
        }
        signal.throwIfAborted();
        return result;
      })();
      activeToolCalls.add(pending);
      void pending.finally(() => activeToolCalls.delete(pending)).catch(() => {});
      return pending;
    };
    try {
      signal.throwIfAborted();
      const screenSources = () =>
        context.proactivity?.screen?.(
          {
            notificationRule: context.notificationRule ?? null,
            rules: context.rules ?? null,
            memory: context.memory ?? '',
            timeZone: context.timeZone ?? null,
          },
          signal,
          () => !overBudget(),
        );
      const screening = await untilAborted(
        Promise.resolve(
          dependencies.withExecution
            ? dependencies.withExecution({ ...execution, onEvent: countUsage }, screenSources)
            : screenSources(),
        ),
        signal,
      );
      const sourceReads = Array.isArray(screening)
        ? delimit('read_source', textResult(screening), context.timeZone)
            .content.map((part) => (part.type === 'text' ? part.text : ''))
            .join('\n')
        : undefined;
      if (screening === true) {
        await context.emit('source_screened', '', { execution });
        completed = screened = true;
        return { status };
      }
      if (dependencies.prepareMemory && !overBudget() && !context.spendingLimitReached) {
        context.memoryBrief = await untilAborted(
          dependencies.prepareMemory(
            context,
            { ...execution, onEvent: countUsage },
            () => !stopped && !overBudget(),
          ),
          signal,
        );
        signal.throwIfAborted();
        if (overBudget())
          throw new Error(
            `This work has used ${checkInUsed()}, past the ${dollars(context.checkIn!.budgetUsd)} check-in. Reply to keep going.`,
          );
      }
      await mkdir(context.workspacePath, { recursive: true, mode: 0o700 });
      const rootWorkspace = dependencies.workspace.open(context);
      let workspace = rootWorkspace;
      if (context.taskContext) {
        const path = `${rootWorkspace.path}/tasks/${context.taskContext.id}`;
        workspace = withFolders(rootWorkspace, path, [
          `${path}/drafts`,
          `${path}/outputs`,
          `${rootWorkspace.path}/shared`,
        ]);
      }
      const browser: Computer = {
        ...computer,
        act: (id, action, actionSignal) =>
          computer.act(
            id,
            { ...action, timeZone: context.timeZone, locale: context.locale },
            actionSignal,
          ),
      };
      let decided = Promise.resolve(false);
      const admission = () => {
        const earlier = decided;
        let decide!: (asks: boolean) => void;
        const own = new Promise<boolean>((resolve) => {
          decide = resolve;
        });
        decided = Promise.all([earlier, own]).then(([before, asks]) => before || asks);
        const gate = {
          asked: false,
          admit: async (asks: boolean, read = false) => {
            if (asks) {
              answerFirst();
              await readFirst();
            }
            if (!asks) decide(false);
            if (!read && (await earlier))
              throw new Error(
                "Not run, and no question was asked for it: an earlier call in this step is waiting for the owner's answer. Call it again after they answer.",
              );
          },
        };
        return { gate, settle: () => decide(gate.asked) };
      };
      const sandboxTool =
        (source: ExecutionScope, cwd: string): AgentSessionOptions['runTool'] =>
        (name, params, run, options) => {
          const admitted = name === 'bash' ? admission() : undefined;
          const pending = guard(
            name,
            params,
            async () => {
              if (!admitted) return run();
              await admitted.gate.admit(false);
              assertActive();
              const input = params as { command?: unknown; timeout?: unknown };
              if (
                typeof input?.command !== 'string' ||
                (input.timeout !== undefined &&
                  (typeof input.timeout !== 'number' || !Number.isFinite(input.timeout)))
              )
                throw new Error('The workspace command or timeout is invalid.');
              return untilAborted(run(signal), signal);
            },
            { ...options, execution: source },
          );
          return admitted ? pending.finally(admitted.settle) : pending;
        };
      const bind = (turn: Turn, take: () => Promise<unknown>): AgentTool[] =>
        [
          ...nodTools(turn, skills, dependencies.documentation, dependencies.flights),
          ...(context.proactivity ? [] : connectedTools(turn)),
        ]
          .filter(
            (tool) =>
              !context.proactivity ||
              ['read_source', 'proactive_issue', 'memory', 'task', 'ask_user'].includes(tool.name),
          )
          .map((tool): AgentTool => {
            const { name, execute } = tool;
            const description =
              context.proactivity && name === 'memory'
                ? 'Read owner context. memory_read {path}, memory_find {query,area?}, history_search {query?,from?,to?,before?,around?}, and notification_preferences_get {} are the only available actions. Memory is context, not source evidence or permission.'
                : tool.description;
            const parameters =
              context.proactivity && name === 'memory'
                ? Type.Object(
                    {
                      action: Type.Union(
                        [
                          'memory_read',
                          'memory_find',
                          'history_search',
                          'notification_preferences_get',
                        ].map((action) => Type.Literal(action)),
                      ),
                      args: Type.Record(Type.String(), Type.Unknown()),
                    },
                    { additionalProperties: false },
                  )
                : tool.parameters;
            const deferredByRole = coordinator && (name === 'computer' || name === 'files');
            const eager = Boolean(tool.eager && !deferredByRole);
            const deferred = (tool as Partial<Pick<AgentTool, 'deferred'>>).deferred;
            return {
              name,
              description,
              parameters,
              ...(eager ? { eager: true } : {}),
              ...(tool.companions ? { companions: tool.companions } : {}),
              ...(deferred ? { deferred } : {}),
              parallel: Boolean(deferred) || parallelTools.has(name),
              ...(name === 'send_message' || name === 'react_to_message' ? { early: true } : {}),
              execute: async (params, options) => {
                assertActive();
                if (browserTools.has(name)) await take();
                assertActive();
                const admitted = deferred || orderedTools.has(name) ? admission() : undefined;
                const run = () =>
                  guard(
                    name,
                    params,
                    async () => {
                      if (!deferred && !Value.Check(parameters, params)) {
                        const error = Value.Errors(parameters, params).First();
                        const schema =
                          error &&
                          {
                            NodPresentation: presentationInputSchema,
                            NodSourceRead: sourceReadSchema,
                            NodProactiveIssue: proactiveUpdateSchema,
                          }[error.schema[Kind]];
                        if (schema) {
                          const parsed = schema.safeParse(
                            error.schema[Kind] === 'NodPresentation'
                              ? normalizePresentationInput(error.value)
                              : error.value,
                          );
                          const issue = !parsed.success ? parsed.error.issues[0] : undefined;
                          if (issue) {
                            const problem = `${[error.path, ...issue.path].join('/')}: ${issue.message}`;
                            const textOnly = progress.rejected(name)
                              ? withoutCard(error, params)
                              : undefined;
                            if (textOnly && Value.Check(parameters, textOnly))
                              return withNote(
                                await execute(textOnly),
                                `The message was delivered without its card, because the card was still invalid at ${problem}. Do not send it again. Read visual-replies before the next card.`,
                              );
                            throw new Error(
                              `Invalid ${name} arguments at ${problem}${error.schema[Kind] === 'NodPresentation' ? `. Correct the presentation and call ${name} again; read visual-replies for its current schema.` : ''}`,
                            );
                          }
                        }
                        throw new Error(
                          `Invalid ${name} arguments${error ? ` at ${error.path || '/'}: ${error.message}` : ''}.`,
                        );
                      }
                      return execute(params);
                    },
                    { execution: turn.execution, nested: Boolean(options?.nested) },
                  );
                return admitted
                  ? admissions.run(admitted.gate, run).finally(admitted.settle)
                  : run();
              },
            };
          });
      const system =
        context.proactivity?.instructions ??
        systemPrompt(
          workspace,
          dependencies.skills,
          context.taskContext,
          context.background,
          false,
          context.identity?.text,
        );
      const compactInstructions = {
        systemPrompt:
          context.proactivity?.instructions ??
          systemPrompt(
            workspace,
            dependencies.skills,
            context.taskContext,
            context.background,
            true,
            context.identity?.text,
          ),
        ownerContext: compactOwnerContext(context),
      };
      const ownerGate = () =>
        admissions.getStore()?.admit ??
        (async (asks: boolean) => {
          if (!asks) return;
          answerFirst();
          await readFirst();
        });
      const shared = {
        context: {
          ...context,
          requestCredential: (input: Parameters<RuntimeContext['requestCredential']>[0]) =>
            context.requestCredential(input, ownerGate()),
          ...(context.requestPayment
            ? {
                requestPayment: (input: unknown) => context.requestPayment!(input, ownerGate()),
              }
            : {}),
          integration: (
            action: string,
            args: Record<string, unknown>,
            callSignal?: AbortSignal,
            admit?: (asks: boolean, read?: boolean) => Promise<void>,
          ) => {
            const gate = admissions.getStore()?.admit;
            return context.integration(
              action,
              args,
              callSignal,
              admit
                ? async (asks: boolean, read?: boolean) => {
                    await admit(asks, read);
                    await gate?.(asks, read);
                  }
                : gate,
              nestedCalls.getStore(),
            );
          },
          manage: async (action: string, args: Record<string, unknown>) => {
            const result = await context.manage(action, args, admissions.getStore()?.admit);
            signal.throwIfAborted();
            if (action === 'memory_forget' || action === 'memory_control')
              context.memoryBrief = undefined;
            return result;
          },
          ...(context.browserStep
            ? {
                browserStep: (request: BrowserStep) => context.browserStep!(request, ownerGate()),
              }
            : {}),
        },
        computer: browser,
        reply: async (
          text: string,
          id?: string,
          replyToMessageId?: string,
          presentation?: Presentation,
          handoff?: boolean,
          partial?: boolean,
        ) => {
          const chat = !context.taskContext && !handoff;
          const delivery = await reply(text, id, replyToMessageId, presentation, handoff);
          if (delivery.delivered && chat && !partial) {
            spoke = true;
          }
          if (delivery.delivered && !handoff)
            owed = replyToMessageId
              ? owed.filter((owedId) => owedId !== replyToMessageId)
              : partial
                ? owed
                : [];
          return delivery;
        },
        pause,
        checkInCost: () =>
          overBudget()
            ? {
                spent: dollars(checkInSpent),
                plan: dollars(Math.min(checkInPlan, checkInSpent)),
              }
            : undefined,
        confirm,
        visited: (browserId: string, url: string) => {
          const host = URL.parse(url)?.host;
          if (host) sites.set(browserId, host);
        },
      };
      const delegate = async (title: string, instruction: string) => {
        assertActive();
        const runId = randomUUID();
        const childBrowser = runId;
        const source: ExecutionScope = {
          ...execution,
          runId,
          parentRunId: execution.runId,
          browserId: childBrowser,
        };
        const childPath = `${workspace.path}/.nod/runs/${runId}`;
        const childWorkspace = withFolders(workspace, workspace.path, [childPath]);
        let browsed = false;
        let answer = '';
        let partialAnswer = '';
        let draftText = '';
        let partialFresh = false;
        let draftFresh = false;
        const childFindings: string[] = [];
        let failure: string | undefined;
        let incomplete = false;
        let completed = false;
        const childProgress = toolProgress();
        let childSteps = 0;
        let capped = false;
        const maxChildSteps = 6;
        const spent = () =>
          Promise.reject(new Error('No tool steps are left. Answer now with what you found.'));
        const recordFinding = (name: string, output: unknown) => {
          partialFresh = false;
          draftFresh = false;
          const text = isToolResult(output)
            ? output.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
            : typeof output === 'string'
              ? output
              : JSON.stringify(output);
          const compact = text.trim();
          if (!compact) return;
          childFindings.push(`${name}: ${shorten(compact, 1_500)}`);
          if (childFindings.length > maxChildSteps) childFindings.shift();
        };
        const collectedAnswer = () =>
          answer.trim() ||
          (draftFresh && draftText.trim()) ||
          (partialFresh && partialAnswer.trim()) ||
          (childFindings.length
            ? `Partial findings before stopping:\n${childFindings.join('\n\n')}`
            : '') ||
          partialAnswer.trim() ||
          draftText.trim();
        const childTool = sandboxTool(source, childPath);
        const childTimeoutMs = 45_000;
        let childTimedOut = false;
        const childTimer = setTimeout(() => {
          childTimedOut = true;
          void Promise.resolve()
            .then(() => child?.abort())
            .catch(() => {});
        }, childTimeoutMs);
        childTimer.unref?.();
        await context.emit('agent_start', title, { execution: source });
        let child: AgentSession | undefined;
        try {
          child = await agent.open({
            ...source,
            ...((context.delegateModel ?? context.model)
              ? { model: context.delegateModel ?? context.model }
              : {}),
            ...(context.modelChosen ? {} : { lighterEffort: true }),
            automatic: Boolean(context.automatic),
            ephemeral: true,
            systemPrompt: system,
            ownerContext: ownerContext(context),
            compactInstructions,
            tools: bind({ ...shared, execution: source }, async () => {
              browsed = true;
            })
              .filter((tool) => !parentTools.has(tool.name))
              .map((tool) => ({
                ...tool,
                execute: async (params, options) => {
                  if (capped) return spent();
                  partialFresh = false;
                  draftFresh = false;
                  const result = await tool.execute(params, options);
                  recordFinding(tool.name, result);
                  return result;
                },
              })),
            workspace: { ...childWorkspace, path: childPath },
            timeZone: context.timeZone,
            runTool: async (name, params, run, options) => {
              if (capped) return spent();
              partialFresh = false;
              draftFresh = false;
              const result = await childTool(name, params, run, options);
              recordFinding(name, result);
              return result;
            },
            shouldStop: (results) => {
              if (stopped || overBudget() || childProgress.stopped(results) || capped) return true;
              capped = ++childSteps >= maxChildSteps;
              return false;
            },
            onEvent: (event) => {
              countUsage(event);
              if (event.type === 'message_start') {
                draftText = '';
                draftFresh = true;
              }
              if (event.type === 'text_delta') draftText += event.text;

[Showing lines 1-1293 of 1817 (50.0KB limit). Use offset=1294 to continue.]