export interface RetryFetchOptions {
  retries?: number;
  retryDelayMs?: number;
  timeoutMs?: number;
}

function isTransientNetworkError(err: unknown): boolean {
  if (!err) return false;
  const name = (err as any)?.name || '';
  const msg = String((err as any)?.message || err).toLowerCase();
  if (name === 'AbortError') return false;
  return (
    name === 'TypeError' ||
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('network request failed') ||
    msg.includes('load failed') ||
    msg.includes('err_connection')
  );
}

/**
 * Resilient fetch wrapper that automatically retries transient network hiccups
 * (e.g. server starting up or temporary keep-alive socket reset) and produces a
 * clear actionable error message instead of raw "Failed to fetch".
 */
export async function fetchWithRetry(
  input: RequestInfo | URL,
  init?: RequestInit,
  options: RetryFetchOptions = {}
): Promise<Response> {
  const { retries = 2, retryDelayMs = 400, timeoutMs = 45000 } = options;
  let lastError: unknown = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let controller: AbortController | null = null;
    try {
      let fetchInit = init;
      if (timeoutMs > 0 && !init?.signal) {
        controller = new AbortController();
        timer = setTimeout(() => controller?.abort(), timeoutMs);
        fetchInit = { ...(init || {}), signal: controller.signal };
      }

      const res = await fetch(input, fetchInit);
      if (timer) clearTimeout(timer);

      // Retry transient 502/503/504 gateway/startup responses when safe
      if ((res.status === 502 || res.status === 503 || res.status === 504) && attempt < retries) {
        await new Promise((r) => setTimeout(r, retryDelayMs * (attempt + 1)));
        continue;
      }
      return res;
    } catch (err: any) {
      if (timer) clearTimeout(timer);
      lastError = err;
      if (err?.name === 'AbortError' && controller?.signal.aborted) {
        if (attempt < retries) {
          await new Promise((r) => setTimeout(r, retryDelayMs * (attempt + 1)));
          continue;
        }
        throw new Error('Request timed out waiting for local server (port 3001). Please retry.');
      }
      if (isTransientNetworkError(err) && attempt < retries) {
        await new Promise((r) => setTimeout(r, retryDelayMs * (attempt + 1)));
        continue;
      }
      break;
    }
  }

  if (isTransientNetworkError(lastError)) {
    throw new Error(
      'Cannot reach local Verification Server (port 3001). Make sure the server window is still running, then try again.'
    );
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError || 'Network request failed'));
}
