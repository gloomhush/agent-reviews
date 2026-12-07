const { formatJson } = require("./format");

function commentLink(value) {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" || url.protocol === "http:") return url.href;
  } catch {
    return null;
  }
  return null;
}

function indentedBlock(text) {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
    .split("\n")
    .map((line) => line ? "    " + line : "")
    .join("\n");
}

function formatMarkdownReport(comments, prNumber) {
  const lines = [`# Review comments for PR #${prNumber}`];
  if (!comments.length) lines.push("", "No comments found.");
  for (const comment of comments) {
    lines.push("", `## Comment ${Number(comment.id)}`, "");
    const link = commentLink(comment.url);
    if (link) lines.push(`[View comment](<${link}>)`, "");
    const details = [`Author: ${comment.user || "unknown"}`,
      `Status: ${comment.isResolved ? "resolved" : comment.hasAnyReply ? "replied" : "no reply"}`];
    if (comment.path) {
      details.push(`File: ${comment.path}${comment.line ? ":" + comment.line : ""}`);
    }
    details.push("", comment.body?.trim() ? comment.body : "(no body)");
    lines.push(indentedBlock(details.join("\n")));
  }
  return lines.join("\n");
}

function formatSarifReport(comments, reviewComments) {
  const reviewsById = new Map(reviewComments.map((comment) => [comment.id, comment]));
  const ruleId = "review-comment";
  const results = [];
  for (const comment of comments) {
    if (comment.type !== "review_comment") continue;
    const review = reviewsById.get(comment.id);
    if (!review?.path || review.side === "LEFT" || !Number.isInteger(review.line) || review.line < 1) continue;
    const segments = review.path.split("/");
    if (segments.some((segment) => !segment || segment === "." || segment === "..")) continue;

    results.push({
      ruleId,
      level: "note",
      message: { text: comment.body?.trim() || `Review comment ${comment.id}` },
      locations: [{
        physicalLocation: {
          artifactLocation: { uri: segments.map(encodeURIComponent).join("/") },
          region: { startLine: review.line },
        },
      }],
      properties: { commentId: comment.id, commentUrl: commentLink(comment.url) },
    });
  }
  return formatJson({
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [{
      tool: { driver: { name: "agent-reviews", rules: [{ id: ruleId, shortDescription: { text: "Pull request review comment" } }] } },
      results,
    }],
  });
}

module.exports = { formatMarkdownReport, formatSarifReport };
