import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerMessage } from '@ai-prompter/shared/protocol';
import { LlmError } from './llm/errors';
import type { LlmRequest } from './llm/types';
import { buildTranslationPrompt } from './prompts';
import { translateSentence, type TranslateOptions } from './translate';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

// One planned answer of the fake model: pieces to stream, an error to throw (after the pieces), or "hang".
type Plan = { pieces?: string[]; error?: Error; hang?: boolean };

function fakeProvider(plans: Plan[]) {
  const requests: LlmRequest[] = [];
  const provider = {
    stream(request: LlmRequest): AsyncIterable<string> {
      requests.push(request);
      const plan = plans[requests.length - 1] ?? { pieces: [] };
      return (async function* () {
        for (const piece of plan.pieces ?? []) yield piece;
        if (plan.error) throw plan.error;
        if (plan.hang) {
          // Wait until the request is cancelled; a cancelled stream just ends (the provider contract).
          await new Promise<void>((resolve) => request.signal?.addEventListener('abort', () => resolve()));
        }
      })();
    },
  };
  return { provider, requests };
}

const context = { callContext: 'Arzttermin', previous: ['Guten Tag.'], sentence: 'Wie ist Ihr Geburtsdatum?' };

function run(plans: Plan[], extra: Partial<TranslateOptions> = {}) {
  const { provider, requests } = fakeProvider(plans);
  const messages: ServerMessage[] = [];
  const sleeps: number[] = [];
  const options: TranslateOptions = {
    provider,
    model: 'fast-model',
    id: 7,
    context,
    emit: (message) => void messages.push(message),
    sleep: async (ms) => void sleeps.push(ms),
    onAuthError: vi.fn(),
    ...extra,
  };
  const done = translateSentence(options);
  return { done, messages, requests, sleeps, options };
}

const types = (messages: ServerMessage[]) => messages.map((m) => m.type);
const llmError = (kind: LlmError['kind']) => new LlmError(kind, `gemini request failed: ${kind}`);

describe('a successful translation', () => {
  it('streams the pieces and then says it is done, with the sentence id', async () => {
    const { done, messages } = run([{ pieces: ['Добрый ', 'день.'] }]);
    await done;

    expect(messages).toEqual([
      { type: 'translation_delta', id: 7, delta: 'Добрый ' },
      { type: 'translation_delta', id: 7, delta: 'день.' },
      { type: 'translation_done', id: 7 },
    ]);
  });

  it('asks the chosen model with the prompt, 300 tokens, temperature 0 and low latency', async () => {
    const { done, requests } = run([{ pieces: ['Да.'] }]);
    await done;

    const prompt = buildTranslationPrompt(context);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      model: 'fast-model',
      system: prompt.system,
      user: prompt.user,
      maxTokens: 300,
      temperature: 0,
      lowLatency: true,
    });
  });

  it('leaves no timer behind', async () => {
    const { done } = run([{ pieces: ['Да.'] }]);
    await done;

    expect(vi.getTimerCount()).toBe(0);
  });

  it('announces a restart first when a re-translation was requested', async () => {
    const { done, messages } = run([{ pieces: ['Да.'] }], { restart: true });
    await done;

    expect(types(messages)).toEqual(['translation_start', 'translation_delta', 'translation_done']);
  });
});

describe('failures and the retry', () => {
  it('starts over once after an error, announcing it, and then succeeds', async () => {
    const { done, messages, requests } = run([{ pieces: ['Добр'], error: llmError('other') }, { pieces: ['Добрый день.'] }]);
    await done;

    expect(types(messages)).toEqual(['translation_delta', 'translation_start', 'translation_delta', 'translation_done']);
    expect(requests).toHaveLength(2);
  });

  it('reports an error when the second attempt fails too', async () => {
    const { done, messages, requests } = run([{ error: llmError('other') }, { error: llmError('other') }]);
    await done;

    expect(types(messages)).toEqual(['translation_start', 'translation_error']);
    expect(messages.at(-1)).toEqual({ type: 'translation_error', id: 7 });
    expect(requests).toHaveLength(2);
  });

  it('treats an answer without any text as a failure', async () => {
    const { done, messages } = run([{ pieces: [] }, { pieces: ['Да.'] }]);
    await done;

    expect(types(messages)).toEqual(['translation_start', 'translation_delta', 'translation_done']);
  });

  it('stops an attempt after 10 seconds and tries again', async () => {
    const { done, messages, requests } = run([{ hang: true }, { pieces: ['Да.'] }]);

    await vi.advanceTimersByTimeAsync(9999);
    expect(requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await done;

    expect(requests).toHaveLength(2);
    expect(types(messages)).toEqual(['translation_start', 'translation_delta', 'translation_done']);
  });

  it('gives up after two timeouts', async () => {
    const { done, messages } = run([{ hang: true }, { hang: true }]);

    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await done;

    expect(messages.at(-1)).toEqual({ type: 'translation_error', id: 7 });
  });
});

describe('rate limits', () => {
  it('tells the user, waits 2 seconds, and retries', async () => {
    const { done, messages, sleeps } = run([{ error: llmError('rate_limit') }, { pieces: ['Да.'] }]);
    await done;

    expect(sleeps).toEqual([2000]);
    expect(types(messages)).toEqual(['notice', 'translation_start', 'translation_delta', 'translation_done']);
    expect(messages[0]).toMatchObject({ type: 'notice', message: expect.stringMatching(/лимит/i) });
  });

  it('does not wait before the retry for other errors', async () => {
    const { done, sleeps } = run([{ error: llmError('other') }, { pieces: ['Да.'] }]);
    await done;

    expect(sleeps).toEqual([]);
  });

  it('gives up when the retry is rate limited too', async () => {
    const { done, messages } = run([{ error: llmError('rate_limit') }, { error: llmError('rate_limit') }]);
    await done;

    expect(messages.at(-1)).toEqual({ type: 'translation_error', id: 7 });
  });

  it('retries at once with the fallback model and names both models', async () => {
    const { done, messages, sleeps, requests } = run([{ error: llmError('rate_limit') }, { pieces: ['Да.'] }], {
      model: 'gemini-flash-lite-latest',
      fallbackModel: 'gemini-3.1-flash-lite',
    });
    await done;

    expect(sleeps).toEqual([]);
    expect(requests.map((r) => r.model)).toEqual(['gemini-flash-lite-latest', 'gemini-3.1-flash-lite']);
    expect(types(messages)).toEqual(['notice', 'translation_start', 'translation_delta', 'translation_done']);
    expect(messages[0]).toMatchObject({
      type: 'notice',
      message: expect.stringMatching(/лимит.*gemini-flash-lite-latest.*gemini-3\.1-flash-lite/i),
    });
  });

  it('keeps the chosen model for a retry after other errors', async () => {
    const { done, requests } = run([{ error: llmError('other') }, { pieces: ['Да.'] }], { fallbackModel: 'other-model' });
    await done;

    expect(requests.map((r) => r.model)).toEqual(['fast-model', 'fast-model']);
  });
});

describe('a rejected key', () => {
  it('is reported through the callback, without a retry', async () => {
    const { done, messages, requests, options } = run([{ error: llmError('auth') }, { pieces: ['Да.'] }]);
    await done;

    expect(options.onAuthError).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(1);
    expect(messages).toEqual([{ type: 'translation_error', id: 7 }]);
  });
});

describe('cancelling', () => {
  it('stays silent when the session aborts in the middle of a stream', async () => {
    const controller = new AbortController();
    const { done, messages, requests } = run([{ pieces: ['Добр'], hang: true }, { pieces: ['x'] }], { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);

    controller.abort();
    await done;

    expect(types(messages)).toEqual(['translation_delta']);
    expect(requests).toHaveLength(1);
  });

  it('does not start at all when already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const { done, messages, requests } = run([{ pieces: ['x'] }], { signal: controller.signal });
    await done;

    expect(messages).toEqual([]);
    expect(requests).toHaveLength(0);
  });

  it('stays silent when the session aborts during the rate-limit wait', async () => {
    const controller = new AbortController();
    let wake!: () => void;
    const { done, messages, requests } = run([{ error: llmError('rate_limit') }, { pieces: ['x'] }], {
      signal: controller.signal,
      sleep: () => new Promise<void>((resolve) => (wake = resolve)),
    });
    await vi.advanceTimersByTimeAsync(0);

    controller.abort();
    wake();
    await done;

    expect(types(messages)).toEqual(['notice']);
    expect(requests).toHaveLength(1);
  });
});

describe('review fixes', () => {
  it('counts an answer of only empty pieces as a failure', async () => {
    const { done, messages } = run([{ pieces: ['', '  '] }, { pieces: ['Да.'] }]);
    await done;

    expect(types(messages)).toContain('translation_start');
    expect(messages.at(-1)).toEqual({ type: 'translation_done', id: 7 });
  });

  it('recognises a timeout even when the provider throws an abort error instead of ending quietly', async () => {
    const requests: LlmRequest[] = [];
    const provider = {
      stream(request: LlmRequest): AsyncIterable<string> {
        requests.push(request);
        return (async function* () {
          if (requests.length === 1) {
            await new Promise<void>((resolve) => request.signal?.addEventListener('abort', () => resolve()));
            throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
          }
          yield 'Да.';
        })();
      },
    };
    const messages: ServerMessage[] = [];
    const done = translateSentence({ provider, model: 'm', id: 7, context, emit: (m) => void messages.push(m), sleep: async () => {} });

    await vi.advanceTimersByTimeAsync(10_000);
    await done;

    expect(requests).toHaveLength(2);
    expect(types(messages)).toEqual(['translation_start', 'translation_delta', 'translation_done']);
  });
});

describe('the failure log line', () => {
  async function loggedFailures(plans: Plan[]) {
    const log = vi.fn();
    const { done } = run(plans, { log });
    await vi.advanceTimersByTimeAsync(10_000); // lets a hanging attempt time out
    await done;
    return log.mock.calls.map(([line]) => line as string).filter((line) => line.startsWith('translation_failed'));
  }

  it('names the HTTP status of a failed request', async () => {
    const http503 = new LlmError('other', 'gemini request failed: HTTP 503', 503);
    expect(await loggedFailures([{ error: http503 }, { pieces: ['Да.'] }])).toEqual(['translation_failed kind=other status=503 model=fast-model try=1']);
  });

  it('names the quota a rate limit hit, read from the SDK error', async () => {
    const body = '{"error":{"code":429,"details":[{"violations":[{"quotaId":"GenerateRequestsPerDayPerProjectPerModel-FreeTier","quotaValue":"1000"}]}]}}';
    const http429 = Object.assign(new Error(body), { status: 429 });
    expect(await loggedFailures([{ error: http429 }, { pieces: ['Да.'] }])).toEqual([
      'translation_failed kind=rate_limit status=429 quota=GenerateRequestsPerDayPerProjectPerModel-FreeTier:1000 model=fast-model try=1',
    ]);
  });

  it('marks an answer without text, which has no status', async () => {
    expect(await loggedFailures([{ pieces: [] }, { pieces: ['Да.'] }])).toEqual(['translation_failed kind=other no_text model=fast-model try=1']);
  });

  it('marks an error that has neither a status nor an empty answer', async () => {
    expect(await loggedFailures([{ error: llmError('other') }, { pieces: ['Да.'] }])).toEqual(['translation_failed kind=other unknown model=fast-model try=1']);
  });

  it('names the model that failed, the fallback on the retry', async () => {
    const log = vi.fn();
    await run([{ error: llmError('rate_limit') }, { error: llmError('other') }], { log, fallbackModel: 'spare-model' }).done;
    const failures = log.mock.calls.map(([line]) => line as string).filter((line) => line.startsWith('translation_failed'));
    expect(failures).toEqual([
      'translation_failed kind=rate_limit model=fast-model try=1',
      'translation_failed kind=other unknown model=spare-model try=2',
    ]);
  });

  it('names the status of a timeout answered by the service, unlike our own timer', async () => {
    const http504 = new LlmError('timeout', 'gemini request failed: HTTP 504', 504);
    expect(await loggedFailures([{ error: http504 }, { pieces: ['Да.'] }])).toEqual(['translation_failed kind=timeout status=504 model=fast-model try=1']);
  });

  it('adds nothing to a timeout of our own 10-second timer', async () => {
    expect(await loggedFailures([{ hang: true }, { pieces: ['Да.'] }])).toEqual(['translation_failed kind=timeout model=fast-model try=1']);
  });
});

describe('privacy', () => {
  it('logs events but never the sentence or the translation', async () => {
    const log = vi.fn();
    const { done } = run([{ pieces: ['GEHEIME Übersetzung'], error: llmError('other') }, { pieces: ['Fertig'] }], {
      log,
      context: { ...context, sentence: 'GEHEIMER Satz' },
    });
    await done;

    expect(log).toHaveBeenCalled();
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).not.toContain('GEHEIM');
  });
});
