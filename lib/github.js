/**
 * GitHub API utilities for agent-reviews
 *
 * Handles authentication, proxy support, and repository detection.
 * Works in both local and cloud environments (HTTPS_PROXY, etc.).
 */

const { execSync, execFile } = require("node:child_process");
const { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// ---------------------------------------------------------------------------
// Proxy-aware fetch (for cloud/corporate environments)
// ---------------------------------------------------------------------------

function parseHeaderMap(rawHeaders) {
  const lines = rawHeaders.split(/\r?\n/).filter(Boolean);
  const map = new Map();
  for (const line of lines) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    map.set(key, value);
  }
  return {
    get(name) {
      const key = String(name).toLowerCase();
      return map.has(key) ? map.get(key) : null;
    },
  };
}

function parseLastHeaderBlock(headerContent) {
  const blocks = headerContent
    .split(/\r?\n\r?\n/)
    .map((b) => b.trim())
    .filter(Boolean);
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    if (blocks[i].startsWith("HTTP/")) {
      return blocks[i];
    }
  }
  return "";
}

function curlConfigEscape(value) {
  return String(value).replace(/[\r\n]/g, "").replace(/[\\"]/g, "\\$&");
}

function createCurlFetch() {
  return async (url, options = {}) => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "agent-reviews-"));
    const headersFile = path.join(tempDir, "headers.txt");
    const bodyFile = path.join(tempDir, "body.txt");

    const args = [
      "--disable",
      "--silent",
      "--show-error",
      "--location",
      "--connect-timeout",
      "10",
      "--max-time",
      "60",
      "--dump-header",
      headersFile,
      "--output",
      bodyFile,
      "--request",
      options.method || "GET",
      "--write-out",
      "%{http_code}",
    ];

    // Headers go in on stdin so the token stays out of the process list.
    const config = Object.entries(options.headers || {})
      .map(([key, value]) => `header = "${curlConfigEscape(`${key}: ${value}`)}"\n`)
      .join("");
    args.push("--config", "-");

    try {
      // A file avoids the Windows command-line length limit for long replies.
      if (options.body) {
        const requestFile = path.join(tempDir, "request.txt");
        writeFileSync(requestFile, options.body);
        args.push("--data-binary", `@${requestFile}`);
      }

      args.push(String(url));

      let statusCodeRaw;
      try {
        statusCodeRaw = await new Promise((resolve, reject) => {
          const child = execFile("curl", args, {
            encoding: "utf8",
            signal: options.signal,
            timeout: 60000,
            windowsHide: true,
          }, (error, stdout) => {
            if (error) reject(error);
            else resolve(stdout.trim());
          });
          child.stdin.on("error", (error) => {
            if (!("code" in error) || error.code !== "EPIPE") reject(error);
          });
          child.stdin.end(config);
        });
      } catch (error) {
        // curl missing or not runnable is a setup problem, not a network drop: fail as is.
        if (error.code === "ENOENT" || error.code === "EACCES") throw error;
        // Otherwise curl ran and got no HTTP response; fail the way fetch does, so callers retry it.
        throw new TypeError("fetch failed", { cause: error });
      }
      const status = Number.parseInt(statusCodeRaw, 10);
      const body = readFileSync(bodyFile, "utf8");
      const headersRaw = readFileSync(headersFile, "utf8");
      const lastHeaderBlock = parseLastHeaderBlock(headersRaw);

      return {
        ok: status >= 200 && status < 300,
        status,
        headers: parseHeaderMap(lastHeaderBlock),
        async text() {
          return body;
        },
        async json() {
          return JSON.parse(body || "null");
        },
      };
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  };
}

function getProxyFetch() {
  const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy;
  if (proxyUrl) {
    try {
      const proxyLibrary = "undici";
      const { ProxyAgent, fetch: undiciFetch } = require(proxyLibrary);
      const agent = new ProxyAgent(proxyUrl);
      return (url, options = {}) =>
        undiciFetch(url, { ...options, dispatcher: agent });
    } catch {
      return createCurlFetch();
    }
  }
  return globalThis.fetch;
}

// ---------------------------------------------------------------------------
// GitHub token resolution
// ---------------------------------------------------------------------------

function parseEnvToken(content) {
  const match = content.match(/^[ \t]*(?:export[ \t]+)?GITHUB_TOKEN[ \t]*=[ \t]*["']?([^"'\s#]+)/m);
  return match ? match[1] : null;
}

/**
 * Resolve a GitHub token from (in priority order):
 * 1. GITHUB_TOKEN env var
 * 2. GH_TOKEN env var
 * 3. .env.local files in the repo root
 * 4. `gh auth token` CLI
 */
function getGitHubToken() {
  if (process.env.GITHUB_TOKEN) {
    return process.env.GITHUB_TOKEN;
  }

  if (process.env.GH_TOKEN) {
    return process.env.GH_TOKEN;
  }

  const root = getRepoRoot();
  if (root) {
    const envFile = path.join(root, ".env.local");
    if (existsSync(envFile)) {
      const token = parseEnvToken(readFileSync(envFile, "utf8"));
      if (token) {
        return token;
      }
    }
  }

  try {
    const token = execSync("gh auth token", {
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
    if (token) {
      return token;
    }
  } catch {
    // gh CLI not available or not authenticated
  }

  return null;
}

// ---------------------------------------------------------------------------
// Repository info
// ---------------------------------------------------------------------------

function getRepoRoot() {
  try {
    return execSync("git rev-parse --show-toplevel", {
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
  } catch {
    return null;
  }
}

function getRepoInfo() {
  const envRepo = process.env.GH_REPO;
  if (envRepo) {
    const match = envRepo.match(/^([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_.-]+)$/);
    if (match) {
      return { owner: match[1], repo: match[2] };
    }
    throw new Error("Invalid GH_REPO: expected owner/repo");
  }

  return require("./pr-discovery").getDefaultRepository();
}

function getCurrentBranch() {
  try {
    return execSync("git rev-parse --abbrev-ref HEAD", {
      encoding: "utf8",
    }).trim();
  } catch {
    return null;
  }
}

module.exports = {
  getProxyFetch,
  createCurlFetch,
  getGitHubToken,
  parseEnvToken,
  getRepoInfo,
  getRepoRoot,
  getCurrentBranch,
  parseHeaderMap,
  parseLastHeaderBlock,
};
