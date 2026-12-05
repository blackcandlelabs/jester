import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import {
  canonicalIdentity,
  identitySeed,
  parseIdentity,
  renderIdentity,
  type IdentityDocument,
} from '../shared/identity.ts';

export type IdentityRead = {
  agentId: string;
  version: number;
  etag: string;
  document: IdentityDocument;
  updatedAt: Date;
};

const schema = `
  CREATE TABLE IF NOT EXISTS agent_identities (
    agent_id       text PRIMARY KEY,
    version        bigint NOT NULL DEFAULT 1 CHECK (version > 0),
    schema_version integer NOT NULL DEFAULT 1 CHECK (schema_version = 1),
    etag           text NOT NULL,
    document       jsonb NOT NULL CHECK (jsonb_typeof(document) = 'object'),
    source         text NOT NULL DEFAULT 'seed'
                   CHECK (source IN ('seed','owner','model','authority','rollback')),
    updated_at     timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS agent_identity_revisions (
    id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    agent_id   text NOT NULL REFERENCES agent_identities(agent_id) ON DELETE CASCADE,
    version    bigint NOT NULL,
    document   jsonb NOT NULL,
    etag       text NOT NULL,
    source     text NOT NULL,
    actor      text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (agent_id, version)
  );
  CREATE INDEX IF NOT EXISTS agent_identity_revisions_agent
    ON agent_identity_revisions(agent_id, version DESC);
`;

export function createIdentityService({ pool, agentId }: { pool: Pool; agentId: string }) {
  const etagOf = (document: IdentityDocument) =>
    `sha256:${createHash('sha256').update(canonicalIdentity(document)).digest('hex')}`;

  async function initialize() {
    await pool.query(schema);
  }

  async function seed() {
    const document = parseIdentity(identitySeed);
    const etag = etagOf(document);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO agent_identities (agent_id, etag, document, source)
         VALUES ($1, $2, $3, 'seed') ON CONFLICT (agent_id) DO NOTHING`,
        [agentId, etag, JSON.stringify(document)],
      );
      await client.query(
        `INSERT INTO agent_identity_revisions (agent_id, version, document, etag, source, actor)
         SELECT agent_id, 1, document, etag, 'seed', 'system' FROM agent_identities
         WHERE agent_id = $1 ON CONFLICT (agent_id, version) DO NOTHING`,
        [agentId],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async function read(): Promise<IdentityRead> {
    const load = () =>
      pool.query<{
        version: string;
        schema_version: number;
        etag: string;
        document: unknown;
        updated_at: Date;
      }>(
        'SELECT version, schema_version, etag, document, updated_at FROM agent_identities WHERE agent_id = $1',
        [agentId],
      );
    let result = await load();
    if (!result.rows[0]) {
      await seed();
      result = await load();
    }
    const row = result.rows[0];
    if (!row) throw new Error(`Identity for ${agentId} is missing after seeding.`);
    const document = parseIdentity(row.document);
    if (row.schema_version !== document.schema_version)
      throw new Error('Stored agent identity schema version does not match its document.');
    return {
      agentId,
      version: Number(row.version),
      etag: row.etag,
      document,
      updatedAt: row.updated_at,
    };
  }

  async function context() {
    const identity = await read();
    return {
      agentId: identity.agentId,
      version: identity.version,
      etag: identity.etag,
      text: renderIdentity(identity.document, identity),
    };
  }

  async function view() {
    const identity = await read();
    return {
      agentId: identity.agentId,
      version: identity.version,
      etag: identity.etag,
      document: identity.document,
      updatedAt: identity.updatedAt.toISOString(),
      readOnly: true as const,
    };
  }

  // A stale or replayed proposal cannot update the row or append a revision.
  async function applyApproved(input: unknown, expectedVersion: number, actor: string) {
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)
      throw new Error('Invalid expected identity version.');
    const document = parseIdentity(input);
    const etag = etagOf(document);
    const result = await pool.query<{ version: string; etag: string }>(
      `WITH updated AS (
         UPDATE agent_identities
         SET version = version + 1, etag = $3, document = $4, source = 'owner', updated_at = now()
         WHERE agent_id = $1 AND version = $2 AND schema_version = 1
         RETURNING agent_id, version, etag, document
       )
       INSERT INTO agent_identity_revisions (agent_id, version, etag, document, source, actor)
       SELECT agent_id, version, etag, document, 'owner', $5 FROM updated
       RETURNING version, etag`,
      [agentId, expectedVersion, etag, JSON.stringify(document), actor],
    );
    const row = result.rows[0];
    return row ? { version: Number(row.version), etag: row.etag } : null;
  }

  function registerRoutes(app: FastifyInstance) {
    app.get('/api/identity', view);
  }

  return { initialize, read, context, view, applyApproved, registerRoutes };
}

export type IdentityService = ReturnType<typeof createIdentityService>;
