export class ApiRequestError extends Error {
  status: number;
  code?: string;
  data?: Record<string, unknown>;

  constructor(message: string, status: number, data?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
    this.code = typeof data?.code === 'string' ? data.code : undefined;
    this.data = data;
  }
}

export async function performAuthorizedFetch<T = unknown>(
  url: string,
  options: RequestInit & { timeoutMs?: number } = {},
  fetchFn: typeof fetch = fetch
): Promise<T> {
  const { timeoutMs, signal: callerSignal, ...fetchOpts } = options;

  let controller: AbortController | undefined;
  let timerId: ReturnType<typeof setTimeout> | undefined;
  let didTimeout = false;
  let effectiveSignal: AbortSignal | undefined = callerSignal ?? undefined;
  let onCallerAbort: (() => void) | undefined;

  if (typeof timeoutMs === 'number' && timeoutMs > 0) {
    controller = new AbortController();
    effectiveSignal = controller.signal;
    if (callerSignal) {
      if (callerSignal.aborted) {
        controller.abort(callerSignal.reason);
      } else {
        onCallerAbort = () => controller?.abort(callerSignal.reason);
        callerSignal.addEventListener('abort', onCallerAbort, { once: true });
      }
    }
    timerId = globalThis.setTimeout(() => {
      didTimeout = true;
      controller?.abort(new DOMException('Client request timeout', 'TimeoutError'));
    }, timeoutMs);
  }

  const raceWithAbort = <U>(promise: Promise<U>): Promise<U> => {
    if (!effectiveSignal) return promise;
    if (effectiveSignal.aborted) {
      promise.catch(() => {});
      return Promise.reject(
        effectiveSignal.reason instanceof Error
          ? effectiveSignal.reason
          : new DOMException('Request aborted', 'AbortError')
      );
    }
    return new Promise<U>((resolve, reject) => {
      const sig = effectiveSignal!;
      const onAbort = () => {
        reject(
          sig.reason instanceof Error
            ? sig.reason
            : new DOMException('Request aborted', 'AbortError')
        );
      };
      sig.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (val) => {
          sig.removeEventListener('abort', onAbort);
          resolve(val);
        },
        (err) => {
          sig.removeEventListener('abort', onAbort);
          reject(err);
        }
      );
    });
  };

  let res: Response;
  let text = '';
  try {
    if (effectiveSignal?.aborted) {
      throw effectiveSignal.reason instanceof Error
        ? effectiveSignal.reason
        : new DOMException('Request aborted', 'AbortError');
    }
    res = await raceWithAbort(fetchFn(url, { ...fetchOpts, signal: effectiveSignal }));
    text = await raceWithAbort(res.text());
  } catch (err) {
    if (didTimeout && timeoutMs) {
      throw new ApiRequestError(
        `Request timed out after ${Math.round(timeoutMs / 1000)} seconds before the server finished. Your saved data was not modified — please try again.`,
        504
      );
    }
    throw err;
  } finally {
    if (timerId !== undefined) {
      globalThis.clearTimeout(timerId);
    }
    if (callerSignal && onCallerAbort) {
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
  }
  let json: Record<string, unknown> = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    if (res.status === 504) {
      throw new ApiRequestError(
        'Server gateway timed out (504) before completing. Existing saved records remain intact — please try again.',
        504
      );
    }
    if (res.status === 502 || res.status === 503) {
      throw new ApiRequestError(
        `Temporary upstream service error (${res.status}). Existing saved records remain intact — please try again shortly.`,
        res.status
      );
    }
    throw new ApiRequestError(`Server returned an invalid response (${res.status}).`, res.status);
  }

  if (!res.ok) {
    throw new ApiRequestError(
      String(json.error || `Request failed with status ${res.status}.`),
      res.status,
      json
    );
  }

  return json as T;
}
