/**
 * Speaks MCP JSON-RPC to `POST /mcp` through `app.inject`, as Claude does over Streamable HTTP
 * (stateless, JSON responses). The endpoint hijacks the reply and the SDK writes the raw
 * response; `app.inject` captures that fine, so no listening socket is needed.
 */
import { buildTestApp } from '../fakes.js';
import { PUBLIC } from './oauth-flow.js';

type Built = ReturnType<typeof buildTestApp>;

export const MCP_PROTOCOL_VERSION = '2025-06-18';

let nextId = 1;

/** One JSON-RPC request to `/mcp` with `token` as the bearer (none when undefined). */
export async function callMcp(
  built: Built,
  token: string | undefined,
  method: string,
  params?: object,
): Promise<{ status: number; body: any; headers: Record<string, unknown> }> {
  const res = await built.app.inject({
    method: 'POST',
    url: '/mcp',
    headers: {
      ...PUBLIC,
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': MCP_PROTOCOL_VERSION,
    },
    payload: { jsonrpc: '2.0', id: nextId++, method, ...(params === undefined ? {} : { params }) },
  });
  return { status: res.statusCode, body: res.body === '' ? undefined : res.json(), headers: res.headers };
}

/** `tools/call` for `name` with `args`; the body is the JSON-RPC response. */
export function callTool(built: Built, token: string, name: string, args: object = {}) {
  return callMcp(built, token, 'tools/call', { name, arguments: args });
}

/** The `initialize` request a client sends first. */
export function initialize(built: Built, token: string | undefined) {
  return callMcp(built, token, 'initialize', {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'test-client', version: '0.0.0' },
  });
}
