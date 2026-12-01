import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { constants } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { connect, createServer, type Socket } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { availableParallelism, hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test, { describe } from 'node:test';
import type { Static } from '@sinclair/typebox';
import pg from 'pg';
import type { Agent, AgentToolResult, RuntimeContext } from '../src/ports/agent.ts';
import {
  BrowserActionError,
  type BrowserAction,
  type BrowserViewFrame,
  type Computer,
  type TypedLogin,
} from '../src/ports/computer.ts';
import {
  browserSessionId,
  createAgentBrowserComputer,
  redactBrowserText,
  redactBrowserUrl,
  type BrowserDiagnostic,
} from '../src/providers/agent-browser/index.ts';
import {
  DaemonCommandError,
  DaemonTransportError,
  existingDaemonCommand,
} from '../src/providers/agent-browser/screens.ts';
import { RuntimeTimeLimitError, runProcess } from '../src/providers/process.ts';
import { containerBrowserOptions } from '../src/providers/container-browser/config.ts';
import { openDevtools } from '../src/providers/agent-browser/devtools.ts';
import { createBridgeComputer } from '../src/providers/container-browser/client.ts';
import { browserNamespace } from '../src/providers/container-browser/index.ts';
import {
  browserResponse,
  type BrowserCall,
  type BrowserResponse,
} from '../src/providers/container-browser/protocol.ts';
import { startContainerBrowserWorker } from '../src/providers/container-browser/worker.ts';
import { createAgentRuntime } from '../src/runtime/index.ts';
import { toolDefinitions } from '../src/runtime/tools.ts';
import {
  createBrowserFixture,
  createBrowserWorkerFixture as harness,
  fakeDevtools,
  type DevtoolsModel,
} from './browser-fixture.ts';
import { ownerBrowserCommand, stagedLoginBrowser } from './login-fixture.ts';
import { fakeComputer, fakeWorkspace } from './runtime-fixtures.ts';
import { accessCookie, accessKey } from '../src/server/access.ts';
import { withFailureLog } from '../src/ports/failure-log.ts';

// Shared helpers

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const interfaceLanes = Math.max(1, Math.min(3, Math.floor(availableParallelism() / 2)));

// Core browser API: ownership and private-capture locks

test(
  'core browser metadata and frames work without Inspector and retain ownership and private-capture locks',
  { skip: !process.env.TEST_DATABASE_URL, timeout: 15_000 },
  async (t) => {
    const schema = `test_browser_api_${randomUUID().replaceAll('-', '')}`;
    const admin = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(process.env.TEST_DATABASE_URL!);
    url.searchParams.set('options', `-c search_path=${schema}`);
    process.env.DATABASE_URL = url.href;
    process.env.PGBOSS_SCHEMA = `${schema.slice(0, 40)}_boss`;
    const runtimeRoot = await mkdtemp(join(tmpdir(), 'nod-test-runtime-'));
    t.after(() => rm(runtimeRoot, { recursive: true, force: true }));
    process.env.NOD_DATA_ROOT = runtimeRoot;
    const db = await import('../src/server/db.ts');
    const { createApp } = await import('../src/server/app.ts');
    const { activeThread, initializeThreads, stopThreadWorkers } =
      await import('../src/server/thread.ts');
    const { dataRoot, ownerId, port, configuration } = await import('../src/server/config.ts');
    const headers = {
      host: `localhost:${port}`,
      cookie: `${accessCookie(port)}=${await accessKey(dataRoot)}`,
    };
    const capturedAt = '2026-09-25T12:00:00.000Z';
    let locked = false;
    let fail = false;
    let pageShown = true;
    let onView: ((signal: AbortSignal) => AsyncGenerator<BrowserViewFrame>) | undefined;
    let onCapture: (() => Promise<void>) | undefined;
    const captures: string[] = [];
    const controls: unknown[] = [];
    let copyResponses: Array<string | undefined> = [];
    let onCopy: (() => Promise<void>) | undefined;
    let typedLogin: TypedLogin | undefined;
    const typedLoginReads: Array<[string, number]> = [];
    const savedLogins: unknown[] = [];
    const app = await createApp({
      saveLogin: async (login) => {
        savedLogins.push(login);
      },
      configuration: () => configuration(),
      computer: {
        screenStatus: () => ({ state: 'live', capturedAt }),
        screenshot: async (id) => {
          captures.push(id!);
          if (locked)
            throw Object.assign(new Error('Screen hidden during sign-in.'), { statusCode: 423 });
          if (fail) throw new Error('synthetic-private-provider-detail');
          await onCapture?.();
          return Buffer.from('synthetic-public-browser-frame');
        },
        control: async (id, input) => {
          controls.push([id, input]);
          if (input.type === 'copy') {
            await onCopy?.();
            return copyResponses.length ? copyResponses.shift() : 'Synthetic selected text';
          }
        },
        clear: async () => {},
        discard: async () => {},
        act: async (id, input) => {
          controls.push([id, input]);
          return { text: 'Synthetic page', url: 'https://example.test/' };
        },
        typedLogin: async (id, since) => {
          typedLoginReads.push([id, since]);
          return typedLogin;
        },
        view: async function* (_id, signal) {
          if (!pageShown) return;
          if (onView) {
            yield* onView(signal);
            return;
          }
          yield { image: Buffer.from('synthetic-live-frame') };
          await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        },
      },
    });
    const request = (path: string) => app.inject({ url: path, headers });
    const insertTurn = async (threadId: string, owner: string, prompt: string) => {
      const id = randomUUID();
      await db.pool.query(
        "INSERT INTO turns(id,owner_id,thread_id,source,prompt,status) VALUES($1,$2,$3,'event',$4,'running')",
        [id, owner, threadId, prompt],
      );
      return id;
    };
    try {
      await db.initializeDatabase();
      const thread = await activeThread(db.pool);
      const foreignThread = await activeThread(db.pool, 'other');
      const turnId = await insertTurn(thread.id, ownerId, 'Synthetic browser');
      const foreignTurnId = await insertTurn(foreignThread.id, 'other', 'Foreign browser');
      const frame = await request('/api/browser/screen');
      assert.equal(frame.statusCode, 200);
      assert.equal(frame.headers['cache-control'], 'no-store');
      assert.equal(frame.body, 'synthetic-public-browser-frame');
      assert.deepEqual(captures, [thread.id]);
      await db.pool.query(
        "UPDATE turns SET status='waiting',waiting_reason='credentials' WHERE id=$1",
        [turnId],
      );
      const paused = await request('/api/browser/screen');
      assert.equal(paused.statusCode, 423);
      assert.equal(paused.body.includes('synthetic-public-browser-frame'), false);
      assert.deepEqual(captures, [thread.id]);
      await db.pool.query("UPDATE turns SET status='running',waiting_reason=NULL WHERE id=$1", [
        turnId,
      ]);
      onCapture = async () => {
        await db.pool.query(
          "UPDATE turns SET status='waiting',waiting_reason='credentials' WHERE id=$1",
          [turnId],
        );
      };
      const becamePrivate = await request('/api/browser/screen');
      assert.equal(becamePrivate.statusCode, 423);
      assert.equal(becamePrivate.body.includes('synthetic-public-browser-frame'), false);
      assert.deepEqual(captures, [thread.id, thread.id]);
      await db.pool.query("UPDATE turns SET status='running',waiting_reason=NULL WHERE id=$1", [
        turnId,
      ]);
      onCapture = async () => {
        await db.pool.query('UPDATE threads SET archived_at=now() WHERE id=$1', [thread.id]);
      };
      const obsolete = await request('/api/browser/screen');
      assert.equal(obsolete.statusCode, 409);
      assert.equal(obsolete.body.includes('synthetic-public-browser-frame'), false);
      onCapture = undefined;
      const next = await activeThread(db.pool);
      assert.notEqual(next.id, thread.id);
      const resumed = await request('/api/browser/screen');
      assert.equal(resumed.statusCode, 200);
      assert.equal(resumed.body, 'synthetic-public-browser-frame');
      assert.equal(captures.at(-1), next.id);
      locked = true;
      const privateFrame = await request('/api/browser/screen');
      assert.equal(privateFrame.statusCode, 423);
      assert.equal(privateFrame.body.includes('synthetic-public-browser-frame'), false);
      locked = false;
      fail = true;
      const failed = await request('/api/browser/screen');
      assert.equal(failed.statusCode, 500);
      assert.equal(failed.body.includes('synthetic-private-provider-detail'), false);
      const nextTurnId = await insertTurn(next.id, ownerId, 'Next browser');
      assert.deepEqual((await request('/api/browser')).json(), { currentBrowser: null });
      await db.pool.query(
        "INSERT INTO turn_events(id,turn_id,type,summary) VALUES($1,$2,'tool_complete','browser')",
        [randomUUID(), turnId],
      );
      await db.pool.query(
        "INSERT INTO turn_events(id,turn_id,type,summary) VALUES($1,$2,'tool_complete','browser')",
        [randomUUID(), foreignTurnId],
      );
      assert.deepEqual((await request('/api/browser')).json(), { currentBrowser: null });
      await db.pool.query(
        "INSERT INTO turn_events(id,turn_id,type,summary) VALUES($1,$2,'tool_complete','browser')",
        [randomUUID(), nextTurnId],
      );
      const fallback = (await request('/api/browser')).json();
      assert.equal(fallback.currentBrowser.browserId, next.id);

      fail = false;
      const click = { type: 'mouse', event: 'down', x: 0.5, y: 0.25, button: 'left' };
      const frames: Buffer[] = [];
      const post = (url: string, payload: object) =>
        app.inject({ method: 'POST', url, payload: { turnId: nextTurnId, ...payload }, headers });
      const handoff = async (input: unknown = click) => {
        const controller = new AbortController();
        const stream = await app.inject({
          url: `/api/browser-handoff/stream?turnId=${nextTurnId}`,
          headers,
          payloadAsStream: true,
          signal: controller.signal,
        });
        if (stream.statusCode === 200)
          frames.push(
            await new Promise<Buffer>((resolve) => {
              let body = Buffer.alloc(0);
              stream.stream().on('data', (chunk) => {
                body = Buffer.concat([body, chunk]);
                if (body.length >= 4 && body.length >= body.readUInt32BE(0) + 4) resolve(body);
              });
            }),
          );
        controller.abort();
        return [
          stream.statusCode,
          (await post('/api/browser-handoff', { inputs: [input] })).statusCode,
          (await post('/api/browser-handoff/navigate', { action: 'back' })).statusCode,
        ];
      };
      assert.deepEqual(await handoff(), [423, 423, 423]);
      await db.pool.query(
        "UPDATE turns SET status='waiting',waiting_reason='credentials' WHERE id=$1",
        [nextTurnId],
      );
      assert.deepEqual(await handoff(), [423, 423, 423]);
      await db.pool.query(
        "UPDATE turns SET waiting_reason='question',handoff_browser_id=session_id::text WHERE id=$1",
        [nextTurnId],
      );
      assert.deepEqual(await handoff(), [200, 200, 200]);
      assert.equal(frames[0].readUInt32BE(0), Buffer.byteLength('synthetic-live-frame'));
      assert.equal(frames[0].subarray(4).toString(), 'synthetic-live-frame');
      assert.deepEqual(controls, [
        [next.id, click],
        [next.id, { action: 'back' }],
      ]);
      const copied = await post('/api/browser-handoff', { inputs: [{ type: 'copy' }] });
      assert.equal(copied.statusCode, 200);
      assert.deepEqual(copied.json(), { ok: true, copiedText: 'Synthetic selected text' });
      assert.deepEqual(controls.pop(), [next.id, { type: 'copy' }]);
      copyResponses = ['Synthetic selected text', undefined];
      const unselected = await post('/api/browser-handoff', {
        inputs: [{ type: 'copy' }, { type: 'copy' }],
      });
      assert.equal(unselected.statusCode, 200);
      assert.deepEqual(unselected.json(), { ok: true });
      assert.deepEqual(controls.splice(-2), [
        [next.id, { type: 'copy' }],
        [next.id, { type: 'copy' }],
      ]);
      const viewId = `fixture-${randomUUID()}`;
      let yieldedSecondFrame = false;
      onView = async function* (signal) {
        try {
          yield { image: Buffer.from('first-frame'), origin: 'https://accounts.example.test' };
          yieldedSecondFrame = true;
          yield { image: Buffer.from('second-frame') };
          await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        } finally {
          oldViewClosed.resolve();
        }
      };
      const oldViewClosed = deferred();
      const frameController = new AbortController();
      const frameStream = await app.inject({
        url: `/api/browser-handoff/stream?turnId=${nextTurnId}&view=${viewId}`,
        headers,
        payloadAsStream: true,
        signal: frameController.signal,
      });
      assert.equal(frameStream.statusCode, 200);
      const frameReader = frameStream.stream()[Symbol.asyncIterator]();
      let frameBytes = Buffer.alloc(0);
      const readFrame = async () => {
        while (frameBytes.length < 4) {
          const { value, done } = await frameReader.next();
          assert.equal(done, false);
          frameBytes = Buffer.concat([frameBytes, Buffer.from(value)]);
        }
        const size = frameBytes.readUInt32BE(0);
        while (frameBytes.length < size + 4) {
          const { value, done } = await frameReader.next();
          assert.equal(done, false);
          frameBytes = Buffer.concat([frameBytes, Buffer.from(value)]);
        }
        const frame = frameBytes.subarray(4, size + 4).toString();
        frameBytes = frameBytes.subarray(size + 4);
        return frame;
      };
      try {
        assert.equal(await readFrame(), 'first-frame');
        assert.equal(yieldedSecondFrame, false);
        assert.deepEqual((await post('/api/browser-handoff/frame-ack', { view: viewId })).json(), {
          ok: true,
          origin: 'https://accounts.example.test',
        });
        assert.equal(await readFrame(), 'second-frame');
        assert.equal(yieldedSecondFrame, true);
      } finally {
        frameController.abort();
        await oldViewClosed.promise;
        onView = undefined;
      }
      const reconnectViewId = `fixture-${randomUUID()}`;
      let yieldedReconnectFrame = false;
      const reconnectViewClosed = deferred();
      onView = async function* (signal) {
        try {
          yield { image: Buffer.from('reconnected-first-frame') };
          yieldedReconnectFrame = true;
          yield { image: Buffer.from('reconnected-second-frame') };
          await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        } finally {
          reconnectViewClosed.resolve();
        }
      };
      const reconnectController = new AbortController();
      const reconnectStream = await app.inject({
        url: `/api/browser-handoff/stream?turnId=${nextTurnId}&view=${reconnectViewId}`,
        headers,
        payloadAsStream: true,
        signal: reconnectController.signal,
      });
      assert.equal(reconnectStream.statusCode, 200);
      const reconnectReader = reconnectStream.stream()[Symbol.asyncIterator]();
      let reconnectBytes = Buffer.alloc(0);
      const readReconnectFrame = async () => {
        while (reconnectBytes.length < 4) {
          const { value, done } = await reconnectReader.next();
          assert.equal(done, false);
          reconnectBytes = Buffer.concat([reconnectBytes, Buffer.from(value)]);
        }
        const size = reconnectBytes.readUInt32BE(0);
        while (reconnectBytes.length < size + 4) {
          const { value, done } = await reconnectReader.next();
          assert.equal(done, false);
          reconnectBytes = Buffer.concat([reconnectBytes, Buffer.from(value)]);
        }
        const frame = reconnectBytes.subarray(4, size + 4).toString();
        reconnectBytes = reconnectBytes.subarray(size + 4);
        return frame;
      };
      try {
        assert.equal(await readReconnectFrame(), 'reconnected-first-frame');
        assert.equal(
          (await post('/api/browser-handoff/frame-ack', { view: viewId })).statusCode,
          409,
        );
        assert.equal(yieldedReconnectFrame, false);
        assert.equal(
          (await post('/api/browser-handoff/frame-ack', { view: reconnectViewId })).statusCode,
          200,
        );
        assert.equal(await readReconnectFrame(), 'reconnected-second-frame');
        assert.equal(yieldedReconnectFrame, true);
      } finally {
        reconnectController.abort();
        await reconnectViewClosed.promise;
        onView = undefined;
      }
      const copyStarted = deferred();
      const copyRelease = deferred();
      onCopy = async () => {
        copyStarted.resolve();
        await copyRelease.promise;
      };
      const closingCopy = post('/api/browser-handoff', { inputs: [{ type: 'copy' }] });
      await copyStarted.promise;
      await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=$1", [nextTurnId]);
      copyRelease.resolve();
      const lateCopy = await closingCopy;
      assert.equal(lateCopy.statusCode, 423);
      assert.equal(lateCopy.body.includes('Synthetic selected text'), false);
      assert.deepEqual(controls.pop(), [next.id, { type: 'copy' }]);
      onCopy = undefined;
      await db.pool.query("UPDATE turns SET status='waiting' WHERE id=$1", [nextTurnId]);
      const scroll = { type: 'wheel', deltaX: 0, deltaY: 120 };
      assert.equal((await post('/api/browser-handoff', { inputs: [scroll] })).statusCode, 200);
      assert.deepEqual(await handoff({ ...click, x: 2 }), [200, 400, 200]);
      pageShown = false;
      assert.equal(
        (await request(`/api/browser-handoff/stream?turnId=${nextTurnId}`)).statusCode,
        409,
      );
      pageShown = true;
      await db.pool.query(
        "INSERT INTO turns(id,owner_id,thread_id,source,prompt,status,background) VALUES($1,$2,$3,'event','Check','running',true)",
        [randomUUID(), ownerId, next.id],
      );
      assert.deepEqual(await handoff(), [200, 200, 200]);
      assert.equal(controls.length, 6);
      const backgroundId = randomUUID();
      await db.pool.query(
        "INSERT INTO turns(id,owner_id,thread_id,source,prompt,status,background,waiting_reason,handoff_browser_id) VALUES($1,$2,$3,'event','Background handoff','waiting',true,'question',$1::uuid::text)",
        [backgroundId, ownerId, next.id],
      );
      assert.equal(
        (await post('/api/browser-handoff', { turnId: backgroundId, inputs: [click] })).statusCode,
        200,
      );
      assert.deepEqual(controls.pop(), [backgroundId, click]);
      assert.equal(
        (await post('/api/browser-handoff', { turnId: foreignTurnId, inputs: [click] })).statusCode,
        423,
      );
      const foreignCopy = await post('/api/browser-handoff', {
        turnId: foreignTurnId,
        inputs: [{ type: 'copy' }],
      });
      assert.equal(foreignCopy.statusCode, 423);
      assert.equal(foreignCopy.body.includes('Synthetic selected text'), false);
      await db.pool.query(
        "INSERT INTO turns(id,owner_id,thread_id,session_id,source,prompt) VALUES($1,$2,$3,$4,'resume','Continued background work')",
        [randomUUID(), ownerId, next.id, backgroundId],
      );
      assert.equal(
        (await post('/api/browser-handoff', { turnId: backgroundId, inputs: [click] })).statusCode,
        423,
      );
      assert.equal(controls.length, 6);
      for (const reason of ['timeout', 'revoked', 'archived', 'cancelled']) {
        const started = deferred<AbortSignal>();
        const aborted = deferred();
        const closed = deferred();
        onView = async function* (signal) {
          try {
            started.resolve(signal);
            await new Promise<void>((resolve) =>
              signal.addEventListener(
                'abort',
                () => {
                  aborted.resolve();
                  resolve();
                },
                { once: true },
              ),
            );
          } finally {
            closed.resolve();
          }
        };
        const controller = new AbortController();
        const deadline = new AbortController();
        if (reason === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] });
        const pending = app.inject({
          url: `/api/browser-handoff/stream?turnId=${nextTurnId}`,
          headers,
          signal: controller.signal,
        });
        try {
          const viewing = await started.promise;
          if (reason === 'revoked')
            await db.pool.query("UPDATE turns SET status='succeeded' WHERE id=$1", [nextTurnId]);
          if (reason === 'archived')
            await db.pool.query('UPDATE threads SET archived_at=now() WHERE id=$1', [next.id]);
          if (reason === 'cancelled') controller.abort();
          else if (reason === 'timeout') t.mock.timers.tick(10_000);
          const response = await Promise.race([
            Promise.all([pending.catch(() => null), aborted.promise, closed.promise]).then(
              ([response]) => response,
            ),
            delay(5_000, undefined, { signal: deadline.signal }).then(() =>
              assert.fail(`Opening should abort and close after ${reason}.`),
            ),
          ]);
          if (reason !== 'cancelled')
            assert.equal(response?.statusCode, reason === 'timeout' ? 409 : 423);
          assert.equal(viewing.aborted, true);
        } finally {
          deadline.abort();
          controller.abort();
          await pending.catch(() => {});
          if (reason === 'revoked')
            await db.pool.query("UPDATE turns SET status='waiting' WHERE id=$1", [nextTurnId]);
          if (reason === 'archived')
            await db.pool.query('UPDATE threads SET archived_at=NULL WHERE id=$1', [next.id]);
          onView = undefined;
          if (reason === 'timeout') t.mock.timers.reset();
        }
      }
      const replacementStarted = deferred<AbortSignal>();
      const replacementClosed = deferred();
      let views = 0;
      onView = async function* (signal) {
        views++;
        if (views === 1) {
          yield { image: Buffer.from('synthetic-live-frame') };
          return;
        }
        try {
          replacementStarted.resolve(signal);
          await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        } finally {
          replacementClosed.resolve();
        }
      };
      const controller = new AbortController();
      const deadline = new AbortController();
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const pending = app.inject({
        url: `/api/browser-handoff/stream?turnId=${nextTurnId}`,
        headers,
        signal: controller.signal,
      });
      try {
        const replacement = await replacementStarted.promise;
        t.mock.timers.tick(10_000);
        const [response] = await Promise.race([
          Promise.all([pending, replacementClosed.promise]),
          delay(5_000, undefined, { signal: deadline.signal }).then(() =>
            assert.fail('A silent replacement view should abort and close the live stream.'),
          ),
        ]);
        assert.equal(response.statusCode, 200);
        assert.ok(response.body.includes('synthetic-live-frame'));
        assert.equal(replacement.aborted, true);
        assert.equal(views, 2);
        assert.equal(controls.length, 6);
      } finally {
        deadline.abort();
        controller.abort();
        await pending.catch(() => {});
        onView = undefined;
        t.mock.timers.reset();
      }
      const handedOff = (
        await db.pool.query<{ browser: string; finished: Date }>(
          'UPDATE turns SET finished_at=now() WHERE id=$1 RETURNING handoff_browser_id AS browser,finished_at AS finished',
          [nextTurnId],
        )
      ).rows[0]!;
      typedLogin = {
        origin: 'https://accounts.example.test',
        username: 'synthetic-owner@example.test',
        password: 'Synthetic-handoff-password',
      };
      const foreignSave = await app.inject({
        method: 'POST',
        url: '/api/browser-handoff/save-login',
        payload: { turnId: foreignTurnId },
        headers,
      });
      assert.equal(foreignSave.statusCode, 409);
      await initializeThreads();
      const returned = await post('/api/browser-handoff/done', {});
      assert.deepEqual(returned.json(), {
        ok: true,
        savableLogin: { host: 'accounts.example.test' },
      });
      assert.deepEqual(savedLogins, []);
      assert.equal((await post('/api/browser-handoff/save-login', {})).statusCode, 200);
      assert.deepEqual(savedLogins, [{ ...typedLogin, label: 'accounts.example.test' }]);
      assert.deepEqual(typedLoginReads.at(-1), [handedOff.browser, handedOff.finished.getTime()]);
      await db.pool.query(
        "INSERT INTO turns(id,owner_id,thread_id,source,prompt,status) VALUES($1,$2,$3,'user','Done','queued')",
        [randomUUID(), ownerId, next.id],
      );
      assert.deepEqual(await handoff(), [423, 423, 423]);
      assert.equal(controls.length, 6);
    } finally {
      await app.close();
      await stopThreadWorkers();
      await db.pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.query(`DROP SCHEMA IF EXISTS ${process.env.PGBOSS_SCHEMA} CASCADE`);
      await admin.end();
    }
  },
);

// Checkpoint quiescence

function syntheticComputer(): Computer & { canCheckpoint?: () => boolean } {
  return {
    ...fakeComputer({
      act: async () => ({ text: 'Synthetic page', url: 'https://example.test/' }),
      injectCredentials: async () => ({ status: 'submitted' }),
      currentPage: async () => ({ origin: 'https://example.test', url: 'https://example.test/' }),
    }),
    canCheckpoint: () => true,
  };
}

async function workerFixture(createComputer: () => Computer | Promise<Computer>, timeoutMs = 5000) {
  const directory = await mkdtemp('/tmp/sk-quiesce-');
  const socketPath = join(directory, 'control.sock');
  const worker = await startContainerBrowserWorker({
    socketPath,
    dataRoot: directory,
    createComputer,
  });
  const namespace = 'sk-' + 'a'.repeat(24);
  const request = (call: BrowserCall) =>
    new Promise<BrowserResponse>((resolve, reject) => {
      const socket = connect(socketPath);
      let output = '';
      socket.setEncoding('utf8');
      socket.setTimeout(timeoutMs, () => socket.destroy(new Error('Synthetic request timed out.')));
      socket.once('error', reject);
      socket.once('connect', () => {
        socket.write(
          JSON.stringify({
            type: 'request',
            request: { ...call, id: randomUUID(), namespace },
          }) + '\n',
        );
      });
      socket.on('data', (chunk) => {
        output += chunk;
      });
      socket.once('end', () => {
        try {
          resolve(browserResponse.parse(JSON.parse(output)));
        } catch (error) {
          reject(error);
        }
      });
    });
  return {
    request,
    async close() {
      await worker.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

function result(response: BrowserResponse) {
  assert.equal(response.ok, true);
  return response.ok ? response.result : undefined;
}

for (const kind of ['login', 'card'] as const)
  test(`private ${kind} cancellation crosses the browser bridge without a later submission`, async () => {
    const entered = deferred();
    const release = deferred();
    let operationSignal: AbortSignal | undefined;
    let submissions = 0;
    const wait = async (signal?: AbortSignal) => {
      operationSignal = signal;
      entered.resolve();
      await release.promise;
      signal?.throwIfAborted();
      submissions++;
    };
    const fixture = await harness({
      computer: fakeComputer({
        injectCredentials: async (_input, signal) => {
          await wait(signal);
          return { status: 'submitted' };
        },
        fillCard: async (_input, signal) => {
          await wait(signal);
        },
      }),
    });
    const computer = fixture.client(`/synthetic/private-${kind}`);
    const controller = new AbortController();
    const pending =
      kind === 'login'
        ? computer.injectCredentials(
            {
              threadId: 'task',
              origin: 'https://example.com',
              kind: 'password',
              password: 'Synthetic bridge password',
              passwordSelector: '#password',
              submitSelector: '#submit',
            },
            controller.signal,
          )
        : computer.fillCard(
            {
              threadId: 'task',
              fields: { number: '#number' },
              document: 'synthetic-document',
              destinations: { number: 'https://example.com' },
              submitSelector: '#submit',
              card: {
                cardNumber: '4111111111111111',
                expiryMonth: 12,
                expiryYear: 2099,
                cardholder: 'Synthetic owner',
              },
            },
            controller.signal,
          );
    const rejected = assert.rejects(pending, /cancelled/);
    try {
      await entered.promise;
      assert.ok(operationSignal);
      assert.equal(operationSignal.aborted, false);
      controller.abort();
      for (let attempt = 0; !operationSignal.aborted && attempt < 100; attempt++) await delay(10);
      assert.equal(operationSignal.aborted, true);
      release.resolve();
      await rejected;
      assert.equal(submissions, 0);
      await assert.rejects(computer.act('task', { action: 'snapshot' }), /unavailable/);
      assert.ok(await computer.act('task', { action: 'open', url: 'https://example.com/reopen' }));
    } finally {
      release.resolve();
      await rejected;
      await fixture.close();
    }
  });

test('quiesce refuses a pending request without aborting or querying its browser', async () => {
  const entered = deferred();
  const release = deferred();
  const computer = syntheticComputer();
  let checks = 0;
  let disposals = 0;
  let aborted = false;
  computer.canCheckpoint = () => {
    checks++;
    return true;
  };
  computer.act = async (_id, _input, signal) => {
    signal?.addEventListener('abort', () => {
      aborted = true;
    });
    entered.resolve();
    await release.promise;
    return { text: 'Finished', url: 'https://example.test/' };
  };
  computer.dispose = async () => {
    disposals++;
  };
  const f = await workerFixture(() => computer);
  const active = f.request({ method: 'act', threadId: 'task', input: { action: 'snapshot' } });
  try {
    await entered.promise;
    assert.equal(result(await f.request({ method: 'quiesce' })), false);
    assert.equal(checks, 0);
    assert.equal(disposals, 0);
    assert.equal(aborted, false);
    release.resolve();
    result(await active);
    assert.equal(result(await f.request({ method: 'quiesce' })), true);
    assert.equal(disposals, 1);
  } finally {
    release.resolve();
    await active;
    await f.close();
  }
});

async function browserFixture() {
  const directory = await mkdtemp('/tmp/sk-checkpoint-browser-');
  const browser = stagedLoginBrowser();
  let before = async (_command: string[]) => {};
  const computer = createBrowserFixture({
    dataRoot: directory,
    run: async (executable, args, options) => {
      const owned = ownerBrowserCommand(args);
      if (owned) return owned;
      await before(args.slice(args.indexOf('--idle-timeout') + 2));
      return browser.run(executable, args, options);
    },
  });
  return {
    computer,
    open: () => computer.act('task', { action: 'open', url: 'https://1.1.1.1/login' }),
    before(value: typeof before) {
      before = value;
    },
    async close() {
      before = async () => {};
      await computer.dispose();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test('checkpoint status blocks credential injection until the private call finishes', async () => {
  const f = await browserFixture();
  const entered = deferred();
  const release = deferred();
  try {
    await f.open();
    const selector = '#account';
    f.before(async (command) => {
      if (command[0] === 'focus') {
        entered.resolve();
        await release.promise;
      }
    });
    const injecting = f.computer.injectCredentials({
      threadId: 'task',
      origin: 'https://1.1.1.1',
      kind: 'identifier',
      username: 'synthetic@example.test',
      usernameSelector: selector,
    });
    assert.equal(f.computer.canCheckpoint(), false);
    await entered.promise;
    assert.equal(f.computer.canCheckpoint(), false);
    release.resolve();
    assert.deepEqual(await injecting, { status: 'submitted' });
    assert.equal(f.computer.canCheckpoint(), true);
  } finally {
    release.resolve();
    await f.close();
  }
});

// Daemon transport fences and credential feedback

async function transportFixture() {
  const directory = await mkdtemp('/tmp/sk-transport-');
  const pages = stagedLoginBrowser();
  const actions: string[] = [];
  const diagnostics: BrowserDiagnostic[] = [];
  const sockets = new Set<Socket>();
  let before = async (_action: string, _command: Record<string, unknown>) => {};
  let after = async (_action: string, _command: Record<string, unknown>, _socket: Socket) => {};
  let failedAction: string | undefined;
  let failedMessage = 'Navigation failed: net::ERR_HTTP_RESPONSE_CODE_FAILURE PRIVATE-UPSTREAM';
  let streamPort: number | undefined;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    let input = '';
    socket.on('data', async (chunk) => {
      input += chunk.toString();
      if (!input.includes('\n')) return;
      const command = JSON.parse(input);
      input = '';
      actions.push(command.action);
      await before(command.action, command);
      if (command.action === failedAction) {
        socket.end(
          JSON.stringify({
            success: false,
            error: failedMessage,
          }) + '\n',
        );
        return;
      }
      const page = pages.pages.get('fixture')!;
      let data: Record<string, unknown> = {};
      if (command.action === 'url') data = { url: page.location.href };
      if (command.action === 'evaluate') data = { result: await page.evaluate(command.script) };
      if (command.action === 'snapshot') data = { snapshot: page.text() };
      if (command.action === 'navigate') page.location.href = command.url;
      if (command.action === 'screenshot') await writeFile(command.path, page.screen());
      if (command.action === 'stream_status' && streamPort) data = { port: streamPort };
      await after(command.action, command, socket);
      if (!socket.destroyed) socket.end(JSON.stringify({ success: true, data }) + '\n');
      if (command.action === 'close') server.close();
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(join(directory, `${browserSessionId('fixture')}.sock`), resolve),
  );
  const computer = createAgentBrowserComputer({
    dataRoot: directory,
    headless: true,
    onDiagnostic: (event) => diagnostics.push(event),
    daemonCommand: (path, command, signal) => existingDaemonCommand(path, command, signal, 250),
    run: async (executable, args, options) => {
      const owned = ownerBrowserCommand(args);
      if (owned) return owned;
      if (args.includes('info'))
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            success: true,
            data: {
              active: true,
              namespace: args[args.indexOf('--namespace') + 1],
              session: args[args.indexOf('--session') + 1],
              socketDir: directory,
            },
          }),
        };
      const action = args[args.indexOf('--idle-timeout') + 2];
      assert.equal(action, 'open', 'Warm actions must not invoke the retrying CLI');
      return pages.run(executable, args, options);
    },
  });
  return {
    computer,
    actions,
    diagnostics,
    page: () => pages.pages.get('fixture')!,
    fail(action?: string, message?: string) {
      failedAction = action;
      if (message !== undefined) failedMessage = message;
    },
    before(value: typeof before) {
      before = value;
    },
    after(value: typeof after) {
      after = value;
    },
    setStreamPort(port: number | undefined) {
      streamPort = port;
    },
    async cleanup() {
      before = async () => {};
      after = async () => {};
      await computer.dispose().catch(() => {});
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test('browser files larger than one protocol message stream through the bridge both ways', async () => {
  const file = Buffer.alloc(13 * 1024 * 1024 + 7);
  for (let index = 0; index < file.length; index += 4099) file[index] = index % 251;
  const uploaded: Buffer[] = [];
  const bridge = await harness({
    computer: fakeComputer({
      download: async () => ({ bytes: file, name: 'export.zip', mimeType: 'application/zip' }),
      upload: async (_id, input) => {
        uploaded.push(Buffer.from(input.bytes));
        return { text: 'Uploaded', url: 'https://example.test/' };
      },
    }),
  });
  try {
    const computer = bridge.client('/synthetic/transfer');
    const downloaded = await computer.download('fixture', {});
    assert.equal(downloaded.name, 'export.zip');
    assert.ok(downloaded.bytes.equals(file));
    const result = await computer.upload('fixture', {
      selector: '#file',
      name: 'export.zip',
      bytes: file,
    });
    assert.equal(result.text, 'Uploaded');
    assert.equal(uploaded.length, 1);
    assert.ok(uploaded[0]!.equals(file));
  } finally {
    await bridge.close();
  }
});

for (const action of ['snapshot', 'click'] as const)
  test(`an acknowledged ${action} observation failure preserves the page through the browser bridge`, async () => {
    const browser = await transportFixture();
    const bridge = await harness({ computer: browser.computer });
    const computer = bridge.client('/synthetic/observation-failure');
    const upstreamError = 'Snapshot timeout with synthetic-private-upstream-value';
    try {
      await computer.act('fixture', { action: 'open', url: 'https://1.1.1.1/login' });
      const page = browser.page();
      page.input.value = 'synthetic@example.test';
      page.next.disabled = false;
      browser.after(async (current) => {
        if (current === 'click') page.next.click();
      });
      browser.fail('snapshot', upstreamError);
      const before = browser.actions.length;
      await assert.rejects(
        computer.act('fixture', { action, selector: 'button' }),
        (error: unknown) => {
          assert.ok(error instanceof BrowserActionError);
          assert.equal(error.code, 'browser_observation_failed');
          assert.equal(error.message.includes(upstreamError), false);
          return true;
        },
      );
      assert.equal(page.stage, action === 'click' ? 'password' : 'identifier');
      assert.equal(page.entered.length, action === 'click' ? 1 : 0);
      const screen = await computer.screenshot('fixture');
      assert.ok(screen);
      assert.equal(computer.screenStatus!('fixture').state, 'live');
      assert.equal(screen.toString(), page.screen());
      browser.fail();
      assert.match(
        (await computer.act('fixture', { action: 'snapshot' })).text,
        new RegExp(page.stage),
      );
      assert.deepEqual(
        browser.actions
          .slice(before)
          .filter((current) => ['click', 'navigate', 'close'].includes(current)),
        action === 'click' ? ['click'] : [],
      );
      assert.ok(browser.diagnostics.length);
      assert.equal(JSON.stringify(browser.diagnostics).includes('synthetic'), false);
    } finally {
      browser.fail();
      await bridge.close();
      await browser.cleanup();
    }
  });

test('a card goes only into the approved fields on the approved sites and stays out of what the model sees', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nod-browser-card-'));
  let url = 'about:blank';
  let maskedShot: boolean | undefined;
  let snapshots = 0;
  const autocomplete: Record<string, string> = { '@e4': 'cc-number', '@e5': 'cc-csc' };
  const model: DevtoolsModel = {
    document: 'loader-0',
    frames: [
      { id: 'main', session: 'page', origin: 'https://1.1.1.1' },
      { id: 'pay', session: 'pay-session', origin: 'https://pay.fixture.test', parent: 'page' },
      { id: 'ads', session: 'ads-session', origin: 'https://ads.fixture.test', parent: 'page' },
    ],
    frameOf: { '@e3': 'main', '#expiry': 'main', '@e4': 'pay', '@e5': 'pay', '@e9': 'ads' },
    values: new Map(),
    text: 'Checkout\nTotal €43.20, order 737-12',
  };
  let documents = 0;
  let clicks = 0;
  const devtools = await fakeDevtools(model);
  const computer = createBrowserFixture({
    dataRoot: directory,
    run: async (_executable, args, options) => {
      const owned = ownerBrowserCommand(args);
      if (owned) return owned;
      const command = args.slice(args.indexOf('--idle-timeout') + 2);
      let data: Record<string, unknown> = {};
      if (command[0] === 'open' || command[0] === 'reload') {
        if (command[0] === 'open') url = command[1]!;
        model.document = `loader-${++documents}`;
        model.values.clear();
        model.focused = model.field = model.armed = undefined;
      }
      if (command[0] === 'get' && command[1] === 'url') data = { url };
      if (command[0] === 'get' && command[1] === 'cdp-url') data = { cdpUrl: devtools.url };
      if (command[0] === 'is' && command[1] === 'enabled')
        data = { enabled: Boolean(model.frameOf[command[2]!]) };
      if (command[0] === 'get' && command[1] === 'attr')
        data = {
          value: command[3] === 'autocomplete' ? (autocomplete[command[2]!] ?? null) : null,
        };
      if (command[0] === 'focus') {
        model.field = command[1]!;
        model.focused = model.frameOf[command[1]!];
      }
      if (command[0] === 'click') clicks++;
      if (command[0] === 'eval') data = { result: options?.input?.length ?? 0 };
      if (command[0] === 'screenshot') {
        if (command.includes('--full')) maskedShot = model.masked;
        await writeFile(command[1]!, command.includes('--full') ? 'synthetic-checkout' : 'screen');
      }
      if (command[0] === 'snapshot') {
        snapshots++;
        data = {
          snapshot: [
            '- heading "Checkout" [ref=e1]',
            '- StaticText "Total €43.20, order 737-12"',
            `- textbox "Name" [ref=e3]: ${model.values.get('@e3') ?? ''}`,
            `- textbox "Card" [ref=e4]: ${(model.values.get('@e4') ?? '').replace(/(\d{4})(?=\d)/g, '$1 ')}`,
            `- textbox "Code" [ref=e5]: ${model.values.get('@e5') ?? ''}`,
            `- textbox "Expiry" [ref=e6]: ${model.values.get('#expiry') ?? ''}`,
            `- StaticText "Paying with ${(model.values.get('@e4') ?? '').replace(/(\d{4})(?=\d)/g, '$1-')}"`,
          ].join('\n'),
        };
      }
      return { stdout: JSON.stringify({ success: true, data }), stderr: '', exitCode: 0 };
    },
  });
  const card = {
    cardNumber: '4242424242424242',
    expiryMonth: 8,
    expiryYear: 2030,
    cardholder: 'Synthetic Cardholder',
    securityCode: '737',
  };
  const fields = { number: '@e4', expiry: '#expiry', securityCode: '@e5', name: '@e3' };
  const destinations = {
    number: 'https://pay.fixture.test',
    expiry: 'https://1.1.1.1',
    securityCode: 'https://pay.fixture.test',
    name: 'https://1.1.1.1',
  };
  try {
    await computer.act('shop', { action: 'open', url: 'https://1.1.1.1/checkout' });
    const found = await computer.cardDestinations('shop', fields);
    assert.deepEqual(found, { document: model.document, destinations });
    assert.equal(model.focused, undefined);
    assert.equal(
      Buffer.from(await computer.checkoutImage('shop')).toString(),
      'synthetic-checkout',
    );
    assert.equal(maskedShot, true);
    assert.equal(model.masked, false);
    let entry: Parameters<Computer['fillCard']>[0] = { threadId: 'shop', fields, card, ...found };
    await assert.rejects(
      computer.fillCard({ ...entry, document: 'loader-old' }),
      /checkout page changed/,
    );
    await computer.act('shop', { action: 'reload' });
    entry = { ...entry, ...(await computer.cardDestinations('shop', fields)) };
    await assert.rejects(
      computer.fillCard({
        ...entry,
        destinations: { ...destinations, number: 'https://1.1.1.1' },
      }),
      (error: unknown) => error instanceof BrowserActionError && error.code === 'browser_card_site',
    );
    assert.equal(model.values.size, 0);
    await computer.act('shop', { action: 'reload' });
    entry = { ...entry, ...(await computer.cardDestinations('shop', fields)) };
    await computer.fillCard(entry);
    const seen = (await computer.act('shop', { action: 'snapshot' })).text;
    const beforeFailure = snapshots;
    model.failMasks = true;
    await assert.rejects(computer.act('shop', { action: 'snapshot' }));
    assert.equal(snapshots, beforeFailure);
    model.failMasks = false;
    assert.doesNotMatch(seen, /4242|: 737/);
    assert.match(seen, /"Expiry"[^\n]*: 08\/30/);
    await assert.rejects(
      computer.act('shop', { action: 'evaluate', script: 'document.title' }),
      /scripts are paused/,
    );
    await computer.act('shop', { action: 'press', key: 'Control+c' });
    await computer.act('shop', { action: 'fill', selector: '#notes', text: 'x' });
    assert.ok(await computer.screenshot('shop'));
    assert.ok(await computer.checkoutImage('shop'));
    await computer.act('shop', { action: 'open', url: 'https://1.1.1.1/checkout' });
    const extra = await computer.cardDestinations('shop', fields);
    await assert.rejects(
      computer.fillCard({
        ...entry,
        ...extra,
        submitSelector: '@e9',
        destinations: { ...extra.destinations, expiryYear: 'https://ads.fixture.test' },
      }),
      /submit control is not on this page/,
    );
    assert.equal(model.values.get('@e9'), undefined);
    await computer.act('shop', { action: 'open', url: 'https://1.1.1.1/thanks' });
    assert.ok(await computer.screenshot('shop'));
    await computer.act('shop', { action: 'open', url: 'https://1.1.1.1/checkout' });
    model.steal = { after: 4, field: '@e9' };
    const stolen = await computer.cardDestinations('shop', fields);
    await assert.rejects(
      computer.fillCard({ ...entry, ...stolen }),
      (error: unknown) => error instanceof BrowserActionError && error.code === 'browser_card_site',
    );
    assert.equal(model.values.get('@e4'), card.cardNumber.slice(0, 4));
    assert.equal(model.values.get('@e9'), undefined);
    await assert.rejects(computer.act('shop', { action: 'snapshot' }));
    model.steal = undefined;
    await computer.act('shop', { action: 'open', url: 'https://1.1.1.1/checkout' });
    assert.match(
      (
        await computer.act('shop', {
          action: 'evaluate',
          script: 'document.body.dataset.modified = "true"',
        })
      ).text,
      /Script result/,
    );
    await assert.rejects(computer.cardDestinations('shop', fields), /script ran on this document/);
    await computer.act('shop', { action: 'reload' });
    model.document = `loader-${++documents}`;
    const fresh = await computer.cardDestinations('shop', fields);
    await computer.fillCard({ ...entry, ...fresh });
    assert.equal(model.values.get('@e4'), card.cardNumber);
    assert.doesNotMatch((await computer.act('shop', { action: 'snapshot' })).text, /4242/);
    await computer.act('shop', { action: 'open', url: 'https://1.1.1.1/checkout' });
    const priced = await computer.cardDestinations('shop', fields);
    const submitted = clicks;
    model.text = 'Checkout\nTotal €49.90 with card surcharge, order 737-12';
    await assert.rejects(
      computer.fillCard({ ...entry, ...priced, submitSelector: '@e3' }),
      (error: unknown) =>
        error instanceof BrowserActionError && error.code === 'browser_card_total',
    );
    await computer.act('shop', { action: 'open', url: 'https://1.1.1.1/checkout' });
    let reads = 0;
    model.text = () => (++reads < 3 ? 'Checkout\nTotal €39.90' : 'Checkout\nTotal €49.90');
    const delayed = await computer.cardDestinations('shop', fields);
    await assert.rejects(
      computer.fillCard({ ...entry, ...delayed, submitSelector: '@e3' }),
      (error: unknown) =>
        error instanceof BrowserActionError && error.code === 'browser_card_total',
    );
    assert.equal(reads, 3);
    assert.equal(clicks, submitted);
    model.text = undefined;
    await computer.act('shop', { action: 'open', url: 'https://1.1.1.1/checkout' });
    await assert.rejects(
      computer.cardDestinations('shop', fields),
      (error: unknown) =>
        error instanceof BrowserActionError && error.code === 'browser_card_unread',
    );
  } finally {
    await computer.dispose();
    await devtools.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('discarding a task closes only its tab and throwaway data, and the owner profile stays', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nod-browser-discard-'));
  const fixture = stagedLoginBrowser();
  const computer = createBrowserFixture({ dataRoot: directory, run: fixture.run });
  const runtime = join(directory, 'runtime');
  try {
    for (const dir of ['profiles/owner', 'downloads/old']) {
      await mkdir(join(runtime, dir), { recursive: true });

[Showing lines 1-1263 of 10095 (50.0KB limit). Use offset=1264 to continue.]