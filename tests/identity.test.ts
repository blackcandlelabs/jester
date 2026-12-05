import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { describe } from 'node:test';
import {
  canonicalIdentity,
  identitySeed,
  identityLimits,
  diffIdentity,
  parseIdentity,
  renderIdentity,
  type IdentityDocument,
} from '../src/shared/identity.ts';
import { systemPrompt } from '../src/runtime/prompt.ts';
import type { Pool } from 'pg';
import { createIdentityService } from '../src/server/identity.ts';

const clone = (value: IdentityDocument) => structuredClone(value);

describe('identity document', () => {
  test('the shipped seed parses', () => {
    assert.deepEqual(parseIdentity(identitySeed), identitySeed);
  });

  test('unknown keys and multi-line strings are rejected with a path', () => {
    assert.throws(
      () => parseIdentity({ ...identitySeed, extra: true }),
      /Identity document: Unrecognized key/,
    );
    assert.throws(
      () => parseIdentity({ ...identitySeed, summary: 'two\nlines' }),
      /Identity summary/,
    );
    assert.throws(() => parseIdentity({ ...identitySeed, name: '' }), /Identity name/);
  });

  test('accepts joined emoji while rejecting bidi overrides', () => {
    const name = '👨‍👩‍👧';
    assert.equal(parseIdentity({ ...identitySeed, name }).name, name);
    assert.throws(() => parseIdentity({ ...identitySeed, name: 'a\u202eb' }), /Identity name/);
  });

  test('canonical bytes and etag are stable across key order', () => {
    const document = clone(identitySeed);
    const reordered = {
      notes: document.notes,
      working_style: document.working_style,
      background: document.background,
      boundaries: document.boundaries,
      values: document.values,
      voice: {
        avoid: document.voice.avoid,
        verbosity: document.voice.verbosity,
        humor: document.voice.humor,
        formality: document.voice.formality,
        tone: document.voice.tone,
      },
      summary: document.summary,
      role: document.role,
      name: document.name,
      schema_version: 1 as const,
    };
    const etag = (value: unknown) =>
      `sha256:${createHash('sha256')
        .update(canonicalIdentity(parseIdentity(value)))
        .digest('hex')}`;
    assert.equal(etag(document), etag(reordered));
  });
});

describe('identity renderer', () => {
  const meta = { version: 3, etag: 'sha256:abc' };

  test('renders the fixed section order and omits empty sections', () => {
    const text = renderIdentity(parseIdentity(identitySeed), meta);
    assert.match(text, /^Agent identity \(owner-approved\)\./);
    assert.match(text, /Version 3 · etag sha256:abc\./);
    assert.ok(text.indexOf('You are Nod') < text.indexOf('Voice:'));
    assert.ok(text.indexOf('Voice:') < text.indexOf('Values:'));
    assert.ok(text.indexOf('Values:') < text.indexOf('Boundaries:'));
    assert.ok(text.indexOf('Boundaries:') < text.indexOf('Background:'));
    assert.ok(text.indexOf('Background:') < text.indexOf('Working style:'));
    assert.ok(!text.includes('Notes:'));
    assert.ok(text.endsWith('\n'));
  });

  test('truncates within the limit without leaving a lone surrogate', () => {
    for (const pad of ['', 'x']) {
      const document = parseIdentity({
        ...identitySeed,
        summary: pad + '😀'.repeat(130),
        boundaries: Array(8).fill('😀'.repeat(80)),
        working_style: Array(8).fill('😀'.repeat(80)),
        background: '😀'.repeat(300),
      });
      const text = renderIdentity(document, meta);
      assert.ok(text.length <= identityLimits.rendered);
      assert.equal(text, Buffer.from(text).toString());
      assert.ok(text.endsWith('[identity truncated]\n'));
    }
  });

  test('same input renders byte-identical output', () => {
    assert.equal(
      renderIdentity(parseIdentity(identitySeed), meta),
      renderIdentity(parseIdentity(identitySeed), meta),
    );
  });
});

describe('identity in the system prompt', () => {
  test('sits after request data and before the mode paragraph, in full and compact prompts', () => {
    const text = renderIdentity(parseIdentity(identitySeed), { version: 1, etag: 'sha256:x' });
    const workspace = { instructions: '' } as never;
    for (const compact of [false, true]) {
      const prompt = systemPrompt(workspace, undefined, undefined, false, compact, text);
      const identityAt = prompt.indexOf('Agent identity (owner-approved)');
      const dataAt = prompt.indexOf('Requests carry JSON data');
      const modeAt = prompt.indexOf('Act like a fast, reliable personal assistant');
      assert.ok(identityAt > dataAt && identityAt < modeAt);
    }
  });

  test('an absent identity adds no empty block', () => {
    const workspace = { instructions: '' } as never;
    const prompt = systemPrompt(workspace, undefined, undefined, false);
    assert.ok(!prompt.includes('Agent identity'));
  });
});

describe('identity proposals', () => {
  test('the diff reports only changed fields, with before and after values', () => {
    const before = parseIdentity(identitySeed);
    const after = parseIdentity({
      ...clone(before),
      name: 'Jester',
      voice: { ...before.voice, humor: 'none' },
    });
    assert.deepEqual(diffIdentity(before, after), [
      { field: 'name', before: 'Nod', after: 'Jester' },
      { field: 'voice.humor', before: 'light', after: 'none' },
    ]);
    assert.deepEqual(diffIdentity(before, before), []);
  });

  test('list changes stay visible through reordering and splitting', () => {
    const before = parseIdentity({ ...clone(identitySeed), values: ['dry; warm'] });
    const split = parseIdentity({ ...clone(identitySeed), values: ['dry', 'warm'] });
    const reordered = parseIdentity({ ...clone(identitySeed), values: ['warm', 'dry'] });
    assert.deepEqual(diffIdentity(before, split), [
      { field: 'values', before: '["dry; warm"]', after: '["dry","warm"]' },
    ]);
    assert.deepEqual(diffIdentity(split, reordered), [
      { field: 'values', before: '["dry","warm"]', after: '["warm","dry"]' },
    ]);
  });

  test('an approved write pins the agent and version, and a stale write changes nothing', async () => {
    const calls: unknown[][] = [];
    const statements: string[] = [];
    let result: { rows: Array<{ version: string; etag: string }> } = { rows: [] };
    const pool = {
      query: async (sql: string, args: unknown[]) => {
        statements.push(sql);
        calls.push(args);
        return result;
      },
    } as unknown as Pool;
    const identity = createIdentityService({ pool, agentId: 'test-agent' });
    await assert.rejects(
      identity.applyApproved(identitySeed, 0, 'test-owner'),
      /expected identity version/,
    );
    await assert.rejects(
      identity.applyApproved({ ...identitySeed, extra: true }, 1, 'test-owner'),
      /Identity document/,
    );
    assert.equal(calls.length, 0);
    assert.equal(await identity.applyApproved(identitySeed, 4, 'test-owner'), null);
    assert.deepEqual(calls[0]?.slice(0, 2), ['test-agent', 4]);
    assert.equal(calls[0]?.[4], 'test-owner');
    assert.match(statements[0] ?? '', /WHERE agent_id = \$1 AND version = \$2/);
    assert.match(statements[0] ?? '', /version = version \+ 1/);
    result = { rows: [{ version: '5', etag: 'sha256:abc' }] };
    assert.deepEqual(await identity.applyApproved(identitySeed, 4, 'test-owner'), {
      version: 5,
      etag: 'sha256:abc',
    });
  });
});
