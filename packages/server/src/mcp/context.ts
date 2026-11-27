import type { ServiceContext } from '../services/context.js';

/**
 * What an MCP tool runs with: the shared service context, the authenticated user (from the
 * bearer token, held per request) and how long a write waits for its replan before answering.
 */
export interface ToolContext extends ServiceContext {
  userId: string;
  replanWaitMs: number;
}

/** How long a write tool waits for its replan in production (`AppDeps.mcp.replanWaitMs` overrides). */
export const DEFAULT_REPLAN_WAIT_MS = 8_000;
