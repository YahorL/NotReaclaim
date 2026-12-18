import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import * as z from 'zod';
import { mapDomainError } from '../../errors.js';
import type { ServiceContext } from '../../services/context.js';

/**
 * Register one tool. `fn` gets the validated input; its result is returned to the client as JSON
 * text (`null` for a void result, never an undefined `text`). A thrown error never reaches the
 * transport: it becomes an `isError` result reading `<code>: <message>` (the same mapping as the
 * HTTP API), and one that maps to 500 is logged, like the app's error handler does; a failed
 * Google call (502) is logged at warn, since its reply carries only a generic line.
 * Tool modules import this; only registry.ts imports the tool modules (no import cycle).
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
      if (mapped.status === 502) ctx.app.log.warn({ err }, 'Google Calendar request failed');
      return { isError: true, content: [{ type: 'text', text: `${mapped.code}: ${mapped.message}` }] };
    }
  };
  // An object schema rather than the raw shape: the SDK would wrap a shape in zod 4's object, whose
  // input JSON schema leaves out the `additionalProperties: false` that tools/list has always
  // carried. Parsing is unchanged: an unknown key is still dropped, not refused.
  const inputSchema = z.object(config.inputSchema).meta({ additionalProperties: false });
  // The SDK's generics are given explicitly: inferred from the arguments, its input type would be
  // the raw shape rather than this object schema. With them, `run` type-checks as the callback.
  const { title, description, annotations } = config;
  server.registerTool<z.ZodRawShape, typeof inputSchema>(name, { title, description, inputSchema, annotations }, run);
}
