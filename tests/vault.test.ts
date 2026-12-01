import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { act, createElement } from 'react';
import { JSDOM } from 'jsdom';
import { runProcess } from '../src/providers/process.ts';
import { Vault } from '../src/web/pages/vault.tsx';
import { Payment } from '../src/web/pages/payment.tsx';
import { SetupActions } from '../src/web/components/setup-link.tsx';
import { messageSetupLinks } from '../src/web/lib/message-links.ts';
import { paymentInvitation } from '../src/runtime/communication.ts';
import { VaultItemForm } from '../src/web/components/vault-item-form.tsx';
import { VaultDetails } from '../src/web/components/vault-details.tsx';
import { pageDataCache } from '../src/web/lib/page-data-cache.ts';
import Fastify, { type FastifyInstance } from 'fastify';
import pg, { DatabaseError } from 'pg';
import { BrowserActionError, type CredentialInput } from '../src/ports/computer.ts';
import { browserErrorMessage } from '../src/shared/browser-errors.ts';
import { registerLocalAccess } from '../src/server/access.ts';
import { normalizedEmail } from '../src/server/email-address.ts';
import {
  checkedKeyStore,
  createVault,
  credentialOrigin,
  sealCredential,
} from '../src/server/vault.ts';
import type { VaultCardEntry, VaultLoginEntry } from '../src/shared/contracts.ts';
import { parsePasswordCsv } from '../src/shared/password-import.ts';
import { createPayments } from '../src/server/payments.ts';
import type { CardEntry } from '../src/ports/computer.ts';
import { withFailureLog } from '../src/server/failure-log.ts';
import { cancelTurnOperations } from '../src/server/turn-cancellation.ts';
import { afterCommit } from '../src/server/transaction.ts';

async function seedTurns(pool: pg.Pool) {
  await pool.query(
    'CREATE TABLE threads(id uuid PRIMARY KEY,owner_id text NOT NULL,archived_at timestamptz)',
  );
  await pool.query(
    "CREATE TABLE turns(id uuid PRIMARY KEY,parent_turn_id uuid,owner_id text NOT NULL,thread_id uuid NOT NULL REFERENCES threads(id),source text NOT NULL DEFAULT 'user',source_id text,status text NOT NULL DEFAULT 'running',waiting_reason text,background boolean NOT NULL DEFAULT false,started_at timestamptz,session_id uuid GENERATED ALWAYS AS (CASE WHEN background THEN id ELSE thread_id END) STORED)",
  );
  const threads = new Map<string, string>();
  const turn = async (owner = 'local-development', background = false) => {
    let threadId = threads.get(owner);
    if (!threadId) {
      threadId = randomUUID();
      threads.set(owner, threadId);
      await pool.query('INSERT INTO threads(id,owner_id) VALUES($1,$2)', [threadId, owner]);
    }
    const turnId = randomUUID();
    await pool.query('INSERT INTO turns(id,owner_id,thread_id,background) VALUES($1,$2,$3,$4)', [
      turnId,
      owner,
      threadId,
      background,
    ]);
    return { threadId, turnId };
  };
  const archive = async (owner = 'local-development') => {
    await pool.query('UPDATE threads SET archived_at=now() WHERE id=$1', [threads.get(owner)]);
    threads.delete(owner);
  };
  const wait = async (ref: { turnId: string }, reason = 'credentials') => {
    await pool.query(
      "UPDATE turns SET status='waiting',waiting_reason=$2,started_at=coalesce(started_at,clock_timestamp()) WHERE id=$1",
      [ref.turnId, reason],
    );
  };
  const resume = async (ref: { threadId: string; turnId: string }, source = 'credentials') => {
    const turnId = randomUUID();
    await pool.query(
      `INSERT INTO turns(id,owner_id,thread_id,source,source_id,parent_turn_id,started_at)
       SELECT $1,owner_id,thread_id,'resume',$3,id,clock_timestamp() FROM turns WHERE id=$2`,
      [turnId, ref.turnId, `${source}:${ref.turnId}`],
    );
    return { threadId: ref.threadId, turnId };
  };
  return { turn, archive, wait, resume };
}

async function vaultFixture() {
  const schema = `test_vault_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({
    connectionString: process.env.TEST_DATABASE_URL,
    options: `-c search_path=${schema}`,
    connectionTimeoutMillis: 1000,
  });
  const seeded = await seedTurns(pool);
  const app = Fastify();
  const calls = { injected: 0 };
  const inspecting = async () => ({
    origin: 'https://example.com',
    url: 'https://example.com/login',
  });
  let cancelAtCommit: string | undefined;
  let absent: string | undefined;
  const database = new Proxy(pool, {
    get(target, member) {
      if (member === 'connect')
        return async () => {
          const client = await target.connect();
          return new Proxy(client, {
            get(connection, key) {
              if (key === 'query')
                return async (...args: Parameters<typeof client.query>) => {
                  const value = await client.query(...args);
                  if (args[0] === 'COMMIT' && cancelAtCommit) {
                    const turnId = cancelAtCommit;
                    cancelAtCommit = undefined;
                    await pool.query("UPDATE turns SET status='cancelled' WHERE id=$1", [turnId]);
                    cancelTurnOperations([turnId]);
                  }
                  return value;
                };
              const value = Reflect.get(connection, key);
              return typeof value === 'function' ? value.bind(connection) : value;
            },
          });
        };
      const value = Reflect.get(target, member);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const vault = await createVault(database, {
    keyStore: { id: 'fixture', configured: true, getKey: async () => randomBytes(32) },
    page: async (_id, step) => ({
      ...(await inspecting()),
      ...(step?.selector && step.selector === absent ? { controls: [] } : {}),
    }),
    inject: async () => {
      calls.injected++;
    },
  });
  vault.registerRoutes(app);
  return {
    ...seeded,
    pool,
    app,
    vault,
    calls,
    cancelBeforeEntry(turnId: string) {
      cancelAtCommit = turnId;
    },
    removeFromPage(selector?: string) {
      absent = selector;
    },
    close: async () => {
      await app.close();
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    },
  };
}

test(
  'a saved login stopped before entry enters nothing and stays not entered',
  { skip: !process.env.TEST_DATABASE_URL },
  async () => {
    const f = await vaultFixture();
    try {
      const entry = await f.vault.saveLogin({
        label: 'Example',
        origin: 'https://example.com',
        username: 'synthetic@example.com',
        password: 'fixture-secret',
      });
      const turn = await f.turn();
      f.cancelBeforeEntry(turn.turnId);
      await assert.rejects(
        f.vault.fill(turn, 'local-development', entry.id, {
          origin: 'https://example.com',
          usernameSelector: '#username',
          passwordSelector: '#password',
        }),
        (error: unknown) =>
          error instanceof Error && 'notEntered' in error && error.notEntered === true,
      );
      assert.equal(f.calls.injected, 0);
      assert.deepEqual((await f.pool.query('SELECT status FROM vault_uses')).rows, [
        { status: 'not_entered' },
      ]);
    } finally {
      await f.close();
    }
  },
);

test(
  'a sign-in step for a control that is not on the page is refused before a saved login is spent',
  { skip: !process.env.TEST_DATABASE_URL },
  async () => {
    const f = await vaultFixture();
    try {
      const step = {
        origin: 'https://example.com',
        usernameSelector: '#username',
        passwordSelector: '#password',
        submitSelector: '#sign-in',
      };
      const entry = await f.vault.saveLogin({
        label: 'Example',
        origin: step.origin,
        username: 'synthetic@example.com',
        password: 'fixture-secret',
      });
      const missing = /not on the current page, so nothing was entered/;
      const turn = await f.turn();
      for (const selector of ['#username', '#password', '#sign-in']) {
        f.removeFromPage(selector);
        await assert.rejects(f.vault.fill(turn, 'local-development', entry.id, step), missing);
      }
      assert.equal((await f.pool.query('SELECT 1 FROM vault_uses')).rowCount, 0);
      f.removeFromPage();
      assert.equal(await f.vault.fill(turn, 'local-development', entry.id, step), true);
      assert.equal(f.calls.injected, 1);
    } finally {
      await f.close();
    }
  },
);

test(
  'interrupted Vault claims and private entry retain uncertainty without replay or secret diagnostics',
  { skip: !process.env.TEST_DATABASE_URL },
  async () => {
    const { createVaultUses, VaultUseError } = await import('../src/server/vault-use.ts');
    const f = await vaultFixture();
    try {
      let loseCommit = false;
      const pool = new Proxy(f.pool, {
        get(target, key) {
          if (key === 'connect')
            return async () => {
              const client = await target.connect();
              return new Proxy(client, {
                get(connection, member) {
                  if (member === 'query')
                    return async (...args: Parameters<typeof client.query>) => {
                      const result = await client.query(...args);
                      if (args[0] === 'COMMIT' && loseCommit) {
                        loseCommit = false;
                        throw new DatabaseError('fixture-private-value', 0, 'error');
                      }
                      return result;
                    };
                  const value = Reflect.get(connection, member);
                  return typeof value === 'function' ? value.bind(connection) : value;
                },
              });
            };
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const uses = await createVaultUses(pool, 'local-development');
      const turn = await f.turn();
      const use = {
        id: randomUUID(),
        ownerId: 'local-development',
        ...turn,
        origin: 'https://fixture.test',
        kind: 'password',
      };
      let entries = 0;
      const operation = {
        perform: async () => {
          entries++;
        },
      };
      const uncertain = (error: unknown) =>
        error instanceof VaultUseError && error.statusCode === 502;
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let finish!: () => void;
      const held = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const concurrent = { ...use, id: randomUUID() };
      const running = uses.run(concurrent, {
        perform: async () => {
          entered();
          await held;
        },
      });
      try {
        await started;
        await assert.rejects(
          uses.run(concurrent, {
            prepare: async () => {
              throw new Error('Synthetic preparation failure');
            },
            perform: operation.perform,
          }),
          /preparation failure/,
        );
        assert.equal(
          (await f.pool.query('SELECT status FROM vault_uses WHERE id=$1', [concurrent.id])).rows[0]
            .status,
          'running',
        );
      } finally {
        finish();
        await running;
      }
      assert.equal(
        (await f.pool.query('SELECT status FROM vault_uses WHERE id=$1', [concurrent.id])).rows[0]
          .status,
        'submitted',
      );
      const failures: Array<{
        event: string;
        error: unknown;
        context?: Record<string, unknown>;
      }> = [];
      const record = (event: string, error: unknown, context?: Record<string, unknown>) => {
        failures.push({ event, error, context });
      };
      loseCommit = true;
      await withFailureLog(record, async () => {
        await assert.rejects(uses.run(use, operation), uncertain);
      });
      assert.equal(entries, 0);
      assert.equal(
        (await f.pool.query('SELECT status FROM vault_uses WHERE id=$1', [use.id])).rows[0].status,
        'uncertain',
      );
      await assert.rejects(
        uses.run(use, operation),
        (error: unknown) => error instanceof VaultUseError && error.statusCode === 409,
      );
      await f.pool
        .query(`CREATE FUNCTION reject_uncertain() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.status='uncertain' THEN RAISE EXCEPTION 'Synthetic uncertainty write failure'; END IF;
      RETURN NEW; END $$; CREATE TRIGGER reject_uncertain BEFORE UPDATE ON vault_uses FOR EACH ROW EXECUTE FUNCTION reject_uncertain()`);
      const failed = { ...use, id: randomUUID() };
      await assert.rejects(
        uses.run(failed, {
          perform: async () => {
            entries++;
            throw new Error('Synthetic browser failure');
          },
        }),
        uncertain,
      );
      assert.equal(entries, 1);
      assert.equal(
        (await f.pool.query('SELECT status FROM vault_uses WHERE id=$1', [failed.id])).rows[0]
          .status,
        'running',
      );
      await assert.rejects(
        uses.run(failed, operation),
        (error: unknown) => error instanceof VaultUseError && error.statusCode === 409,
      );
      assert.equal(entries, 1);
      await f.pool.query('DROP TRIGGER reject_uncertain ON vault_uses');
      await createVaultUses(f.pool, 'local-development');
      assert.equal(
        (await f.pool.query('SELECT status FROM vault_uses WHERE id=$1', [failed.id])).rows[0]
          .status,
        'uncertain',
      );
      const interrupted = { ...use, id: randomUUID() };
      let websiteSubmissions = 0;
      await withFailureLog(record, async () => {
        await assert.rejects(
          uses.run(interrupted, {
            perform: async () => {
              websiteSubmissions++;
              throw new BrowserActionError('browser_card_changed', 'fixture-private-value');
            },
          }),
          uncertain,
        );
      });
      assert.equal(websiteSubmissions, 1);
      assert.equal(
        (await f.pool.query('SELECT status FROM vault_uses WHERE id=$1', [interrupted.id])).rows[0]
          .status,
        'uncertain',
      );
      await assert.rejects(
        uses.run(interrupted, { perform: operation.perform }),
        (error: unknown) => error instanceof VaultUseError && error.statusCode === 409,
      );
      assert.equal(websiteSubmissions, 1);
      const scripted = { ...use, id: randomUUID() };
      await assert.rejects(
        uses.run(scripted, {
          perform: async () => {
            throw new BrowserActionError('browser_card_reload', 'fixture-private-value');
          },
        }),
        (error: unknown) => {
          assert.ok(error instanceof VaultUseError);
          assert.equal(error.statusCode, 502);
          assert.match(error.message, /Reload the page/);
          assert.equal(error.message.includes('fixture-private-value'), false);
          return true;
        },
      );
      assert.equal(
        (await f.pool.query('SELECT status FROM vault_uses WHERE id=$1', [scripted.id])).rows[0]
          .status,
        'uncertain',
      );
      await assert.rejects(
        uses.run(scripted, { perform: operation.perform }),
        (error: unknown) => error instanceof VaultUseError && error.statusCode === 409,
      );
      const beforeRecovery = entries;
      await uses.run({ ...use, id: randomUUID() }, operation);
      assert.equal(entries, beforeRecovery + 1);
      for (const code of ['ECONNRESET', 'UND_ERR_SOCKET']) {
        const disconnected = { ...use, id: randomUUID() };
        await withFailureLog(record, async () => {
          await assert.rejects(
            uses.run(disconnected, {
              perform: async () => {
                throw Object.assign(new Error('fixture-private-value'), { code });
              },
            }),
            uncertain,
          );
        });
      }
      const stoppedPreparation = { ...use, id: randomUUID() };
      const beforePreparation = entries;
      await assert.rejects(
        uses.run(stoppedPreparation, {
          prepare: async () => {
            cancelTurnOperations([stoppedPreparation.turnId]);
            return false;
          },
          perform: operation.perform,
        }),
        (error: unknown) =>
          error instanceof VaultUseError && error.statusCode === 409 && error.notEntered,
      );
      assert.equal(entries, beforePreparation);
      assert.equal(
        (await f.pool.query('SELECT 1 FROM vault_uses WHERE id=$1', [stoppedPreparation.id]))
          .rowCount,
        0,
      );
      const lifetime = new AbortController();
      const closingUses = await createVaultUses(
        f.pool,
        'local-development',
        undefined,
        lifetime.signal,
      );
      const afterShutdown = { ...use, id: randomUUID() };
      lifetime.abort();
      const entriesBeforeShutdown = entries;
      await assert.rejects(
        closingUses.run(afterShutdown, operation),
        (error: unknown) =>
          error instanceof VaultUseError && error.statusCode === 409 && error.notEntered,
      );
      assert.equal(entries, entriesBeforeShutdown);
      assert.equal(
        (await f.pool.query('SELECT 1 FROM vault_uses WHERE id=$1', [afterShutdown.id])).rowCount,
        0,
      );
      const unfinished = { ...use, id: randomUUID() };
      await withFailureLog(record, async () => {
        await assert.rejects(
          uses.run(unfinished, {
            perform: async () => {
              websiteSubmissions++;
              return true;
            },
            complete: async () => {
              throw new Error('fixture-private-value');
            },
          }),
          uncertain,
        );
      });
      assert.equal(websiteSubmissions, 2);
      assert.equal(
        (await f.pool.query('SELECT status FROM vault_uses WHERE id=$1', [unfinished.id])).rows[0]
          .status,
        'uncertain',
      );
      await assert.rejects(
        uses.run(unfinished, { perform: operation.perform }),
        (error: unknown) => error instanceof VaultUseError && error.statusCode === 409,
      );
      assert.equal(websiteSubmissions, 2);
      const malformed = { ...use, id: randomUUID(), kind: 'fixture-private-value' };
      await withFailureLog(record, async () => {
        await assert.rejects(
          uses.run(malformed, {
            perform: async () => {
              throw Object.assign(new BrowserActionError('browser_card_changed'), {
                code: 'fixture-private-value',
              });
            },
          }),
          uncertain,
        );
      });
      assert.deepEqual(
        failures
          .filter((failure) => failure.event === 'vault_private_operation_interrupted')
          .map((failure) => failure.context),
        [
          { stage: 'claim', kind: 'password', cause: 'database' },
          {
            stage: 'entry',
            kind: 'password',
            cause: 'browser',
            browserCode: 'browser_card_changed',
          },
          { stage: 'entry', kind: 'password', cause: 'transport' },
          { stage: 'entry', kind: 'password', cause: 'transport' },
          { stage: 'completion', kind: 'password', cause: 'operation' },
          { stage: 'entry', kind: 'other', cause: 'browser' },
        ],
      );
      assert.equal(
        JSON.stringify(
          failures.map(({ event, error, context }) => ({
            event,
            message: error instanceof Error ? error.message : String(error),
            stack: error instanceof Error ? error.stack : undefined,
            context,
          })),
        ).includes('fixture-private-value'),
        false,
      );
    } finally {
      await f.close();
    }
  },
);

test(
  'saved logins keep exact websites, owners and one entry per account in a task',
  { skip: !process.env.TEST_DATABASE_URL, timeout: 30_000 },
  async (t) => {
    const schema = `test_vault_accounts_${randomUUID().replaceAll('-', '')}`;
    const admin = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const pool = new pg.Pool({
      connectionString: process.env.TEST_DATABASE_URL,
      options: `-c search_path=${schema}`,
    });
    const { turn, archive } = await seedTurns(pool);
    const owner = 'local-development';
    const key = randomBytes(32);
    const injections: CredentialInput[] = [];
    let observedOrigin = 'https://example.com';
    const vault = await createVault(pool, {
      keyStore: { id: 'fixture', configured: true, getKey: async () => key },
      page: async () => ({ origin: observedOrigin, url: `${observedOrigin}/login` }),
      inject: async (input) => {
        injections.push(input);
      },
    });
    const identifier = (origin = 'https://example.com') => ({ origin, usernameSelector: '#login' });
    const password = (origin = 'https://example.com') => ({
      origin,
      passwordSelector: '#password',
    });
    const combined = (origin = 'https://example.com') => ({
      origin,
      usernameSelector: '#account',
      passwordSelector: '#password',
    });
    const code = (origin: string) => ({ origin, kind: 'otp' as const, passwordSelector: '#code' });
    try {
      const first = await vault.saveLogin({
        label: 'Personal',
        origin: 'https://example.com',
        username: 'same-first@example.test',
        password: 'first-password',
      });
      const second = await vault.saveLogin({
        label: 'Work',
        origin: 'https://example.com',
        username: 'same-second@example.test',
        password: 'second-password',
      });

      await t.test('root and www entry types into the real destination only', async (t) => {
        t.after(() => {
          observedOrigin = 'https://example.com';
        });
        for (const [savedOrigin, destination] of [
          ['https://example.net:8443', 'https://www.example.net:8443'],
          ['https://www.example.org:9443', 'https://example.org:9443'],
          ['https://tenant.github.io:8443', 'https://www.tenant.github.io:8443'],
          ['https://xn--bcher-kva.de:7443', 'https://www.xn--bcher-kva.de:7443'],
        ] as const) {
          observedOrigin = destination;
          const saved = await vault.saveLogin({
            label: 'Synthetic root and www account',
            origin: savedOrigin,
            username: 'synthetic-account@example.test',
            password: 'synthetic-www-password',
            authenticatorKey: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP',
          });
          const original = (
            await pool.query('SELECT origin,ciphertext FROM vault_entries WHERE id=$1', [saved.id])
          ).rows[0];
          const task = await turn();
          assert.equal(await vault.fill(task, owner, saved.id, identifier(destination)), true);
          assert.equal(injections.at(-1)?.origin, destination);
          assert.equal(injections.at(-1)?.username, 'synthetic-account@example.test');
          assert.equal(await vault.fill(task, owner, saved.id, password(destination)), true);
          assert.equal(injections.at(-1)?.password, 'synthetic-www-password');
          assert.equal(await vault.fill(task, owner, saved.id, password(destination)), false);
          assert.equal((await vault.authenticatorLogin(task, owner, destination))?.id, saved.id);
          assert.equal(await vault.fill(task, owner, saved.id, code(destination)), true);
          assert.match(injections.at(-1)?.code ?? '', /^\d{6}$/);
          assert.equal(await vault.fill(task, owner, saved.id, code(destination)), false);
          assert.deepEqual(
            (
              await pool.query('SELECT DISTINCT origin FROM vault_uses WHERE item_id=$1', [
                saved.id,
              ])
            ).rows,
            [{ origin: destination }],
          );
          assert.deepEqual(
            (
              await pool.query('SELECT origin,ciphertext FROM vault_entries WHERE id=$1', [
                saved.id,
              ])
            ).rows[0],
            original,
          );
        }
      });

      await t.test('www matching refuses other sites and keeps exact excluded hosts', async (t) => {
        t.after(() => {
          observedOrigin = 'https://example.com';
        });
        for (const [savedOrigin, destination] of [
          ['https://example.net:9444', 'https://www.example.net:9445'],
          ['https://example.net:9446', 'https://login.example.net:9446'],
          ['https://login.example.net:9447', 'https://www.login.example.net:9447'],
          ['https://example.net:9448', 'https://www.www.example.net:9448'],
          ['https://www.com', 'https://www.www.com'],
          ['https://www.www.com', 'https://www.com'],
          ['https://www.ck', 'https://www.www.ck'],
          ['https://www.www.ck', 'https://www.ck'],
          ['https://co.uk', 'https://www.co.uk'],
          ['https://github.io', 'https://www.github.io'],
          ['https://first.github.io', 'https://www.second.github.io'],
          ['https://fixture.invalid', 'https://www.fixture.invalid'],
          ['https://localhost', 'https://www.localhost'],
        ] as const) {
          const saved = await vault.saveLogin({
            label: 'Synthetic excluded login',
            origin: savedOrigin,
            username: 'excluded',
            password: 'excluded-password',
          });
          observedOrigin = destination;
          const before = injections.length;
          await assert.rejects(vault.fill(await turn(), owner, saved.id, combined(destination)));
          assert.equal(injections.length, before);
          observedOrigin = savedOrigin;
          assert.equal(
            await vault.fill(await turn(), owner, saved.id, combined(savedOrigin)),
            true,
          );
          assert.equal(injections.at(-1)?.origin, savedOrigin);
        }
        for (const [origin, alternate] of [
          ['https://127.0.0.1:9449', 'https://www.127.0.0.1:9449'],
          ['https://[::1]:9449', 'https://www.[::1]:9449'],
        ] as const) {
          const saved = await vault.saveLogin({
            label: 'Synthetic IP login',
            origin,
            username: 'ip-account',
            password: 'ip-password',
          });
          observedOrigin = alternate;
          const before = injections.length;
          await assert.rejects(
            vault.fill(await turn(), owner, saved.id, combined(alternate)),
            /website address is not valid/,
          );
          assert.equal(injections.length, before);
          observedOrigin = origin;
          assert.equal(await vault.fill(await turn(), owner, saved.id, combined(origin)), true);
          assert.equal(injections.at(-1)?.origin, origin);
        }
      });

      await t.test('saved logins stay with their owner, live task and actual page', async () => {
        const foreign = {
          id: randomUUID(),
          owner_id: 'foreign-owner',
          origin: 'https://example.com',
        };
        await pool.query(
          'INSERT INTO vault_entries(id,owner_id,label,origin,username_hint,ciphertext) VALUES($1,$2,$3,$4,$5,$6)',
          [
            foreign.id,
            foreign.owner_id,
            'Foreign',
            foreign.origin,
            'fo…',
            sealCredential(key, foreign, { username: 'foreign-user', password: 'foreign-secret' }),
          ],
        );
        const before = injections.length;
        await assert.rejects(vault.fill(await turn(), owner, foreign.id, combined()));
        await assert.rejects(
          vault.fill(await turn('foreign-owner'), 'foreign-owner', foreign.id, combined()),
        );
        observedOrigin = 'https://www.example.com';
        await assert.rejects(
          vault.fill(await turn(), owner, first.id, combined()),
          /origin changed/,
        );
        observedOrigin = 'https://example.com';
        const ended = await turn();
        await pool.query("UPDATE turns SET status='cancelled' WHERE id=$1", [ended.turnId]);
        await assert.rejects(vault.fill(ended, owner, first.id, combined()));
        const archived = await turn();
        await archive();
        await assert.rejects(vault.fill(archived, owner, first.id, combined()));
        assert.equal(injections.length, before);
      });

      await t.test('one task can use two saved accounts once each', async () => {
        const task = await turn();
        const before = injections.length;
        assert.equal(await vault.fill(task, owner, first.id, combined()), true);
        assert.equal(await vault.fill(task, owner, second.id, combined()), true);
        assert.deepEqual(
          injections.slice(before).map((entry) => entry.username),
          ['same-first@example.test', 'same-second@example.test'],
        );
        assert.equal(await vault.fill(task, owner, first.id, combined()), false);
        assert.equal(await vault.fill(task, owner, second.id, combined()), false);
        assert.equal(injections.length, before + 2);
      });
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);

test(
  'payment cards stay encrypted, owner-bound and separate from saved website logins',
  { skip: !process.env.TEST_DATABASE_URL, timeout: 30_000 },
  async (t) => {
    const schema = `test_vault_cards_${randomUUID().replaceAll('-', '')}`;
    const admin = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const pool = new pg.Pool({
      connectionString: process.env.TEST_DATABASE_URL,
      options: `-c search_path=${schema}`,
    });
    const key = randomBytes(32);
    const headers = {
      host: 'localhost:4310',
      origin: 'http://localhost:4310',
      cookie: 'nod-access-4310=synthetic-local-access',
    };
    const expiryYear = new Date().getUTCFullYear() + 3;
    const input = {
      kind: 'card',
      label: 'Everyday card',
      cardholder: 'Synthetic Cardholder',
      cardNumber: '4242 4242-4242 4242',
      expiryMonth: 12,
      expiryYear,
    };
    await pool.query(`
      CREATE TABLE threads(id uuid PRIMARY KEY,owner_id text NOT NULL,archived_at timestamptz);
      CREATE TABLE turns(id uuid PRIMARY KEY,parent_turn_id uuid,owner_id text NOT NULL,thread_id uuid NOT NULL REFERENCES threads(id),source text NOT NULL DEFAULT 'user',source_id text,status text NOT NULL DEFAULT 'running',waiting_reason text,background boolean NOT NULL DEFAULT false,started_at timestamptz,finished_at timestamptz,session_id uuid GENERATED ALWAYS AS (CASE WHEN background THEN id ELSE thread_id END) STORED);
    `);
    const start = async () => {
      const app = Fastify({ logger: false });
      registerLocalAccess(app, 4310, { key: 'synthetic-local-access' });
      const vault = await createVault(pool, {
        keyStore: { id: 'synthetic', configured: true, getKey: async () => key },
        inject: async () => assert.fail('Cards must never enter a website login.'),
      });
      vault.registerRoutes(app);
      return { app, vault };
    };
    const { app } = await start();
    const create = async (payload: Record<string, unknown> = input) => {
      const response = await app.inject({ method: 'POST', url: '/api/vault', headers, payload });
      assert.equal(response.statusCode, 200, response.body);
      return response.json<VaultCardEntry>();
    };
    const read = (id: string, field: string, instance: FastifyInstance = app) =>
      instance.inject({ method: 'POST', url: `/api/vault/${id}/${field}`, headers, payload: {} });
    const update = (
      id: string,
      payload: Record<string, unknown>,
      instance: FastifyInstance = app,
    ) => instance.inject({ method: 'PATCH', url: `/api/vault/${id}`, headers, payload });
    try {
      const first = await create();
      await create({
        ...input,
        label: 'Travel card',
        cardNumber: '378282246310005',
      });
      await t.test('foreign records and transplanted ciphertext cannot reveal a card', async () => {
        const foreign = await create({ ...input, label: 'Foreign card' });
        await pool.query('UPDATE vault_cards SET owner_id=$2 WHERE id=$1', [
          foreign.id,
          'foreign-owner',
        ]);
        assert.equal((await read(foreign.id, 'card-number')).statusCode, 404);
        assert.equal((await update(foreign.id, input)).statusCode, 404);
        const transplanted = await create({ ...input, label: 'Transplanted card' });
        await pool.query(
          'UPDATE vault_cards SET ciphertext=(SELECT ciphertext FROM vault_cards WHERE id=$2) WHERE id=$1',
          [transplanted.id, first.id],
        );
        for (const result of [
          await read(transplanted.id, 'card-number'),
          await update(transplanted.id, input),
        ]) {
          assert.equal(result.statusCode, 500);
        }
        await app.inject({ method: 'DELETE', url: `/api/vault/${foreign.id}`, headers });
        assert.equal(
          (await pool.query('SELECT id FROM vault_cards WHERE id=$1', [foreign.id])).rowCount,
          1,
        );
      });

      await t.test('Nod never keeps a security code', async () => {
        for (const response of [
          await app.inject({
            method: 'POST',
            url: '/api/vault',
            headers,
            payload: { ...input, label: 'With code', securityCode: '737' },
          }),
          await update(first.id, { ...input, securityCode: '737' }),
        ])
          assert.equal(response.statusCode, 400);
      });
    } finally {
      await app.close();
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);
test(
  'saved login reads and edits stay explicit, owned and outside list metadata',
  { skip: !process.env.TEST_DATABASE_URL, timeout: 30_000 },
  async (t) => {
    const schema = `test_vault_logins_${randomUUID().replaceAll('-', '')}`;
    const admin = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const pool = new pg.Pool({
      connectionString: process.env.TEST_DATABASE_URL,
      options: `-c search_path=${schema}`,
    });
    await pool.query(
      'CREATE TABLE threads(id uuid PRIMARY KEY,owner_id text NOT NULL,archived_at timestamptz)',
    );
    await pool.query(
      "CREATE TABLE turns(id uuid PRIMARY KEY,parent_turn_id uuid,owner_id text NOT NULL,thread_id uuid NOT NULL REFERENCES threads(id),source text NOT NULL DEFAULT 'user',source_id text,status text NOT NULL DEFAULT 'running')",
    );
    const key = randomBytes(32);
    const headers = {
      host: 'localhost:4310',
      origin: 'http://localhost:4310',
      cookie: 'nod-access-4310=synthetic-local-access',
    };
    const start = async (getKey: () => Promise<Buffer> = async () => key) => {
      const instance = Fastify({ logger: false });
      registerLocalAccess(instance, 4310, { key: 'synthetic-local-access' });
      const vault = await createVault(pool, {
        keyStore: checkedKeyStore(pool, { id: 'fixture', configured: true, getKey }),
        inject: async () => assert.fail('Viewing or editing a login must not fill a browser.'),
      });
      vault.registerRoutes(instance);
      return instance;
    };
    let app: FastifyInstance = await start();
    const patch = (id: string, payload: Record<string, unknown>) =>
      app.inject({ method: 'PATCH', url: `/api/vault/${id}`, headers, payload });
    const read = (id: string, field: 'details' | 'password') =>
      app.inject({ method: 'POST', url: `/api/vault/${id}/${field}`, headers, payload: {} });
    const save = async (label: string, origin = 'https://accounts.example.test:8443') => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/vault',
        headers,
        payload: {
          label,
          origin,
          username: `${label}@example.test`,
          password: `${label}-secret`,
        },
      });
      assert.equal(response.statusCode, 200);
      return response.json<VaultLoginEntry>();
    };
    try {
      await save('First');
      await save('Second');

      await t.test(
        'saved website URLs keep the exact origin and reject unsafe addresses',
        async () => {
          for (const [index, [url, origin]] of [
            ['https://www.example.com/uk/', 'https://www.example.com'],
            ['example.com/uk/?locale=en#login', 'https://example.com'],
            [
              ' https://accounts.example.test:8443/login?next=home#form ',
              'https://accounts.example.test:8443',
            ],
            ['http://localhost:4310/login', 'http://localhost:4310'],
          ].entries()) {
            const entry = await save(`Website ${index}`, url);
            assert.equal(entry.origin, origin);
            assert.equal((await read(entry.id, 'details')).json().origin, origin);
            assert.equal((await save(`Website ${index}`, origin)).id, entry.id);
            assert.equal(credentialOrigin(origin), origin);
            assert.throws(() => credentialOrigin(url));
          }
          const before = (await pool.query('SELECT count(*) FROM vault_entries')).rows[0].count;
          for (const origin of [
            'http://example.com/login',
            'https://user:synthetic-password@example.com/login',
            'https://user@example.com/login',
            'ftp://example.com/login',
            'https://router/login',
            'https://',
          ]) {
            const response = await app.inject({
              method: 'POST',
              url: '/api/vault',
              headers,
              payload: { label: 'Refused', origin, username: 'synthetic' },
            });
            assert.equal(response.statusCode, 400, origin);
          }
          assert.equal(
            (await pool.query('SELECT count(*) FROM vault_entries')).rows[0].count,
            before,
          );
        },
      );

      await t.test(
        'an import adds new logins encrypted and keeps the ones already saved',
        async () => {
          const existing = await app.inject({
            method: 'POST',
            url: '/api/vault',
            headers,
            payload: {
              label: 'Kept',
              origin: 'https://import.example.com',
              username: 'kept@example.test',
              password: 'kept-original-secret',
            },
          });
          assert.equal(existing.statusCode, 200);
          const { logins, unreadable } = parsePasswordCsv(
            'name,url,username,password,note\n' +
              'Kept,https://import.example.com/login,kept@example.test,kept-changed-secret,\n' +
              'Fresh,http://import.example.com/,fresh@example.test,fresh-import-secret,\n' +
              'Fresh again,https://import.example.com,fresh@example.test,fresh-import-secret,\n' +
              ',https://other.example.org,,other-import-secret,\n' +
              'App,android://key@com.fixture.app/,ana,app-import-secret,\n',
          );
          assert.equal(unreadable, 1);
          const imported = await app.inject({
            method: 'POST',
            url: '/api/vault/import',
            headers,
            payload: {
              logins: [
                ...logins,
                {
                  label: 'Router',
                  origin: 'https://router',
                  username: 'admin',
                  password: 'router-import-secret',
                },
                {
                  label: 'Path',
                  origin: 'https://path.fixture.test/login',
                  username: 'path',
                  password: 'path-import-secret',
                },
                { ...logins[0], notes: 'Synthetic note' },
              ],
            },
          });
          assert.equal(imported.statusCode, 200);
          assert.deepEqual(imported.json(), {
            imported: 2,
            existing: 2,
            skipped: 3,
            authenticatorKeys: 0,
          });
          assert.equal(imported.body.includes('secret'), false);
          const listed = (await app.inject({ url: '/api/vault', headers })).json<
            VaultLoginEntry[]
          >();
          const fresh = listed.find((entry) => entry.label === 'Fresh again');
          const other = listed.find((entry) => entry.label === 'other.example.org');
          assert.equal(fresh?.origin, 'https://import.example.com');
          assert.equal(other?.origin, 'https://other.example.org');
          assert.equal((await read(fresh!.id, 'password')).json().password, 'fresh-import-secret');
          const kept = listed.find((entry) => entry.label === 'Kept');
          assert.equal((await read(kept!.id, 'password')).json().password, 'kept-original-secret');
          const stored = await pool.query(
            'SELECT label,origin,username_hint,ciphertext FROM vault_entries',
          );
          assert.equal(JSON.stringify(stored.rows).includes('import-secret'), false);
          assert.equal(JSON.stringify(stored.rows).includes('fresh@example.test'), false);
          const keyed = parsePasswordCsv(
            'Title,Url,Username,Password,OTPAuth\n' +
              'Kept,https://import.example.com,kept@example.test,kept-changed-secret,otpauth://totp/Kept?secret=JBSWY3DPEHPK3PXP\n' +
              'Keyed,https://keyed.example.com,keyed@example.test,keyed-import-secret,JBSWY3DPEHPK3PXPJBSWY3DP\n',
          );
          const rekeyed = await app.inject({
            method: 'POST',
            url: '/api/vault/import',
            headers,
            payload: {
              logins: [
                ...keyed.logins,
                {
                  label: 'Bad key',
                  origin: 'https://bad-key.example.com',
                  username: 'bad@example.test',
                  password: 'bad-key-import-secret',
                  authenticatorKey: 'otpauth://hotp/Bad?secret=JBSWY3DPEHPK3PXP',
                },
              ],
            },
          });
          assert.deepEqual(rekeyed.json(), {
            imported: 1,
            existing: 1,
            skipped: 1,
            authenticatorKeys: 2,
          });
          const relisted = (await app.inject({ url: '/api/vault', headers })).json<
            VaultLoginEntry[]
          >();
          const keptAgain = relisted.find(
            (entry) => entry.label === 'Kept' && entry.origin === 'https://import.example.com',
          )!;
          assert.equal((await read(keptAgain.id, 'details')).json().hasAuthenticator, true);
          assert.equal(
            (await read(keptAgain.id, 'password')).json().password,
            'kept-original-secret',
          );
          assert.equal(
            relisted.some((entry) => entry.label === 'Bad key'),
            false,
          );
          const sealed = JSON.stringify((await pool.query('SELECT * FROM vault_entries')).rows);
          assert.doesNotMatch(sealed, /JBSWY3DP|otpauth/i);
          assert.doesNotMatch(JSON.stringify(relisted), /JBSWY3DP|otpauth|authenticator/i);
        },
      );

      await t.test(
        'an authenticator key is checked, kept, replaced and removed only on request',
        async () => {
          const entry = await save('Keyed');
          const details = async () => (await read(entry.id, 'details')).json();
          const change = (payload: Record<string, unknown>) =>
            patch(entry.id, { label: 'Keyed', username: 'Keyed@example.test', ...payload });
          assert.equal((await details()).hasAuthenticator, false);
          const refused = await change({
            authenticatorKey: 'otpauth://hotp/Keyed?secret=JBSWY3DPEHPK3PXP&counter=1',
          });
          assert.equal(refused.statusCode, 400);
          assert.match(refused.json().error, /authenticator key/);
          assert.equal((await details()).hasAuthenticator, false);
          assert.equal((await change({ authenticatorKey: 'JBSWY3DPEHPK3PXP' })).statusCode, 200);
          assert.equal((await details()).hasAuthenticator, true);
          assert.equal((await change({ label: 'Renamed' })).statusCode, 200);
          assert.equal((await details()).hasAuthenticator, true);
          assert.equal((await read(entry.id, 'password')).json().password, 'Keyed-secret');
          assert.equal((await change({ authenticatorKey: '' })).statusCode, 200);
          assert.equal((await details()).hasAuthenticator, false);
          assert.equal((await read(entry.id, 'password')).json().password, 'Keyed-secret');
          const created = await app.inject({
            method: 'POST',
            url: '/api/vault',
            headers,
            payload: {
              label: 'Unusable',
              origin: 'https://unusable.example.test',
              username: 'unusable@example.test',
              password: 'unusable-secret',
              authenticatorKey: 'steam://JBSWY3DPEHPK3PXP',
            },
          });
          assert.equal(created.statusCode, 400);
          assert.equal(
            (
              await pool.query('SELECT 1 FROM vault_entries WHERE origin=$1', [
                'https://unusable.example.test',
              ])
            ).rowCount,
            0,
          );
        },
      );
    } finally {
      await app.close();
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);

test(
  'a saved authenticator key enters one current code for the account this task signed in with',
  { skip: !process.env.TEST_DATABASE_URL, timeout: 30_000 },
  async (t) => {
    const schema = `test_vault_authenticator_${randomUUID().replaceAll('-', '')}`;
    const admin = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const pool = new pg.Pool({
      connectionString: process.env.TEST_DATABASE_URL,
      options: `-c search_path=${schema}`,
    });
    try {
      const { turn } = await seedTurns(pool);
      const owner = 'local-development';
      const origin = 'https://bank.example.test';
      let observedOrigin = origin;
      const injections: CredentialInput[] = [];
      const vault = await createVault(pool, {
        keyStore: { id: 'fixture', configured: true, getKey: async () => Buffer.alloc(32, 9) },
        page: async () => ({ origin: observedOrigin, url: `${observedOrigin}/verify` }),
        inject: async (input) => {
          injections.push(input);
          return { status: 'submitted' as const };
        },
      });
      const authenticator =
        'otpauth://totp/Bank:first?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Bank';
      const first = await vault.saveLogin({
        origin,
        label: 'First',
        username: 'first@bank.example.test',
        password: 'first-synthetic-password',
        authenticatorKey: authenticator,
      });
      const second = await vault.saveLogin({
        origin,
        label: 'Second',
        username: 'second@bank.example.test',
        password: 'second-synthetic-password',
      });
      const code = { origin, kind: 'otp' as const, passwordSelector: '#code' };
      const password = { origin, usernameSelector: '#user', passwordSelector: '#password' };

      await t.test('another account in the same task never receives the key', async () => {
        const task = await turn();
        assert.equal(await vault.fill(task, owner, second.id, password), true);
        assert.equal(await vault.authenticatorLogin(task, owner, origin), undefined);
        assert.equal(await vault.authenticatorLogin(task, owner, origin, first.id), undefined);
        const entered = injections.length;
        assert.notEqual(await vault.fill(task, owner, first.id, code).catch(() => false), true);
        assert.equal(injections.length, entered);
      });
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);

test('verification addresses reject missing or invalid values before normalization', () => {
  for (const value of [undefined, null, 42, {}, '', 'invalid'])
    assert.equal(normalizedEmail(value), undefined);
  assert.equal(normalizedEmail('  OWNER@EXAMPLE.COM  '), 'owner@example.com');
});

test(
  'a payment enters the card only into the approved merchant after the owner replies with the code',
  { skip: !process.env.TEST_DATABASE_URL, timeout: 30_000 },
  async () => {
    const schema = `test_vault_pay_${randomUUID().replaceAll('-', '')}`;
    const admin = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const pool = new pg.Pool({
      connectionString: process.env.TEST_DATABASE_URL,
      options: `-c search_path=${schema}`,
      max: 1,
      connectionTimeoutMillis: 1000,
    });
    const headers = {
      host: 'localhost:4310',
      origin: 'http://localhost:4310',
      cookie: 'nod-access-4310=synthetic-local-access',
    };
    const key = randomBytes(32);
    const app = Fastify({ logger: false });
    registerLocalAccess(app, 4310, { key: 'synthetic-local-access' });
    try {
      await pool.query(`
        CREATE TABLE threads(id uuid PRIMARY KEY,owner_id text NOT NULL,archived_at timestamptz);
        CREATE TABLE turns(id uuid PRIMARY KEY,parent_turn_id uuid,owner_id text NOT NULL,thread_id uuid NOT NULL REFERENCES threads(id),source text NOT NULL DEFAULT 'user',source_id text,status text NOT NULL DEFAULT 'running',background boolean NOT NULL DEFAULT false,created_at timestamptz NOT NULL DEFAULT now(),session_id uuid GENERATED ALWAYS AS (CASE WHEN background THEN id ELSE thread_id END) STORED);
      `);
      const vault = await createVault(pool, {
        keyStore: checkedKeyStore(pool, {
          id: 'synthetic',
          configured: true,
          getKey: async () => key,
        }),
        inject: async () => assert.fail('A payment never types a login.'),
      });
      vault.registerRoutes(app);
      const fills: CardEntry[] = [];
      const resumed: string[] = [];
      const url = 'https://shop.fixture.test/checkout';
      let elsewhere: string | undefined;
      let captureFails = false;
      let failFill = false;
      let presentationFailure = false;
      let presentedText = 'Synthetic private payment step.';
      let presentedAction = 'Approve payment';
      let duringPresentation = async () => {};
      const presentations: Array<{
        turn: { threadId: string; turnId: string };
        input: Record<string, unknown>;
      }> = [];

[Showing lines 1-1254 of 3385 (50.0KB limit). Use offset=1255 to continue.]