import { describe, it, expect, vi } from 'vitest';
import { createCimdResolver, CimdError } from '../../src/mcp/oauth/cimd.js';

const CLIENT_ID = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
const DOC = { client_id: CLIENT_ID, client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function resolverWith(answer: () => Response | Promise<Response>, extra: { now?: () => number; maxBytes?: number } = {}) {
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => answer());
  const resolver = createCimdResolver({
    allowedHosts: ['claude.ai'],
    fetch: fetch as unknown as typeof globalThis.fetch,
    now: extra.now ?? (() => 0),
    maxBytes: extra.maxBytes,
  });
  return { resolver, fetch };
}

describe('createCimdResolver', () => {
  it('resolves an allowlisted document, fetching with no redirects and a timeout', async () => {
    const { resolver, fetch } = resolverWith(() => json(DOC));
    await expect(resolver.resolve(CLIENT_ID)).resolves.toEqual({
      clientId: CLIENT_ID, clientName: 'Claude', redirectUris: DOC.redirect_uris,
    });
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe(CLIENT_ID);
    expect(init?.redirect).toBe('manual');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('an unlisted host is rejected before any fetch', async () => {
    const { resolver, fetch } = resolverWith(() => json(DOC));
    for (const id of [
      'https://evil.example/oauth/mcp-oauth-client-metadata',
      'https://claude.ai.evil.example/x',
      'https://claude.ai:8443/x',
      'https://user@claude.ai/x',
      'https://claude.ai/x#frag',
      'not a url',
      '',
    ]) {
      await expect(resolver.resolve(id), id).rejects.toBeInstanceOf(CimdError);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('http client ids are rejected', async () => {
    const { resolver, fetch } = resolverWith(() => json(DOC));
    await expect(resolver.resolve('http://claude.ai/oauth/mcp-oauth-client-metadata')).rejects.toBeInstanceOf(CimdError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('a 302 answer is rejected', async () => {
    const { resolver } = resolverWith(() => new Response(null, { status: 302, headers: { location: 'https://evil.example/doc' } }));
    await expect(resolver.resolve(CLIENT_ID)).rejects.toBeInstanceOf(CimdError);
  });

  it('any non-200 answer is rejected', async () => {
    const { resolver } = resolverWith(() => json(DOC, 404));
    await expect(resolver.resolve(CLIENT_ID)).rejects.toBeInstanceOf(CimdError);
  });

  it('a body over maxBytes is rejected', async () => {
    const big = { ...DOC, padding: 'x'.repeat(2_000) };
    const { resolver } = resolverWith(() => json(big), { maxBytes: 1_000 });
    await expect(resolver.resolve(CLIENT_ID)).rejects.toBeInstanceOf(CimdError);
  });

  it('a body over maxBytes is rejected even when Content-Length is absent or lies', async () => {
    const big = JSON.stringify({ ...DOC, padding: 'x'.repeat(2_000) });
    const stream = () => new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(big)); c.close(); } });
    const { resolver } = resolverWith(() => new Response(stream(), { status: 200, headers: { 'content-length': '10' } }), { maxBytes: 1_000 });
    await expect(resolver.resolve(CLIENT_ID)).rejects.toBeInstanceOf(CimdError);
  });

  it('client_id mismatch is rejected', async () => {
    const { resolver } = resolverWith(() => json({ ...DOC, client_id: 'https://claude.ai/other' }));
    await expect(resolver.resolve(CLIENT_ID)).rejects.toBeInstanceOf(CimdError);
  });

  it('non-JSON, a non-object, or redirect_uris that are not a string array are rejected', async () => {
    for (const answer of [
      () => new Response('<html>', { status: 200 }),
      () => json([DOC]),
      () => json({ ...DOC, redirect_uris: 'https://claude.ai/api/mcp/auth_callback' }),
      () => json({ ...DOC, redirect_uris: [1] }),
      () => json({ client_id: CLIENT_ID }),
    ]) {
      const { resolver } = resolverWith(answer);
      await expect(resolver.resolve(CLIENT_ID)).rejects.toBeInstanceOf(CimdError);
    }
  });

  it('a fetch failure (network error, timeout) becomes a CimdError', async () => {
    const { resolver } = resolverWith(() => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); });
    await expect(resolver.resolve(CLIENT_ID)).rejects.toBeInstanceOf(CimdError);
  });

  it('clientName falls back to the host, and a long name is truncated', async () => {
    const { resolver } = resolverWith(() => json({ client_id: CLIENT_ID, redirect_uris: DOC.redirect_uris }));
    expect((await resolver.resolve(CLIENT_ID)).clientName).toBe('claude.ai');
    const long = resolverWith(() => json({ ...DOC, client_name: 'n'.repeat(500) }));
    expect((await long.resolver.resolve(CLIENT_ID)).clientName.length).toBeLessThanOrEqual(100);
  });

  it('a second resolve within the TTL does not refetch', async () => {
    let t = 0;
    const { resolver, fetch } = resolverWith(() => json(DOC), { now: () => t });
    await resolver.resolve(CLIENT_ID);
    t += 3_599_999;
    await resolver.resolve(CLIENT_ID);
    expect(fetch).toHaveBeenCalledTimes(1);
    t += 1;
    await resolver.resolve(CLIENT_ID);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('a failure is not cached', async () => {
    let ok = false;
    const { resolver, fetch } = resolverWith(() => (ok ? json(DOC) : json(DOC, 500)));
    await expect(resolver.resolve(CLIENT_ID)).rejects.toBeInstanceOf(CimdError);
    ok = true;
    await expect(resolver.resolve(CLIENT_ID)).resolves.toMatchObject({ clientName: 'Claude' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
