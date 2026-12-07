import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import {
  parseHeaderMap,
  parseLastHeaderBlock,
  getGitHubToken,
  parseEnvToken,
  getRepoInfo,
} from "../lib/github.js";

// ---------------------------------------------------------------------------
// parseHeaderMap
// ---------------------------------------------------------------------------

describe("parseHeaderMap", () => {
  it("parses simple headers", () => {
    const raw = "Content-Type: application/json\nX-Request-Id: abc123";
    const headers = parseHeaderMap(raw);
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("x-request-id")).toBe("abc123");
  });

  it("is case-insensitive for lookups", () => {
    const raw = "Content-Type: text/html";
    const headers = parseHeaderMap(raw);
    expect(headers.get("CONTENT-TYPE")).toBe("text/html");
    expect(headers.get("content-type")).toBe("text/html");
    expect(headers.get("Content-Type")).toBe("text/html");
  });

  it("handles headers with colons in values", () => {
    const raw = "Link: <https://api.github.com/repos?page=2>; rel=\"next\"";
    const headers = parseHeaderMap(raw);
    expect(headers.get("link")).toBe(
      "<https://api.github.com/repos?page=2>; rel=\"next\""
    );
  });

  it("skips lines without colons", () => {
    const raw = "HTTP/1.1 200 OK\nContent-Type: text/plain";
    const headers = parseHeaderMap(raw);
    expect(headers.get("content-type")).toBe("text/plain");
  });

  it("returns null for missing headers", () => {
    const headers = parseHeaderMap("Content-Type: text/plain");
    expect(headers.get("x-missing")).toBe(null);
  });

  it("handles empty input", () => {
    const headers = parseHeaderMap("");
    expect(headers.get("anything")).toBe(null);
  });

  it("handles CRLF line endings", () => {
    const raw = "Content-Type: application/json\r\nAccept: text/html";
    const headers = parseHeaderMap(raw);
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("accept")).toBe("text/html");
  });
});

// ---------------------------------------------------------------------------
// parseLastHeaderBlock
// ---------------------------------------------------------------------------

describe("parseLastHeaderBlock", () => {
  it("extracts the only header block", () => {
    const input = "HTTP/1.1 200 OK\nContent-Type: text/html";
    const result = parseLastHeaderBlock(input);
    expect(result).toContain("HTTP/1.1 200 OK");
    expect(result).toContain("Content-Type: text/html");
  });

  it("extracts the last block after redirects", () => {
    const input = [
      "HTTP/1.1 301 Moved Permanently",
      "Location: https://example.com/new",
      "",
      "HTTP/1.1 200 OK",
      "Content-Type: application/json",
    ].join("\r\n");

    const result = parseLastHeaderBlock(input);
    expect(result).toContain("HTTP/1.1 200 OK");
    expect(result).not.toContain("301");
  });

  it("handles multiple redirect hops", () => {
    const input = [
      "HTTP/1.1 301 Moved",
      "Location: /step2",
      "",
      "HTTP/1.1 302 Found",
      "Location: /step3",
      "",
      "HTTP/1.1 200 OK",
      "Content-Type: text/plain",
    ].join("\r\n");

    const result = parseLastHeaderBlock(input);
    expect(result).toContain("200 OK");
    expect(result).not.toContain("301");
    expect(result).not.toContain("302");
  });

  it("returns empty string for empty input", () => {
    expect(parseLastHeaderBlock("")).toBe("");
  });

  it("returns empty string when no HTTP block found", () => {
    expect(parseLastHeaderBlock("not a header")).toBe("");
  });
});

// ---------------------------------------------------------------------------
// createCurlFetch
// ---------------------------------------------------------------------------

const hasCurl = spawnSync("curl", ["--version"], { stdio: "ignore" }).status === 0;

describe.skipIf(!hasCurl)("createCurlFetch", () => {
  it("sends headers on stdin and a long body from a file", async () => {
    const requests = [];
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push({ method: req.method, headers: req.headers, body });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ id: 1 }));
    });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    const script = `
      const { createCurlFetch } = require(${JSON.stringify(resolve("lib/github.js"))});
      createCurlFetch()(process.argv[1], {
        method: "POST",
        headers: { Authorization: "Bearer secret-token", "User-Agent": 'agent "reviews"' },
        body: JSON.stringify({ body: "x".repeat(100000) }),
      }).then(async (r) => console.log(JSON.stringify({ status: r.status, data: await r.json() })));
    `;
    try {
      const output = await new Promise((done, reject) => {
        const child = spawn(process.execPath, ["-e", script, `http://127.0.0.1:${server.address().port}/x`], {
          env: { ...process.env, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" },
        });
        let stdout = "", stderr = "";
        child.stdout.on("data", (data) => stdout += data);
        child.stderr.on("data", (data) => stderr += data);
        child.on("error", reject);
        child.on("close", (status) => done({ status, stdout, stderr }));
      });
      expect(output.status, output.stderr).toBe(0);
      expect(JSON.parse(output.stdout)).toEqual({ status: 200, data: { id: 1 } });
      expect(requests).toHaveLength(1);
      expect(requests[0].method).toBe("POST");
      expect(requests[0].headers.authorization).toBe("Bearer secret-token");
      expect(requests[0].headers["user-agent"]).toBe('agent "reviews"');
      expect(JSON.parse(requests[0].body).body).toBe("x".repeat(100000));
    } finally {
      await new Promise((done) => server.close(done));
    }
  });
});

// ---------------------------------------------------------------------------
// getGitHubToken (env var resolution)
// ---------------------------------------------------------------------------

describe("getGitHubToken", () => {
  const savedEnv = {};

  beforeEach(() => {
    savedEnv.GITHUB_TOKEN = process.env.GITHUB_TOKEN;
    savedEnv.GH_TOKEN = process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
  });

  afterEach(() => {
    if (savedEnv.GITHUB_TOKEN !== undefined) {
      process.env.GITHUB_TOKEN = savedEnv.GITHUB_TOKEN;
    } else {
      delete process.env.GITHUB_TOKEN;
    }
    if (savedEnv.GH_TOKEN !== undefined) {
      process.env.GH_TOKEN = savedEnv.GH_TOKEN;
    } else {
      delete process.env.GH_TOKEN;
    }
  });

  it("prefers GITHUB_TOKEN over GH_TOKEN", () => {
    process.env.GITHUB_TOKEN = "gh-token-1";
    process.env.GH_TOKEN = "gh-token-2";
    expect(getGitHubToken()).toBe("gh-token-1");
  });

  it("falls back to GH_TOKEN", () => {
    process.env.GH_TOKEN = "gh-token-fallback";
    expect(getGitHubToken()).toBe("gh-token-fallback");
  });

  it("returns GITHUB_TOKEN when set", () => {
    process.env.GITHUB_TOKEN = "test-token";
    expect(getGitHubToken()).toBe("test-token");
  });
});

// ---------------------------------------------------------------------------
// parseEnvToken (.env.local)
// ---------------------------------------------------------------------------

describe("parseEnvToken", () => {
  it("reads a token from CRLF files without the carriage return", () => {
    expect(parseEnvToken("OTHER=1\r\nGITHUB_TOKEN=ghp_abc123\r\n")).toBe("ghp_abc123");
  });

  it("accepts quotes, export and spaces around the value", () => {
    expect(parseEnvToken('GITHUB_TOKEN="ghp_quoted"\n')).toBe("ghp_quoted");
    expect(parseEnvToken("export GITHUB_TOKEN='ghp_export'\n")).toBe("ghp_export");
    expect(parseEnvToken("GITHUB_TOKEN = ghp_spaced \n")).toBe("ghp_spaced");
    expect(parseEnvToken('  export  GITHUB_TOKEN="ghp_crlf"\r\n')).toBe("ghp_crlf");
  });

  it("ignores trailing comments and commented-out lines", () => {
    expect(parseEnvToken("GITHUB_TOKEN=ghp_inline # personal token\n")).toBe("ghp_inline");
    expect(parseEnvToken("GITHUB_TOKEN='ghp_quoted' # personal token\r\n")).toBe("ghp_quoted");
    expect(parseEnvToken("# GITHUB_TOKEN=ghp_old\nGITHUB_TOKEN=ghp_new\n")).toBe("ghp_new");
  });

  it("returns null when the token is missing or empty", () => {
    expect(parseEnvToken("GH_TOKEN=abc\n")).toBe(null);
    expect(parseEnvToken("GITHUB_TOKEN=\n")).toBe(null);
    expect(parseEnvToken("GITHUB_TOKEN=\r\nOTHER=1\r\n")).toBe(null);
    expect(parseEnvToken("GITHUB_TOKEN= # unset\n")).toBe(null);
    expect(parseEnvToken("MY_GITHUB_TOKEN=abc\n")).toBe(null);
  });
});

// ---------------------------------------------------------------------------
// getRepoInfo (GH_REPO env var)
// ---------------------------------------------------------------------------

describe("getRepoInfo", () => {
  const savedEnv = {};

  beforeEach(() => {
    savedEnv.GH_REPO = process.env.GH_REPO;
    delete process.env.GH_REPO;
  });

  afterEach(() => {
    if (savedEnv.GH_REPO !== undefined) {
      process.env.GH_REPO = savedEnv.GH_REPO;
    } else {
      delete process.env.GH_REPO;
    }
  });

  it("uses GH_REPO when set", () => {
    process.env.GH_REPO = "myorg/myrepo";
    const info = getRepoInfo();
    expect(info).toEqual({ owner: "myorg", repo: "myrepo" });
  });

  it.each(["not-a-valid-format", "owner/repo/extra", "owner/repo?x=y", "owner name/repo"])("rejects invalid GH_REPO %s", (value) => {
    process.env.GH_REPO = value;
    expect(() => getRepoInfo()).toThrow("Invalid GH_REPO");
  });

  it("falls back to git remote when GH_REPO is not set", () => {
    // We're in a git repo so this should work
    const info = getRepoInfo();
    expect(info).not.toBe(null);
    expect(info).toHaveProperty("owner");
    expect(info).toHaveProperty("repo");
  });
});
