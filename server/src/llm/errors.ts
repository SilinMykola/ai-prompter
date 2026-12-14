// One error type for everything that can go wrong when talking to an LLM service,
// so the rest of the server never needs to know about the two SDKs' own error classes.

export type LlmErrorKind = 'rate_limit' | 'auth' | 'timeout' | 'other';

// The one class in this codebase: extending `Error` has no function-style equivalent.
export class LlmError extends Error {
  constructor(
    readonly kind: LlmErrorKind,
    message: string,
    readonly status?: number,
    options?: { cause?: unknown; quota?: string },
  ) {
    super(message, { cause: options?.cause });
    this.name = 'LlmError';
    this.quota = options?.quota;
  }

  /** The quota a 429 hit and its limit, as Gemini names them (e.g. "GenerateRequestsPerDayPerProjectPerModel-FreeTier:1000"). */
  readonly quota?: string;
}

/**
 * The error's name. Some SDK errors never set `name` (it stays "Error"), so the class name
 * (for example APIConnectionTimeoutError) is the only hint about what happened.
 */
function nameOf(error: unknown): string {
  const own = (error as { name?: unknown } | null)?.name;
  if (typeof own === 'string' && own !== 'Error') return own;
  const className = (error as { constructor?: { name?: unknown } } | null)?.constructor?.name;
  return typeof className === 'string' ? className : '';
}

function kindForStatus(status: number | undefined): LlmErrorKind {
  if (status === 429) return 'rate_limit';
  if (status === 401 || status === 403) return 'auth';
  if (status === 408 || status === 504) return 'timeout';
  return 'other';
}

/**
 * Turns whatever an SDK threw into an LlmError. Both SDKs put the HTTP status in `status`.
 * The message is built here from the provider name and status only: the SDK's own text
 * can contain request details and is kept out (it stays reachable through `cause`).
 */
export function toLlmError(provider: string, error: unknown): LlmError {
  if (error instanceof LlmError) return error;

  const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : undefined;
  const isTimeoutByName = /timeout/i.test(nameOf(error));

  const kind = isTimeoutByName ? 'timeout' : kindForStatus(status);
  const detail = status !== undefined ? `HTTP ${status}` : isTimeoutByName ? 'timeout' : 'unknown error';
  return new LlmError(kind, `${provider} request failed: ${detail}`, status, { cause: error, quota: status === 429 ? quotaOf(error) : undefined });
}

// Both fields go into a key=value log line: a space, "=" or newline could forge another field.
const SAFE = /^[\w.-]{1,100}$/;

/**
 * Gemini's 429 body lists the exceeded quota in a QuotaFailure detail. The SDK puts the body
 * into the error message, either alone or after "got status: …" when it came inside a stream,
 * so the JSON is read from the first brace on.
 */
function quotaOf(error: unknown): string | undefined {
  const text = (error as { message?: unknown } | null)?.message;
  if (typeof text !== 'string' || !text.includes('{')) return undefined;
  type Body = { error?: { details?: { violations?: { quotaId?: string; quotaValue?: string }[] }[] } };
  let body: Body;
  try {
    body = JSON.parse(text.slice(text.indexOf('{'))) as Body;
  } catch {
    return undefined;
  }
  const quotas = (body.error?.details ?? [])
    .flatMap((detail) => detail.violations ?? [])
    .filter((violation) => SAFE.test(violation.quotaId ?? '') && SAFE.test(violation.quotaValue ?? '0'))
    .map((violation) => (violation.quotaValue ? `${violation.quotaId}:${violation.quotaValue}` : violation.quotaId));
  return quotas.length > 0 ? quotas.join(',') : undefined;
}

/** True for the errors thrown when a request is cancelled on purpose (not a real failure). */
export function isAbortError(error: unknown): boolean {
  const name = nameOf(error);
  return name === 'AbortError' || name === 'APIUserAbortError';
}
