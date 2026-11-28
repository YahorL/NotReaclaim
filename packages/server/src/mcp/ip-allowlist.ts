import { BlockList, isIP } from 'node:net';
import type { FastifyRequest } from 'fastify';
import type { McpConfig } from '../config.js';
import { firstHeaderValue } from './host-gate.js';

/**
 * The `MCP_IP_ALLOWLIST` check for `/mcp` and `/oauth/token` (the legs Claude calls from
 * Anthropic's servers; never the browser legs). Null — not applied — unless `MCP_CLIENT_IP_HEADER`
 * names a verified client-IP header. The client IP is that header's first value (the ingress
 * stamps a single value). Fails closed: a missing or unparseable value is outside the list.
 */
export function makeIpAllowlist(config: Pick<McpConfig, 'clientIpHeader' | 'ipAllowlist'>): ((req: FastifyRequest) => boolean) | null {
  const header = config.clientIpHeader;
  if (!header) return null;
  const list = new BlockList();
  for (const cidr of config.ipAllowlist) {
    const [address = '', prefix = ''] = cidr.split('/');
    list.addSubnet(address, Number(prefix), isIP(address) === 6 ? 'ipv6' : 'ipv4');
  }
  return (req) => {
    const ip = firstHeaderValue(req.headers[header]);
    const family = ip === undefined ? 0 : isIP(ip);
    // `check` defaults to ipv4 and answers false for an address of the other family.
    return family !== 0 && list.check(ip!, family === 6 ? 'ipv6' : 'ipv4');
  };
}
