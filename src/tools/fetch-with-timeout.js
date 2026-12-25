const FALLBACK_TIMEOUT_MS = 30000;

// Overridable so slow networks (and tests) can adjust without a code change.
export const DEFAULT_TIMEOUT_MS =
  Number(process.env.JW_MCP_FETCH_TIMEOUT_MS) > 0
    ? Number(process.env.JW_MCP_FETCH_TIMEOUT_MS)
    : FALLBACK_TIMEOUT_MS;

const ALLOWED_HOSTS = new Set(['b.jw-cdn.org', 'cfp2.jw-cdn.org', 'wol.jw.org']);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

export class FetchTimeoutError extends Error {
  constructor(url, timeoutMs) {
    super(`Request timed out after ${timeoutMs}ms: ${url}`);
    this.name = 'FetchTimeoutError';
    this.url = url;
    this.timeoutMs = timeoutMs;
  }
}

export class BlockedUrlError extends Error {
  constructor(reason) {
    super(`Blocked URL: ${reason}. Allowed hosts (https only): ${[...ALLOWED_HOSTS].join(', ')}`);
    this.name = 'BlockedUrlError';
  }
}

// Messages name the host at most: the full URL may carry credentials.
function parseAllowedUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new BlockedUrlError('not a valid URL');
  }

  if (url.protocol !== 'https:') {
    throw new BlockedUrlError('only https is allowed');
  }
  if (url.username || url.password) {
    throw new BlockedUrlError(`credentials are not allowed (host ${url.hostname})`);
  }
  if (url.port) {
    throw new BlockedUrlError(`non-default port is not allowed (host ${url.hostname})`);
  }
  if (!ALLOWED_HOSTS.has(url.hostname)) {
    throw new BlockedUrlError(`host ${url.hostname} is not allowed`);
  }
  return url;
}

function redirectTarget(response, currentUrl) {
  const location = response.headers.get('location');
  if (!location) {
    throw new Error(`Redirect from ${currentUrl.hostname} has no Location header`);
  }

  let target;
  try {
    target = new URL(location, currentUrl);
  } catch {
    throw new Error(`Redirect from ${currentUrl.hostname} has an invalid Location header`);
  }
  return parseAllowedUrl(target);
}

async function send(url, init, requestedUrl, timeoutMs) {
  try {
    return await fetch(url.href, init);
  } catch (error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') {
      throw new FetchTimeoutError(requestedUrl, timeoutMs);
    }
    // The built-in fetch says only "fetch failed"; the reason is in the cause.
    const reason = error.cause?.message || error.cause?.code;
    if (reason) {
      throw new Error(`${error.message}: ${reason}`, { cause: error });
    }
    throw error;
  }
}

export async function fetchWithTimeout(url, options = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  let target = parseAllowedUrl(url);
  // Redirects are followed here so every hop is checked before it is requested.
  const init = { ...options, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) };

  for (let redirects = 0; ; redirects += 1) {
    const response = await send(target, init, url, timeoutMs);
    if (!REDIRECT_STATUSES.has(response.status)) {
      return response;
    }

    // The body is unused, so failing to discard it must not mask the redirect.
    await response.body?.cancel().catch(() => {});
    if (redirects >= MAX_REDIRECTS) {
      throw new Error(`Too many redirects from ${target.hostname}`);
    }
    target = redirectTarget(response, target);
  }
}
