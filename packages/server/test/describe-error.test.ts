import { describe, it, expect } from 'vitest';
import { GoogleNetworkError } from '@notreclaim/google';
import { describeError } from '../src/replan-router.js';

/** What fetch rejects with when the connection fails: the network error is its cause. */
const fetchFailed = (code: unknown, text = 'connect failed at host.example:443') =>
  new GoogleNetworkError(new TypeError('fetch failed', { cause: Object.assign(new Error(text), { code, hostname: 'host.example' }) }));

describe('describeError on a request that got no answer', () => {
  it.each([
    'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT',
    'HPE_INVALID_CONSTANT', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN',
  ])('says which network failure it was (%s), and nothing else of the cause', (code) => {
    expect(describeError(fetchFailed(code))).toEqual({
      name: 'GoogleNetworkError', message: 'Google API error 503: no answer: fetch failed', status: 503, code,
    });
  });

  it.each([
    ['a word that is no known code', 'PLANTED_SECRET'],
    ['text around a known code', 'ECONNREFUSED host.example'],
    ['an overlong one', `UND_ERR_${'A'.repeat(100)}`],
    ['a number', 42],
    ['none', undefined],
  ])('leaves out %s', (_label, code) => {
    expect(describeError(fetchFailed(code))).toEqual({ name: 'GoogleNetworkError', message: 'Google API error 503: no answer: fetch failed', status: 503 });
  });

  it("an error's own code comes first, and a cause that points back at the error does no harm", () => {
    const own = Object.assign(new Error('taken'), { code: 'P2002', cause: Object.assign(new Error('x'), { code: 'ECONNRESET' }) });
    expect(describeError(own)).toEqual({ name: 'Error', message: 'taken', code: 'P2002' });
    const loop = new Error('loop');
    loop.cause = loop;
    expect(describeError(loop)).toEqual({ name: 'Error', message: 'loop' });
  });
});
