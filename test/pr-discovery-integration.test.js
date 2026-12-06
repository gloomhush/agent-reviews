import { describe, it, expect } from "vitest";
import { createServer } from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";

const cli = resolve("bin/agent-reviews.js");

describe("fork CLI integration", () => {
  it.each(["list", "reply", "explicit", "explicit-remote", "explicit-non-origin", "explicit-fork", "push-url", "markdown", "sarif"])("routes %s to the upstream repository", async (mode) => {
    const directory = mkdtempSync(join(tmpdir(), "agent-reviews-fork-"));
    const requests = [];
    const exporting = mode === "markdown" || mode === "sarif";
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push({ url: req.url, method: req.method, body });
      res.setHeader("Content-Type", "application/json");
      const path = req.url.split("?")[0];
      let result;
      if (path === "/repos/contributor/project") {
        result = { parent: { owner: { login: "organisation" }, name: "project" } };
      } else if (path === "/repos/contributor/project/pulls") {
        result = [];
      } else if (path === "/repos/organisation/project/pulls") {
        result = [{ number: 123, html_url: "https://github.com/organisation/project/pull/123", head: { ref: "feature", repo: { full_name: "contributor/project" } } }];
      } else if (path === "/repos/organisation/project/pulls/123") {
        result = { number: 123 };
      } else if (path === "/repos/organisation/project/pulls/123/comments/456/replies") {
        result = { id: 789, html_url: "https://github.com/organisation/project/pull/123#reply" };
      } else if (exporting && path === "/graphql") {
        result = { data: { repository: { pullRequest: { reviewThreads: {
          nodes: [],
          pageInfo: { hasNextPage: false, endCursor: null },
        } } } } };
      } else if (exporting && path === "/repos/organisation/project/pulls/123/comments") {
        result = [
          { id: 456, user: { login: "reviewer" }, path: "src/example.js", line: 8, side: "RIGHT", body: "Review finding" },
          { id: 457, user: { login: "ignored" }, path: "src/example.js", line: 9, side: "RIGHT", body: "Excluded finding" },
        ];
      } else if (["/repos/organisation/project/pulls/123/comments", "/repos/organisation/project/pulls/123/reviews", "/repos/organisation/project/issues/123/comments"].includes(path)) {
        result = [];
      } else {
        res.statusCode = 404;
        result = { message: "Unexpected endpoint" };
      }
      res.end(JSON.stringify(result));
    });
    try {
      execFileSync("git", ["init", "--initial-branch=feature", directory], { stdio: "ignore" });
      execFileSync("git", ["-C", directory, "remote", "add", "origin", "https://github.com/contributor/project.git"]);
      if (mode === "explicit-remote" || mode === "explicit-non-origin") {
        execFileSync("git", ["-C", directory, "remote", "set-url", "origin", "https://127.0.0.1/organisation/project.git"]);
        if (mode === "explicit-non-origin") execFileSync("git", ["-C", directory, "remote", "rename", "origin", "upstream"]);
      }
      if (mode === "push-url") {
        execFileSync("git", ["-C", directory, "remote", "set-url", "origin", "https://127.0.0.1/organisation/project.git"]);
        execFileSync("git", ["-C", directory, "remote", "set-url", "--push", "origin", "https://127.0.0.1/contributor/project.git"]);
      }
      await new Promise((done, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", done);
      });
      const args = ["--json"];
      if (mode === "reply") args.push("--reply", "456", "Fixed");
      if (mode.startsWith("explicit")) args.push("--pr", "123");
      if (exporting) {
        args.splice(0, 1, "--format", mode);
        writeFileSync(join(directory, ".agent-reviews.json"), '{"ignoreAuthors":["ignored"]}');
      }
      const output = await new Promise((done, reject) => {
        const child = spawn(process.execPath, [cli, ...args], {
          cwd: directory,
          env: { ...process.env, GITHUB_TOKEN: "test-token", GH_REPO: mode === "explicit" ? "organisation/project" : "", GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`, GITHUB_GRAPHQL_URL: "", HTTPS_PROXY: "", https_proxy: "" },
        });
        let stdout = "", stderr = "";
        child.stdout.on("data", (data) => stdout += data);
        child.stderr.on("data", (data) => stderr += data);
        child.on("error", reject);
        child.on("close", (status) => done({ status, stdout, stderr }));
      });
      expect(output.status, output.stderr).toBe(0);
      if (exporting) {
        if (mode === "markdown") {
          expect(output.stdout).toContain("# Review comments for PR #123");
          expect(output.stdout).toContain("Review finding");
          expect(output.stdout).not.toContain("Excluded finding");
        } else {
          const { runs } = JSON.parse(output.stdout);
          expect(runs[0].results).toHaveLength(1);
          expect(runs[0].results[0].locations[0].physicalLocation).toEqual({
            artifactLocation: { uri: "src/example.js" },
            region: { startLine: 8 },
          });
        }
        return;
      }
      const data = JSON.parse(output.stdout);
      if (mode === "reply") {
        expect(data.replied).toBe(true);
        expect(requests.find((r) => r.method === "POST")).toMatchObject({ url: "/repos/organisation/project/pulls/123/comments/456/replies", body: '{"body":"Fixed"}' });
      } else {
        expect(data).toEqual([]);
        expect(requests.some((r) => r.url.startsWith("/repos/organisation/project/issues/123/comments"))).toBe(true);
      }
      if (mode.startsWith("explicit")) expect(requests).toHaveLength({ explicit: 3, "explicit-fork": 6 }[mode] ?? 4);
    } finally {
      await new Promise((done) => server.close(done));
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
