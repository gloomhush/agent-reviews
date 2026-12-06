function apiEndpoints() {
  const rest = (process.env.GITHUB_API_URL || "https://api.github.com").trim().replace(/\/+$/, "");
  const graphql = process.env.GITHUB_GRAPHQL_URL?.trim().replace(/\/+$/, "") ||
    (rest.endsWith("/api/v3") ? rest.replace(/\/api\/v3$/, "/api/graphql") : rest + "/graphql");
  return { rest, graphql };
}

function header(response, name) {
  return typeof response.headers?.get === "function" ? response.headers.get(name) : response.headers?.[name];
}

function rateLimited(response, message = "") {
  return response.status === 429 || (response.status === 403 &&
    (header(response, "retry-after") != null || header(response, "x-ratelimit-remaining") === "0" || /secondary rate limit/i.test(message)));
}

function retryDelay(response, attempt, now, limited) {
  const retryAfter = header(response, "retry-after");
  if (retryAfter != null) {
    const milliseconds = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - now;
    if (Number.isFinite(milliseconds)) return Math.max(0, milliseconds);
  }
  const reset = Number(header(response, "x-ratelimit-reset")) * 1000;
  if (limited) return reset > now ? reset - now : 60000;
  return 1000 * 2 ** attempt;
}

async function bufferResponse(response) {
  if (typeof response.arrayBuffer !== "function") return response;
  const body = await response.text();
  return {
    ok: response.ok,
    status: response.status,
    headers: response.headers,
    text: async () => body,
    json: async () => JSON.parse(body),
  };
}

function createHttpClient(fetch, settings = {}) {
  const { cache = false, attempts = 3, timeout = 60000, maxRetryDelay = 120000,
    networkDelay = 1000, now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = settings;
  const entries = new Map();

  return async function request(url, options = {}) {
    const { method = "GET", headers = {}, body, readOnly = false } = options;
    const read = method === "GET" || method === "HEAD" || readOnly;
    const key = cache && method === "GET" ? JSON.stringify([url, headers]) : null;
    const cached = key && entries.get(key);
    const requestHeaders = cached ? { ...headers, "If-None-Match": cached.etag } : headers;

    for (let attempt = 0; ; attempt++) {
      const signal = AbortSignal.timeout(timeout);
      let delay;
      try {
        let response = await fetch(url, { method, headers: requestHeaders, body, signal });
        if (response.status === 304 && cached) return cached.response;

        if (response.status === 403) response = await bufferResponse(response);
        const limited = rateLimited(response,
          response.status === 403 && typeof response.text === "function" ? await response.text() : "");
        const transient = response.status === 408 || (response.status >= 500 && response.status < 600) || limited;
        const retryAt = transient ? now() + retryDelay(response, attempt, now(), limited) : null;
        delay = retryAt == null ? null : Math.max(0, retryAt - now());
        if (!read || attempt + 1 >= attempts || delay == null || delay > maxRetryDelay) {
          response = await bufferResponse(response);
          if (!response.ok) return { ...response, rateLimited: limited, retryAt };
          const etag = key && header(response, "etag");
          if (key && !etag) entries.delete(key);
          if (!etag) return response;

          const data = await response.json();
          const reusable = { ok: true, status: response.status, headers: response.headers, json: async () => data };
          entries.set(key, { etag, response: reusable });
          return reusable;
        }
        if (typeof response.body?.cancel === "function") await response.body.cancel();
      } catch (error) {
        const network = error?.message === "fetch failed" || error?.name === "TimeoutError" ||
          /ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|UND_ERR_SOCKET/.test(error?.cause?.code || error?.code || "");
        if (!read || !network || attempt + 1 >= attempts) throw error;
        delay = networkDelay;
      }
      await sleep(delay);
    }
  };
}

module.exports = { apiEndpoints, createHttpClient, header, rateLimited };
