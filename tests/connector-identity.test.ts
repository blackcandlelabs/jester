import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectorIdentity } from '../src/server/connector-identity.ts';

const principal = { ownerId: 'owner-a', agentId: 'agent-a' };
const account = { connectionId: 'connection-a', providerId: 'provider-a', service: 'example' };
const direct = { kind: 'direct', catalogId: 'catalog-a', action: 'READ' } as const;

test('connector identity isolates owners, agents, the legacy principal and accounts', () => {
  const baseline = connectorIdentity(principal, account, direct);
  assert.equal(baseline, connectorIdentity({ ...principal }, { ...account }, { ...direct }));
  for (const other of [
    { ...principal, ownerId: 'owner-b' },
    { ...principal, agentId: 'agent-b' },
    { ...principal, agentId: null },
  ]) {
    assert.notEqual(baseline, connectorIdentity(other, account, direct));
  }
  for (const other of [
    { ...account, connectionId: 'connection-b' },
    { ...account, providerId: 'provider-b' },
    { ...account, service: 'another-service' },
  ]) {
    assert.notEqual(baseline, connectorIdentity(principal, other, direct));
  }
  assert.notEqual(
    baseline,
    connectorIdentity(principal, account, { ...direct, catalogId: 'catalog-b' }),
  );
});

test('saved paths do not alias different MCP tools, HTTP targets or CLI commands', () => {
  const key = (tool: Parameters<typeof connectorIdentity>[2]) =>
    connectorIdentity(principal, account, tool);
  const mcp = {
    kind: 'mcp',
    pathId: 'path-a',
    endpoint: 'https://example.test/mcp',
    tool: 'read',
  } as const;
  const http = {
    kind: 'http',
    pathId: 'path-a',
    method: 'GET',
    url: 'https://example.test/one',
  } as const;
  const cli = { kind: 'cli', pathId: 'path-a', command: 'example', argv: ['read', 'one'] } as const;
  assert.notEqual(key(mcp), key({ ...mcp, tool: 'write' }));
  assert.notEqual(key(mcp), key({ ...mcp, pathId: 'path-b' }));
  assert.notEqual(key(mcp), key({ ...mcp, endpoint: 'https://other.example.test/mcp' }));
  assert.notEqual(key(http), key({ ...http, method: 'POST' }));
  assert.notEqual(key(http), key({ ...http, url: 'https://example.test/two' }));
  assert.notEqual(key(http), key({ ...http, url: 'https://example.test/one?operation=write' }));
  assert.notEqual(key(cli), key({ ...cli, argv: ['read one'] }));
  assert.notEqual(key(cli), key({ ...cli, argv: ['write', 'one'] }));
  assert.notEqual(key(cli), key({ ...cli, command: 'another-command' }));
});
