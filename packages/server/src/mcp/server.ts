import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolContext } from './context.js';
import { registerTools } from './tools/registry.js';

const SERVER_VERSION = '0.1.0';

/** What every client is told on `initialize`, before it reads any tool description. */
export const MCP_INSTRUCTIONS = [
  "NotReclaim is the user's task planner, and it auto-schedules: you add or change tasks, and NotReclaim decides when they run, placing them into free time around calendar events and working hours.",
  'After every write the schedule replans within seconds; call get_calendar to see where tasks were placed.',
  "Every time is in the user's timezone (settings.timezone). A time you send without a UTC offset is read as wall-clock time in that timezone.",
  'Durations are in minutes.',
  'Priorities are critical, high, medium or low.',
].join('\n');

/** A fresh server for one request (stateless transport), with every tool bound to `ctx`. */
export function createMcpServer(ctx: ToolContext): McpServer {
  const server = new McpServer({ name: 'notreclaim', version: SERVER_VERSION }, { instructions: MCP_INSTRUCTIONS });
  registerTools(server, ctx);
  return server;
}
