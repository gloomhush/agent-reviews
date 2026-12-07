#!/usr/bin/env node

/**
 * agent-reviews - CLI for managing GitHub PR review comments
 *
 * List, filter, reply to, and watch PR review comments from the terminal.
 * Designed for both human use and as a tool for AI coding agents.
 *
 * Usage:
 *   agent-reviews                        # List all review comments
 *   agent-reviews --unresolved           # List unresolved comments only
 *   agent-reviews --unanswered           # List comments without replies
 *   agent-reviews --reply <id> "msg"     # Reply to a specific comment
 *   agent-reviews --reply <id> "msg" --resolve  # Reply and resolve the thread
 *   agent-reviews --detail <id>          # Show full detail (no truncation)
 *   agent-reviews --json                 # Output as JSON for scripting
 *   agent-reviews --watch                # Watch for new comments (poll mode)
 *   agent-reviews --wait-checks          # Wait for the head commit's checks, then report
 *
 * Options:
 *   --pr <number>    Target specific PR (auto-detects from branch)
 *   --bots-only      Only show bot comments
 *   --humans-only    Only show human comments
 */

const fs = require("node:fs");
const { applyProjectConfig, LOGIN } = require("../lib/config");
const { formatMarkdownReport, formatSarifReport } = require("../lib/report");
const { getBranchContext, discoverPullRequest, findPullRequestRepository } = require("../lib/pr-discovery");

const {
  getProxyFetch,
  getGitHubToken,
  getRepoInfo,
  getRepoRoot,
} = require("../lib/github");

const {
  fetchPRComments,
  fetchCommentDetail,
  processComments,
  filterComments,
  replyToComment,
  resolveThread,
} = require("../lib/comments");

const {
  colors,
  errorColors,
  formatJson,
  formatComment,
  formatDetailedComment,
  formatOutput,
  formatCheckReport,
} = require("../lib/format");

const { EXIT, fetchPullRequest, fetchCommitChecks, waitForChecks } = require("../lib/checks");

const { createHttpClient } = require("../lib/http");

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

function parseArgs(args = process.argv.slice(2)) {
  const result = {
    command: "list",
    prNumber: null,
    filter: null,
    replyTo: null,
    replyMessage: null,
    bodyFile: null,
    json: false,
    format: null,
    botsOnly: false,
    humansOnly: false,
    ignoredAuthors: [],
    detail: null,
    help: false,
    version: false,
    expanded: false,
    resolve: false,
    watch: false,
    watchInterval: 30,
    watchTimeout: 600,
    expect: [],
  };

  const positionals = [];
  const supplied = new Set();
  let explicitCommand = null;
  let endOfOptions = false;

  function setCommand(command) {
    if (explicitCommand !== null) {
      throw new Error("Use only one of --reply, --detail, --watch, or --wait-checks");
    }
    explicitCommand = command;
    result.command = command;
  }

  function positiveInteger(value, flag) {
    if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) {
      throw new Error(`${flag} requires a positive integer`);
    }
    return Number(value);
  }

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--" && !endOfOptions) {
      endOfOptions = true;
      continue;
    }
    if (endOfOptions || !arg.startsWith("-")) {
      if (result.command !== "reply") throw new Error(`Unexpected argument '${arg}' before --reply`);
      positionals.push(arg);
      continue;
    }
    function valueFor(key, label) {
      if (supplied.has(key)) throw new Error(`${key} may only be specified once`);
      supplied.add(key);
      if (i + 1 >= args.length || args[i + 1].startsWith("-")) {
        throw new Error(`${key} requires ${label}`);
      }
      return args[++i];
    }
    switch (arg) {
      case "--unresolved":
      case "-u":
        result.filter = "unresolved";
        break;
      case "--unanswered":
      case "-a":
        result.filter = "unanswered";
        break;
      case "--reply":
      case "-r":
        setCommand("reply");
        break;
      case "--body-file":
        result.bodyFile = valueFor("--body-file", "a path");
        break;
      case "--pr":
      case "-p":
        result.prNumber = positiveInteger(valueFor("--pr", "a PR number"), "--pr");
        break;
      case "--format":
        result.format = valueFor("--format", "markdown or sarif");
        if (!["markdown", "sarif"].includes(result.format)) {
          throw new Error("--format requires markdown or sarif");
        }
        break;
      case "--json":
      case "-j":
        result.json = true;
        break;
      case "--bots-only":
      case "-b":
        result.botsOnly = true;
        break;
      case "--humans-only":
      case "-H":
        result.humansOnly = true;
        break;
      case "--ignore-author": {
        const author = args[i + 1];
        if (!author || !LOGIN.test(author)) {
          throw new Error("--ignore-author requires a GitHub login (for example, github-actions[bot])");
        }
        result.ignoredAuthors.push(author.toLowerCase());
        i++;
        break;
      }
      case "--detail":
      case "-d":
        setCommand("detail");
        result.detail = valueFor("--detail", "a comment ID");
        positiveInteger(result.detail, "--detail");
        break;
      case "--watch":
      case "-w":
        setCommand("watch");
        result.watch = true;
        break;
      case "--wait-checks":
        setCommand("wait-checks");
        break;
      case "--expect": {
        const name = args[i + 1];
        if (!name || name.startsWith("-")) throw new Error("--expect requires a check name");
        result.expect.push(name);
        i++;
        break;
      }
      case "--interval":
      case "-i":
        result.watchInterval = positiveInteger(valueFor("--interval", "seconds"), "--interval");
        break;
      case "--exit-after":
      case "--timeout":
        result.watchTimeout = positiveInteger(valueFor("--timeout", "seconds"), "--timeout");
        break;
      case "--expanded":
      case "-e":
        result.expanded = true;
        break;
      case "--resolve":
        result.resolve = true;
        break;
      case "--help":
      case "-h":
        result.help = true;
        break;
      case "--version":
      case "-v":
        result.version = true;
        break;
      default:
        throw new Error(`Unknown option '${arg}'. Use --help for usage; use -- before a message starting with '-'.`);
    }
  }

  if (result.command === "reply") {
    if (positionals.length > 2) throw new Error("Unexpected argument: --reply accepts only a comment ID and one message");
    result.replyTo = positionals[0] ?? null;
    result.replyMessage = positionals[1] ?? null;
    if (result.replyTo !== null) positiveInteger(result.replyTo, "--reply comment ID");
  } else if (positionals.length) {
    throw new Error(`Unexpected argument '${positionals[0]}'`);
  }
  if (result.format && (result.command !== "list" || result.json || result.expanded)) {
    throw new Error("--format is for listing comments and cannot be combined with --json or --expanded");
  }
  if (result.resolve && result.command !== "reply") throw new Error("--resolve requires --reply");
  if (result.expect.length && result.command !== "wait-checks") throw new Error("--expect requires --wait-checks");
  if (result.command === "wait-checks") {
    // A CI round takes minutes, not seconds; poll faster and allow longer than comment watching.
    if (!supplied.has("--interval")) result.watchInterval = 15;
    if (!supplied.has("--timeout")) result.watchTimeout = 1800;
  }
  if (result.botsOnly && result.humansOnly) throw new Error("Use either --bots-only or --humans-only, not both");

  return result;
}

function showHelp() {
  console.log(`
${colors.bright}agent-reviews${colors.reset} - Manage PR review comments from the CLI

Designed for both human use and as a tool for AI coding agents (Claude Code, etc.).

${colors.bright}Usage:${colors.reset}
  agent-reviews                        List all review comments
  agent-reviews --unresolved           List unresolved comments only
  agent-reviews --unanswered           List comments without replies
  agent-reviews --reply <id> "msg"     Reply to a specific comment
  agent-reviews --reply <id> "msg" --resolve  Reply and resolve thread
  agent-reviews --detail <id>          Show full detail for a comment
  agent-reviews --expanded             Show full detail for each comment
  agent-reviews --watch                Watch for new comments (poll mode)
  agent-reviews --json                 Output as JSON for scripting

${colors.bright}Options:${colors.reset}
  -u, --unresolved   Show only unresolved/pending comments
  -a, --unanswered   Show only comments without any replies
  -r, --reply        Reply to a comment (requires ID and message or --body-file)
      --body-file    Read reply text from a UTF-8 file
      --             End options (for messages starting with a dash)
  -d, --detail       Show full detail for a specific comment
  -p, --pr           Target specific PR number (auto-detects from branch)
  -j, --json         Output as JSON instead of formatted text
      --format <markdown|sarif>  Export a filtered list of comments
  -b, --bots-only    Only show comments from bots
  -H, --humans-only  Only show comments from humans
      --ignore-author <login>  Exclude an author from listing/watching (repeatable)
  -e, --expanded     Show full detail (body, diff hunk, replies) for each comment
      --resolve      Resolve the review thread after replying (use with --reply)
  -h, --help         Show this help
  -v, --version      Show version

${colors.bright}Watch Mode:${colors.reset}
  -w, --watch        Poll for new comments (exits on detection)
  -i, --interval     Poll interval in seconds (default: 30)
  --timeout          Exit after N seconds of inactivity (default: 600)

${colors.bright}Wait for Checks:${colors.reset}
      --wait-checks  Wait until every check on the PR's head commit has finished,
                     then print failed checks and unanswered comments. Follows
                     new pushes; stops early on a conflict with the base branch.
      --expect <name>  A check that must report before it counts as done, e.g. a
                     review bot that registers late (repeatable; ignored on drafts)
  -i, --interval     Poll interval in seconds (default: 15)
  --timeout          Give up after N seconds (default: 1800)
  Exit codes: 0 all passed and no comment waits, 1 a check failed, an expected
  check never came or an inline comment waits, 2 conflict, 3 timeout, 4 no checks.

${colors.bright}Errors:${colors.reset}
  Any command that fails (bad arguments, no token, API or network error) exits 5.

${colors.bright}Examples:${colors.reset}
  agent-reviews                              # Show all comments
  agent-reviews -u                           # Show unresolved only
  agent-reviews -a --bots-only               # Unanswered bot comments
  agent-reviews -a --bots-only --expanded    # Full detail for unanswered bot comments
  agent-reviews --reply 12345 "Fixed!"       # Reply to comment #12345
  agent-reviews --reply 12345 --body-file body.md  # Reply from a file
  agent-reviews --detail 12345               # Full detail for a comment
  agent-reviews --detail 12345 --json        # Detail as JSON
  agent-reviews --json | jq '.[]'            # Pipe to jq
  agent-reviews --watch --bots-only          # Watch for new bot comments
  agent-reviews -w -i 15 --timeout 300       # Poll every 15s, exit after 5 min
  agent-reviews --wait-checks --bots-only    # After a push: wait, then failures + bot comments

${colors.bright}Authentication:${colors.reset}
  Set GITHUB_TOKEN env var, or use 'gh auth login' (gh CLI).

${colors.dim}Comment IDs are shown in brackets, e.g., [12345678]${colors.reset}
`);
}

// ---------------------------------------------------------------------------
// Watch mode
// ---------------------------------------------------------------------------

function formatTimestamp() {
  return new Date().toISOString().replace("T", " ").slice(0, 19);
}

function sleep(seconds) {
  return new Promise((resolve) => setTimeout(resolve, seconds * 1000));
}

async function watchForComments(context, options) {
  const { owner, repo, prNumber, prUrl, token, proxyFetch } = context;
  const log = (...args) => { if (!options.json) console.log(...args); };
  const seenIds = new Set();
  let lastActivityTime = Date.now();
  let pollCount = 0;

  function getWatchFilterDesc() {
    if (options.botsOnly) return "bots-only";
    if (options.humansOnly) return "humans-only";
    return "all";
  }
  const filterDesc = getWatchFilterDesc();

  log(
    `\n${colors.bright}=== PR Comments Watch Mode ===${colors.reset}`
  );
  log(`${colors.dim}PR #${prNumber}: ${prUrl}${colors.reset}`);
  log(
    `${colors.dim}Polling every ${options.watchInterval}s, exit after ${options.watchTimeout}s of inactivity${colors.reset}`
  );
  log(
    `${colors.dim}Filters: ${filterDesc}, ${options.filter || "all comments"}${colors.reset}`
  );
  log(
    `${colors.dim}Started at ${formatTimestamp()}${colors.reset}\n`
  );

  // Initial fetch to populate seen IDs
  const initialData = await fetchPRComments(owner, repo, prNumber, token, proxyFetch);
  const initialProcessed = processComments(initialData);
  const initialFiltered = filterComments(initialProcessed, options);

  for (const comment of initialFiltered) {
    seenIds.add(comment.id);
  }

  log(
    `${colors.dim}[${formatTimestamp()}] Initial state: ${initialFiltered.length} existing comments tracked${colors.reset}`
  );

  if (initialFiltered.length > 0) {
    log(`\n${colors.yellow}=== EXISTING COMMENTS ===${colors.reset}`);
    for (const comment of initialFiltered) {
      log(formatComment(comment));
      log("");
    }
  }

  // Watch loop
  while (true) {
    await sleep(options.watchInterval);
    pollCount++;

    const rawData = await fetchPRComments(owner, repo, prNumber, token, proxyFetch);
    const processed = processComments(rawData);
    const filtered = filterComments(processed, options);

    const newComments = filtered.filter((c) => !seenIds.has(c.id));

    if (newComments.length > 0) {
      for (const comment of newComments) {
        seenIds.add(comment.id);
      }

      log(
        `\n${colors.green}=== NEW COMMENTS DETECTED [${formatTimestamp()}] ===${colors.reset}`
      );
      log(
        `${colors.bright}Found ${newComments.length} new comment${newComments.length === 1 ? "" : "s"}${colors.reset}`
      );

      // Brief grace period to catch any stragglers from the same bot batch
      log(
        `${colors.dim}Waiting 5s for additional comments...${colors.reset}`
      );
      await sleep(5);

      // Re-fetch to catch any comments posted during the grace period
      const graceData = await fetchPRComments(owner, repo, prNumber, token, proxyFetch);
      const graceProcessed = processComments(graceData);
      const graceFiltered = filterComments(graceProcessed, options);
      const lateComments = graceFiltered.filter((c) => !seenIds.has(c.id));

      for (const comment of lateComments) {
        seenIds.add(comment.id);
        newComments.push(comment);
      }

      if (lateComments.length > 0) {
        log(
          `${colors.bright}Caught ${lateComments.length} additional comment${lateComments.length === 1 ? "" : "s"}${colors.reset}`
        );
      }

      if (options.json) {
        console.log(formatJson(newComments));
        return;
      }
      log("");
      for (const comment of newComments) {
        log(formatComment(comment));
        log("");
      }

      // JSON output for AI agent parsing
      log(`${colors.dim}--- JSON for processing ---${colors.reset}`);
      log(formatJson(newComments));
      log(`${colors.dim}--- end JSON ---${colors.reset}`);

      // Exit immediately so the caller can process and restart if needed
      log(
        `\n${colors.green}=== WATCH: EXITING WITH NEW COMMENTS ===${colors.reset}`
      );
      log(
        `${colors.dim}Restart watcher after processing to catch further comments.${colors.reset}`
      );
      return;
    } else {
      const inactiveSeconds = Math.round(
        (Date.now() - lastActivityTime) / 1000
      );
      log(
        `${colors.dim}[${formatTimestamp()}] Poll #${pollCount}: No new comments (${inactiveSeconds}s/${options.watchTimeout}s idle)${colors.reset}`
      );

      if (inactiveSeconds >= options.watchTimeout) {
        log(`\n${colors.green}=== WATCH COMPLETE ===${colors.reset}`);
        log(
          `${colors.dim}No new comments after ${options.watchTimeout}s of inactivity.${colors.reset}`
        );
        log(
          `${colors.dim}Total comments tracked: ${seenIds.size}${colors.reset}`
        );
        log(
          `${colors.dim}Exiting at ${formatTimestamp()}${colors.reset}`
        );
        if (options.json) console.log(formatJson([]));
        return;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function prepareReply(options) {
  if (options.bodyFile !== null && options.command !== "reply") {
    throw new Error("--body-file requires --reply");
  }
  if (options.command !== "reply") return;
  if (!options.replyTo) throw new Error("--reply requires a comment ID");
  if (options.bodyFile !== null) {
    if (options.replyMessage !== null) {
      throw new Error("Provide either a message or --body-file, not both");
    }
    try {
      const bytes = fs.readFileSync(options.bodyFile);
      const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf16le" : "utf8";
      options.replyMessage = bytes.toString(encoding).replace(/^\uFEFF/, "");
    } catch (error) {
      throw new Error(`Cannot read body file '${options.bodyFile}': ${error.message}`);
    }
  }
  if (!options.replyMessage || !options.replyMessage.trim()) {
    throw new Error('--reply requires a non-empty message or --body-file <path>');
  }
}

async function main() {
  const options = parseArgs();

  if (options.version) {
    const pkg = require("../package.json");
    console.log(pkg.version);
    process.exit(0);
  }

  if (options.help) {
    showHelp();
    process.exit(0);
  }

  prepareReply(options);
  if (["list", "watch", "wait-checks"].includes(options.command)) {
    applyProjectConfig(options, getRepoRoot() || process.cwd());
  }
  const watching = options.command === "watch";
  const proxyFetch = createHttpClient(getProxyFetch(), {
    cache: watching || options.command === "wait-checks",
    attempts: watching ? 8 : 3,
    networkDelay: watching ? 15000 : 1000,
  });

  // Get GitHub token
  const token = getGitHubToken();
  if (!token) {
    console.error(`${errorColors.red}Error: GitHub token not found${errorColors.reset}`);
    console.error(
      "Set GITHUB_TOKEN env var, or authenticate with: gh auth login"
    );
    process.exit(EXIT.error);
  }

  // Get repo info
  let repoInfo = options.prNumber || process.env.GH_REPO ? getRepoInfo() : null;
  if (!repoInfo && options.prNumber) {
    console.error(
      `${errorColors.red}Error: Could not determine repository from git remote${errorColors.reset}`
    );
    process.exit(EXIT.error);
  }
  if (options.prNumber && !process.env.GH_REPO) {
    repoInfo = await findPullRequestRepository(repoInfo, options.prNumber, token, proxyFetch);
  }

  // Find PR
  let prNumber = options.prNumber;
  let prUrl = null;

  if (!prNumber) {
    const context = getBranchContext();
    const match = await discoverPullRequest(
      context,
      process.env.GH_REPO ? repoInfo : null,
      token,
      proxyFetch
    );
    if (!match) {
      throw new Error(`No open PR found for branch '${context.headBranch}'`);
    }
    const { pr } = match;
    repoInfo = match.repoInfo;

    prNumber = pr.number;
    prUrl = pr.html_url;
  }

  // Handle reply command
  if (options.command === "reply") {
    const result = await replyToComment(
      repoInfo.owner,
      repoInfo.repo,
      prNumber,
      options.replyTo,
      options.replyMessage,
      token,
      proxyFetch
    );

    if (options.json) {
      console.log(formatJson(result));
    } else if (result.skipped) {
      console.log(
        `${colors.yellow}Skipped reply: ${result.reason}${colors.reset}`
      );
    } else {
      console.log(
        `${colors.green}Reply posted successfully${colors.reset}`
      );
      console.log(`  ${colors.dim}${result.html_url}${colors.reset}`);
    }

    // Thread resolution only applies to inline review threads. If the reply
    // itself was skipped because the target isn't a review comment, there's
    // no thread to resolve either, so bail early.
    if (options.resolve && !result.skipped) {
      try {
        const resolveResult = await resolveThread(
          repoInfo.owner,
          repoInfo.repo,
          prNumber,
          result.in_reply_to_id ?? options.replyTo,
          token,
          proxyFetch
        );

        if (!options.json) {
          if (resolveResult.resolved) {
            console.log(
              `${colors.green}Thread resolved${colors.reset}`
            );
          } else if (resolveResult.alreadyResolved) {
            console.log(
              `${colors.dim}Thread already resolved${colors.reset}`
            );
          } else if (resolveResult.skipped) {
            console.log(
              `${colors.dim}Thread resolution skipped (${resolveResult.reason})${colors.reset}`
            );
          }
        }
      } catch (error) {
        console.warn(
          `${errorColors.yellow}Reply posted, but thread resolution failed: ${error.message}${errorColors.reset}`
        );
      }
    }

    return;
  }

  // Handle detail command
  if (options.command === "detail") {
    if (!options.detail) {
      console.error(
        `${errorColors.red}Error: --detail requires a comment ID${errorColors.reset}`
      );
      process.exit(EXIT.error);
    }

    const comment = await fetchCommentDetail(repoInfo.owner, repoInfo.repo, prNumber, Number(options.detail), token, proxyFetch);

    if (!comment) {
      console.error(
        `${errorColors.red}Error: Comment ${options.detail} not found in PR #${prNumber}${errorColors.reset}`
      );
      process.exit(EXIT.error);
    }

    if (options.json) {
      console.log(formatJson(comment));
    } else {
      console.log(formatDetailedComment(comment));
    }

    return;
  }

  // Handle wait-checks command
  if (options.command === "wait-checks") {
    const { owner, repo } = repoInfo;
    const result = await waitForChecks(
      {
        pr: () => fetchPullRequest(owner, repo, prNumber, token, proxyFetch),
        checks: (sha) => fetchCommitChecks(owner, repo, sha, token, proxyFetch),
        now: Date.now,
        sleep,
      },
      { interval: options.watchInterval, timeout: options.watchTimeout, expect: options.expect }
    );
    const filter = options.filter || "unanswered";
    const comments = filterComments(
      processComments(await fetchPRComments(owner, repo, prNumber, token, proxyFetch)),
      { ...options, filter }
    );
    // Only inline review comments can be answered in a thread; PR-level ones stay
    // "unanswered" forever, so they are listed but never hold the exit code.
    if (result.outcome === "passed" && comments.some((c) => c.type === "review_comment")) {
      result.code = EXIT.attention;
      result.outcome = "comments";
    }
    console.log(formatCheckReport(result, comments, { ...options, filter }));
    process.exitCode = result.code;
    return;
  }

  // Handle watch command
  if (options.command === "watch") {
    await watchForComments(
      { owner: repoInfo.owner, repo: repoInfo.repo, prNumber, prUrl, token, proxyFetch },
      options
    );
    return;
  }

  // Default: fetch and display comments
  const rawData = await fetchPRComments(
    repoInfo.owner,
    repoInfo.repo,
    prNumber,
    token,
    proxyFetch
  );

  const processed = processComments(rawData);
  const filtered = filterComments(processed, options);

  if (options.format === "markdown") {
    console.log(formatMarkdownReport(filtered, prNumber));
  } else if (options.format === "sarif") {
    console.log(formatSarifReport(filtered, rawData.reviewComments));
  } else {
    console.log(formatOutput(filtered, options));
  }

}

if (require.main === module) main().catch((error) => {
  console.error(`${errorColors.red}Error: ${error.message}${errorColors.reset}`);
  process.exit(EXIT.error);
});

module.exports = { parseArgs, prepareReply };
