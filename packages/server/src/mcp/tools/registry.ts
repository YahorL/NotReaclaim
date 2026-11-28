import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolContext } from '../context.js';
import { registerBlockTools } from './blocks.js';
import { registerBoardTools } from './board.js';
import { registerReadTools } from './read.js';
import { registerTaskTools } from './tasks.js';

/**
 * Every NotReclaim tool, registered on a fresh per-request server. Tasks 12–15 add theirs here.
 * Tool modules define their tools with `defineTool` (define.ts) and never import this file.
 */
export function registerTools(server: McpServer, ctx: ToolContext): void {
  registerReadTools(server, ctx);
  registerTaskTools(server, ctx);
  registerBoardTools(server, ctx);
  registerBlockTools(server, ctx);
}
