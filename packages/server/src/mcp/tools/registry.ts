import type { McpServer, ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import type { z } from 'zod';
import { mapDomainError } from '../../errors.js';
import type { ServiceContext } from '../../services/context.js';
import type { ToolContext } from '../context.js';
import { registerReadTools } from './read.js';

/** Every NotReclaim tool, registered on a fresh per-request server. Tasks 12–15 add theirs here. */
export function registerTools(server: McpServer, ctx: ToolContext): void {
  registerReadTools(server, ctx);
}

/**
 * Register one tool. `fn` gets the validated input; its result is returned to the client as JSON
 * text (`null` for a void result, never an undefined `text`). A thrown error never reaches the
 * transport: it becomes an `isError` result reading `<code>: <message>` (the same mapping as the
 * HTTP API), and one that maps to 500 is logged, like the app's error handler does.
 */
export function defineTool<S extends z.ZodRawShape>(
  server: McpServer,
  ctx: Pick<ServiceContext, 'app'>,
  name: string,
  config: { title: string; description: string; inputSchema: S; annotations: ToolAnnotations },
  fn: (input: z.infer<z.ZodObject<S>>) => Promise<unknown>,
): void {
  const run = async (input: z.infer<z.ZodObject<S>>): Promise<CallToolResult> => {
    try {
      const result = await fn(input);
      return { content: [{ type: 'text', text: JSON.stringify(result ?? null) }] };
    } catch (err) {
      const mapped = mapDomainError(err);
      if (mapped.status === 500) ctx.app.log.error(err);
      return { isError: true, content: [{ type: 'text', text: `${mapped.code}: ${mapped.message}` }] };
    }
  };
  // The SDK types the callback's input through its own zod-compat shape inference, which TS
  // cannot match to `z.infer` for a generic `S`; at runtime it passes the parsed input.
  server.registerTool(name, config, run as unknown as ToolCallback<S>);
}
