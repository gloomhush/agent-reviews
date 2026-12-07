import { it, expect } from "vitest";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";

const run = promisify(execFile);

it("retries one failed watch request, revalidates cached pages and prints only JSON", async () => {
  let attempts = 0;
  let conditional = 0;
  let polls = 0;
  const server = createServer((req, res) => {
    if (req.url.includes("/issues/")) {
      attempts++;
      if (attempts === 1) {
        res.writeHead(503, { "Retry-After": "0" }).end();
      } else if (attempts === 2) {
        res.writeHead(200, { ETag: '"first"' }).end("[]");
      } else if (attempts === 3) {
        if (req.headers["if-none-match"] === '"first"') conditional++;
        res.writeHead(200, { ETag: '"second"' }).end(JSON.stringify([
          { id: 123, body: "Revis\u00e3o \ud83d\ude00", created_at: "2026-01-01", user: { login: "reviewer" } },
        ]));
      } else {
        if (req.headers["if-none-match"] === '"second"') conditional++;
        res.writeHead(304).end();
      }
    } else {
      if (req.url.includes("/reviews")) polls++;
      res.end("[]");
    }
  });

  await new Promise((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", done);
  });
  try {
    const { stdout, stderr } = await run(process.execPath, [
      resolve("bin/agent-reviews.js"), "--pr", "1", "--watch", "--json", "--interval", "1", "--timeout", "8",
    ], {
      env: {
        ...process.env,
        GH_REPO: "owner/repo", GITHUB_TOKEN: "test-token", HTTPS_PROXY: "", https_proxy: "",
        GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
      },
      timeout: 12000,
    });
    expect(attempts).toBe(4);
    expect(conditional).toBe(2);
    expect(polls).toBe(3);
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toMatchObject([{ id: 123, body: "Revis\u00e3o \ud83d\ude00" }]);
    if (process.platform === "win32") expect(stdout).toMatch(/^[\x00-\x7f]+$/);
  } finally {
    await new Promise((done) => server.close(done));
  }
}, 15000);
