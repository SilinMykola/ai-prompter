import { describe, expect, it } from 'vitest';
import { LlmError, isAbortError, toLlmError } from './errors';

// SDK errors differ in class, but both carry the HTTP status as `status`.
const http = (status: number) => Object.assign(new Error('boom'), { status });

describe('toLlmError', () => {
  it.each([
    [429, 'rate_limit'],
    [401, 'auth'],
    [403, 'auth'],
    [408, 'timeout'],
    [504, 'timeout'],
    [500, 'other'],
    [400, 'other'],
  ])('maps HTTP %i to %s', (status, kind) => {
    const error = toLlmError('gemini', http(status));

    expect(error).toBeInstanceOf(LlmError);
    expect(error.kind).toBe(kind);
    expect(error.status).toBe(status);
  });

  it('recognises timeout errors by name', () => {
    const timeout = Object.assign(new Error('x'), { name: 'APIConnectionTimeoutError' });

    expect(toLlmError('anthropic', timeout).kind).toBe('timeout');
  });

  it('recognises timeouts by class name when the SDK does not set `name` (as the Anthropic SDK does)', () => {
    class APIConnectionTimeoutError extends Error {}

    expect(toLlmError('anthropic', new APIConnectionTimeoutError('Request timed out.')).kind).toBe('timeout');
  });

  it('maps unknown values to "other"', () => {
    expect(toLlmError('gemini', 'just a string').kind).toBe('other');
    expect(toLlmError('gemini', undefined).kind).toBe('other');
  });

  it('returns an LlmError unchanged', () => {
    const original = new LlmError('rate_limit', 'already mapped');

    expect(toLlmError('gemini', original)).toBe(original);
  });

  it('keeps the provider and status in the message but not the SDK text', () => {
    const error = toLlmError('gemini', Object.assign(new Error('secret-key-abc in url'), { status: 500 }));

    expect(error.message).toContain('gemini');
    expect(error.message).toContain('500');
    expect(error.message).not.toContain('secret-key-abc');
  });
});

describe('the quota a 429 names', () => {
  // The body Gemini sends with a 429, as the SDK puts it into the error message.
  const body = JSON.stringify({
    error: {
      code: 429,
      status: 'RESOURCE_EXHAUSTED',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
          violations: [
            {
              quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests',
              quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier',
              quotaValue: '1000',
            },
          ],
        },
      ],
    },
  });
  const http429 = (message: string) => Object.assign(new Error(message), { status: 429 });

  it('reads the quota id and its limit from an error answer', () => {
    expect(toLlmError('gemini', http429(body)).quota).toBe('GenerateRequestsPerDayPerProjectPerModel-FreeTier:1000');
  });

  it('reads them from an error that arrived inside the stream', () => {
    expect(toLlmError('gemini', http429(`got status: RESOURCE_EXHAUSTED. ${body}`)).quota).toBe(
      'GenerateRequestsPerDayPerProjectPerModel-FreeTier:1000',
    );
  });

  it('names every quota the answer lists', () => {
    const both = body.replace(
      '"violations":[',
      '"violations":[{"quotaId":"GenerateRequestsPerMinutePerProjectPerModel-FreeTier","quotaValue":"15"},',
    );
    expect(toLlmError('gemini', http429(both)).quota).toBe(
      'GenerateRequestsPerMinutePerProjectPerModel-FreeTier:15,GenerateRequestsPerDayPerProjectPerModel-FreeTier:1000',
    );
  });

  it('has none for another status, even with a quota in the body', () => {
    expect(toLlmError('gemini', Object.assign(new Error(body), { status: 503 })).quota).toBeUndefined();
  });

  it('drops a quota id that would break the log line', () => {
    const forged = body.replace('GenerateRequestsPerDayPerProjectPerModel-FreeTier', 'x model=forged');
    expect(toLlmError('gemini', http429(forged)).quota).toBeUndefined();
  });

  it('has none when the body names no quota', () => {
    expect(toLlmError('anthropic', http429('{"type":"error","error":{"type":"rate_limit_error"}}')).quota).toBeUndefined();
  });
});

describe('isAbortError', () => {
  it('recognises the usual abort errors', () => {
    expect(isAbortError(Object.assign(new Error('x'), { name: 'AbortError' }))).toBe(true);
    expect(isAbortError(Object.assign(new Error('x'), { name: 'APIUserAbortError' }))).toBe(true);
  });

  it('recognises aborts by class name too', () => {
    class APIUserAbortError extends Error {}

    expect(isAbortError(new APIUserAbortError('Request was aborted.'))).toBe(true);
  });

  it('does not treat other errors as aborts', () => {
    expect(isAbortError(http(500))).toBe(false);
    expect(isAbortError(null)).toBe(false);
  });
});
