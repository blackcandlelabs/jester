import { createHash } from 'node:crypto';

export type ConnectorPrincipal = Readonly<{
  ownerId: string;
  agentId: string | null;
}>;

type ConnectorTool =
  | { kind: 'direct'; catalogId: string; action: string }
  | { kind: 'mcp'; pathId: string; endpoint: string; tool: string }
  | { kind: 'http'; pathId: string; method: string; url: string }
  | { kind: 'cli'; pathId: string; command: string; argv: readonly string[] };

export function connectorIdentity(
  principal: ConnectorPrincipal,
  account: { connectionId: string; providerId: string; service: string },
  tool: ConnectorTool,
) {
  const target = (() => {
    switch (tool.kind) {
      case 'direct':
        return [tool.catalogId, tool.action];
      case 'mcp':
        return [tool.pathId, tool.endpoint, tool.tool];
      case 'http': {
        const url = new URL(tool.url);
        return [tool.pathId, tool.method, url.origin, url.pathname, url.search];
      }
      case 'cli':
        return [tool.pathId, tool.command, tool.argv];
    }
  })();
  return createHash('sha256')
    .update(
      JSON.stringify([
        1,
        principal.ownerId,
        principal.agentId,
        account.connectionId,
        account.providerId,
        account.service,
        tool.kind,
        target,
      ]),
    )
    .digest('hex');
}
