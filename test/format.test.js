import { execFileSync } from "node:child_process";
import { describe, it, expect } from "vitest";
import { formatDetailedComment } from "../lib/format.js";

const comment = {
  id: 1,
  type: "review_comment",
  user: "outsider",
  isBot: false,
  authorAssociation: "FIRST_TIME_CONTRIBUTOR",
  path: "src/index.js",
  line: 3,
  diffHunk: null,
  body: "Finding",
  url: "https://github.com/org/repo/pull/1#discussion_r1",
  replies: [],
  hasHumanReply: false,
  hasAnyReply: false,
};

describe("formatDetailedComment", () => {
  it("prints the author association", () => {
    expect(formatDetailedComment(comment)).toContain("By: outsider | Association: FIRST_TIME_CONTRIBUTOR | Status:");
  });

  it("leaves the association out when the API did not send one", () => {
    expect(formatDetailedComment({ ...comment, authorAssociation: null })).not.toContain("Association:");
  });
});

it("routes ANSI colors only to TTY streams and honors NO_COLOR", () => {
  for (const [isTTY, noColor, expected] of [
    [false, undefined, false], [true, undefined, true], [true, "", false],
  ]) {
    const env = { ...process.env };
    delete env.NO_COLOR;
    if (noColor !== undefined) env.NO_COLOR = noColor;
    const script = `
      Object.defineProperty(process.stdout, "isTTY", { value: ${isTTY} });
      Object.defineProperty(process.stderr, "isTTY", { value: false });
      const { colors, errorColors } = require("./lib/format");
      process.stdout.write(JSON.stringify([colors.red, errorColors.red]));
    `;
    const output = execFileSync(process.execPath, ["-e", script], { env, encoding: "utf8" });
    expect(JSON.parse(output)).toEqual([expected ? "\x1b[31m" : "", ""]);
  }
});
