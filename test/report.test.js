import { describe, it, expect } from "vitest";
import { parseArgs } from "../bin/agent-reviews.js";
import { formatMarkdownReport, formatSarifReport } from "../lib/report.js";

const comment = { id: 41, type: "review_comment", path: "src/my file#1.js", line: 6,
  user: "reviewer", body: "Check this condition.", url: "https://github.com/org/project/pull/9#discussion_r41" };

describe("review exports", () => {
  it.each(["markdown", "sarif"])("accepts %s for filtered lists", (format) => {
    expect(parseArgs(["--unresolved", "--format", format])).toMatchObject({ format, filter: "unresolved" });
  });

  it.each([["--format"], ["--format", "yaml"], ["--format", "sarif", "--json"],
    ["--format", "markdown", "--expanded"], ["--format", "sarif", "--watch"],
    ["--detail", "41", "--format", "markdown"], ["--format", "sarif", "--format", "markdown"]])(
    "rejects incompatible arguments %j", (...args) => {
      expect(() => parseArgs(args)).toThrow("--format");
    }
  );

  it("renders comment content as text and keeps only HTTP links active", () => {
    const body = "```\r\n<img src=x>\r\n@reviewer\r\n```";
    const report = formatMarkdownReport([{ ...comment, body },
      { ...comment, id: 42, url: "javascript:alert(1)" }], 9);
    expect(report).toContain("# Review comments for PR #9");
    expect(report).toContain(`[View comment](<${comment.url}>)`);
    expect(report).toContain("    ```\n    <img src=x>\n    @reviewer\n    ```");
    expect(report).not.toContain("javascript:");
    expect(formatMarkdownReport([], 9)).toContain("No comments found.");
  });

  it("keeps current inline locations and encodes Git paths as relative URIs", () => {
    const report = JSON.parse(formatSarifReport([
      comment,
      { ...comment, id: 42 },
      { ...comment, id: 43 },
      { ...comment, id: 44 },
      { ...comment, type: "issue_comment" },
    ], [
      { id: 41, path: comment.path, line: 6, side: "RIGHT" },
      { id: 42, path: comment.path, line: null, original_line: 6 },
      { id: 43, path: comment.path, side: "LEFT", line: 6 },
      { id: 44, path: "../outside.js", line: 6 },
    ]));
    expect(report.version).toBe("2.1.0");
    expect(report.runs[0].tool.driver.rules[0].id).toBe("review-comment");
    expect(report.runs[0].results).toEqual([{
      ruleId: "review-comment", level: "note", message: { text: comment.body },
      locations: [{ physicalLocation: { artifactLocation: { uri: "src/my%20file%231.js" }, region: { startLine: 6 } } }],
      properties: { commentId: 41, commentUrl: comment.url },
    }]);
    expect(JSON.parse(formatSarifReport([], [])).runs[0].results).toEqual([]);
  });
});
