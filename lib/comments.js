/**
 * PR comment fetching, processing, and filtering
 *
 * Fetches all comment types (review comments, issue comments, reviews)
 * from GitHub's API, processes them into a unified format, and provides
 * filtering capabilities.
 */

const USER_AGENT = "agent-reviews";

const { apiEndpoints, header } = require("./http");
const { rest: API_BASE, graphql: GRAPHQL_URL } = apiEndpoints();

// ---------------------------------------------------------------------------
// GitHub API helpers
// ---------------------------------------------------------------------------

async function getRepository(repo, token, proxyFetch) {
  const response = await proxyFetch(`${API_BASE}/repos/${repo.owner}/${repo.repo}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github.v3+json", "User-Agent": USER_AGENT },
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Failed to inspect repository: ${response.status}`);
  return response.json();
}

async function findPRForBranch(owner, repo, branch, token, proxyFetch, headRepo = null, allowMissing = false) {
  const headOwner = headRepo?.owner || owner;
  const url = `${API_BASE}/repos/${owner}/${repo}/pulls?head=${encodeURIComponent(`${headOwner}:${branch}`)}&state=open&per_page=100`;
  // An inaccessible candidate remote may coexist with the actual upstream.
  const fetchCandidate = async (url, options) => {
    const response = await proxyFetch(url, options);
    if (allowMissing && response.status === 404) {
      return { ok: true, headers: { get: () => null }, json: async () => [] };
    }
    return response;
  };
  const prs = await fetchAllPages(url, token, fetchCandidate);
  if (headRepo && prs.some((pr) => pr.head?.ref === branch && !pr.head.repo)) {
    throw new Error("A matching PR has a deleted or inaccessible head repository. Cannot verify its identity; use GH_REPO=owner/repo with --pr <number>.");
  }
  const matches = headRepo ? prs.filter((pr) =>
    pr.head?.ref === branch &&
    pr.head?.repo?.full_name?.toLowerCase() === `${headRepo.owner}/${headRepo.repo}`.toLowerCase()
  ) : prs;
  if (matches.length > 1) throw new Error("Multiple open PRs match this branch. Use GH_REPO=owner/repo and --pr <number> to select one.");
  return matches[0] || null;
}

// ---------------------------------------------------------------------------
// Paginated fetch
// ---------------------------------------------------------------------------

async function fetchAllPages(url, token, proxyFetch) {
  const results = [];
  let nextUrl = url;

  while (nextUrl) {
    const response = await proxyFetch(nextUrl, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github.v3+json",
        "User-Agent": USER_AGENT,
      },
    });

    if (!response.ok) {
      throw new Error(`API request failed: ${response.status}`);
    }

    const data = await response.json();
    results.push(...data);

    // Check for next page in Link header
    const linkHeader = header(response, "link");
    nextUrl = null;
    if (linkHeader) {
      const nextMatch = linkHeader.match(/<([^>]+)>;\s*rel="next"/);
      if (nextMatch) {
        nextUrl = nextMatch[1];
      }
    }
  }

  return results;
}

async function fetchPRComments(owner, repo, prNumber, token, proxyFetch) {
  const baseUrl = `${API_BASE}/repos/${owner}/${repo}`;

  // Fetch all comment types in parallel
  const [reviewComments, issueComments, reviews] = await Promise.all([
    fetchAllPages(
      `${baseUrl}/pulls/${prNumber}/comments?per_page=100`,
      token,
      proxyFetch
    ),
    fetchAllPages(
      `${baseUrl}/issues/${prNumber}/comments?per_page=100`,
      token,
      proxyFetch
    ),
    fetchAllPages(
      `${baseUrl}/pulls/${prNumber}/reviews?per_page=100`,
      token,
      proxyFetch
    ),
  ]);

  const threadStates = reviewComments.length ? await fetchThreadStates(owner, repo, prNumber, token, proxyFetch) : new Map();
  return { reviewComments, issueComments, reviews, threadStates };
}

// ---------------------------------------------------------------------------
// Comment classification
// ---------------------------------------------------------------------------

/**
 * Default meta-comment filters.
 * These are auto-generated status updates, not actionable review findings.
 * Users can extend this list via the `metaFilters` option.
 */
const DEFAULT_META_FILTERS = [
  // agent-reviews reply to a non-thread comment (posted as issue comment)
  (_user, body) => body.startsWith("> Re: comment "),
  // Vercel deployment status (login may be "vercel[bot]" or "vercel")
  (user, body) =>
    (user === "vercel[bot]" || user === "vercel") && body.startsWith("[vc]:"),
  // Supabase branch status (login may be "supabase[bot]" or "supabase")
  (user, body) =>
    (user === "supabase[bot]" || user === "supabase") &&
    body.startsWith("[supa]:"),
  // cursor[bot] summary (not the actual findings; login may drop "[bot]" suffix)
  (user, body) =>
    (user === "cursor[bot]" || user === "cursor") &&
    body.startsWith("Cursor Bugbot has reviewed your changes"),
  // Copilot PR review summary (not individual findings)
  (user, body) =>
    (user === "copilot-pull-request-reviewer[bot]" ||
      user === "copilot-pull-request-reviewer") &&
    body.includes("Pull request overview"),
  // CodeRabbit walkthrough / summary / "review skipped" (not inline findings)
  (user, body) =>
    (user === "coderabbitai[bot]" || user === "coderabbitai") &&
    body.includes("<!-- This is an auto-generated comment: summarize by coderabbit.ai -->"),
  // Sourcery reviewer's guide and PR summary (not inline findings)
  (user, body) =>
    (user === "sourcery-ai[bot]" || user === "sourcery-ai") &&
    body.includes("<!-- Generated by sourcery-ai[bot]:"),
  // Codacy analysis summary and coverage summary (not inline findings)
  (user, body) =>
    (user === "codacy-production[bot]" || user === "codacy-production") &&
    (body.includes("Codacy's Analysis Summary") ||
      body.includes("Coverage summary from Codacy")),
  // SonarCloud / SonarQube Cloud quality gate summary (not inline findings)
  (user, body) =>
    (user === "sonarcloud[bot]" ||
      user === "sonarcloud" ||
      user === "sonarqubecloud[bot]" ||
      user === "sonarqubecloud" ||
      user === "sonarqube-cloud-us[bot]" ||
      user === "sonarqube-cloud-us") &&
    body.includes("Quality Gate"),
  // Greptile PR summary with its confidence score (not inline findings)
  (user, body) =>
    (user === "greptile-apps[bot]" || user === "greptile-apps") &&
    body.includes("<!-- greptile_summary -->"),
  // Gemini Code Assist "Summary of Changes" issue comment (not inline findings)
  (user, body) =>
    (user === "gemini-code-assist[bot]" || user === "gemini-code-assist") &&
    body.startsWith("## Summary of Changes"),
];

function isMetaComment(user, body, metaFilters = DEFAULT_META_FILTERS) {
  if (!body) return false;
  return metaFilters.some((filter) => filter(user, body));
}

// Known bot logins that may appear without the "[bot]" suffix depending on
// how the GitHub API returns them (REST vs GraphQL, app vs OAuth).
const KNOWN_BOT_LOGINS = new Set([
  "cursor",
  "vercel",
  "supabase",
  "chatgpt-codex-connector",
  "github-actions",
  "copilot",
  "copilot-pull-request-reviewer",
  "coderabbitai",
  "sourcery-ai",
  "codacy-production",
  "sonarcloud",
  "sonarqubecloud",
  "sonarqube-cloud-us",
  "gemini-code-assist",
]);

function isBot(username, type) {
  if (type === "Bot") return true;
  if (!username) return false;
  return (
    username.endsWith("[bot]") ||
    KNOWN_BOT_LOGINS.has(username.toLowerCase())
  );
}

// ---------------------------------------------------------------------------
// Body cleanup
// ---------------------------------------------------------------------------

/**
 * Strip bot boilerplate from comment bodies:
 *  - HTML comments (<!-- ... -->)
 *  - Cursor "Fix in Cursor" / "Fix in Web" button blocks
 *  - "Additional Locations" <details> blocks
 *  - Collapse leftover blank lines
 */
function cleanBody(body) {
  if (!body) return body;

  let cleaned = body;

  // Remove HTML comments (single and multi-line)
  cleaned = cleaned.replace(/<!--[\s\S]*?-->/g, "");

  // Remove <details> blocks containing "Additional Locations"
  cleaned = cleaned.replace(
    /<details>\s*<summary>\s*Additional Locations[\s\S]*?<\/details>/gi,
    ""
  );

  // Remove <p> blocks containing cursor.com links
  cleaned = cleaned.replace(/<p>\s*<a [^>]*cursor\.com[\s\S]*?<\/p>/gi, "");

  // Collapse runs of 3+ newlines into 2
  cleaned = cleaned.replace(/\n{3,}/g, "\n\n");

  return cleaned.trim();
}

// ---------------------------------------------------------------------------
// Processing
// ---------------------------------------------------------------------------

function processComments(data, options = {}) {
  const { reviewComments, issueComments, reviews, threadStates } = data;
  const metaFilters = options.metaFilters || DEFAULT_META_FILTERS;

  // Build a map of comment replies
  const repliesMap = new Map();
  for (const comment of reviewComments) {
    if (comment.in_reply_to_id) {
      if (!repliesMap.has(comment.in_reply_to_id)) {
        repliesMap.set(comment.in_reply_to_id, []);
      }
      repliesMap.get(comment.in_reply_to_id).push({
        id: comment.id,
        user: comment.user?.login,
        body: cleanBody(comment.body),
        createdAt: comment.created_at,
        isBot: isBot(comment.user?.login, comment.user?.type),
      });
    }
  }

  const processed = [];

  // Process review comments (inline code comments)
  for (const comment of reviewComments) {
    if (comment.in_reply_to_id) continue;
    if (isMetaComment(comment.user?.login, comment.body, metaFilters)) continue;

    const replies = repliesMap.get(comment.id) || [];
    const hasHumanReply = replies.some((r) => !r.isBot);
    const hasAnyReply = replies.length > 0;

    processed.push({
      id: comment.id,
      type: "review_comment",
      user: comment.user?.login,
      isBot: isBot(comment.user?.login, comment.user?.type),
      authorAssociation: comment.author_association || null,
      path: comment.path,
      line: comment.line || comment.original_line,
      diffHunk: comment.diff_hunk || null,
      body: cleanBody(comment.body),
      createdAt: comment.created_at,
      updatedAt: comment.updated_at,
      url: comment.html_url,
      replies,
      hasHumanReply,
      hasAnyReply,
      isResolved: threadStates?.get(comment.id)?.isResolved ?? false,
    });
  }

  // Process issue comments (general PR comments)
  for (const comment of issueComments) {
    if (isMetaComment(comment.user?.login, comment.body, metaFilters)) continue;

    processed.push({
      id: comment.id,
      type: "issue_comment",
      user: comment.user?.login,
      isBot: isBot(comment.user?.login, comment.user?.type),
      authorAssociation: comment.author_association || null,
      path: null,
      line: null,
      diffHunk: null,
      body: cleanBody(comment.body),
      createdAt: comment.created_at,
      updatedAt: comment.updated_at,
      url: comment.html_url,
      replies: [],
      hasHumanReply: false,
      hasAnyReply: false,
      isResolved: false,
    });
  }

  // Process review bodies (only if they have content)
  // Bot review bodies are always summaries; actionable findings come as review_comment
  for (const review of reviews) {
    if (isBot(review.user?.login, review.user?.type)) continue;
    if (isMetaComment(review.user?.login, review.body, metaFilters)) continue;
    if (!review.body?.trim()) continue;

    processed.push({
      id: review.id,
      type: "review",
      user: review.user?.login,
      isBot: isBot(review.user?.login, review.user?.type),
      authorAssociation: review.author_association || null,
      path: null,
      line: null,
      diffHunk: null,
      body: cleanBody(review.body),
      state: review.state,
      createdAt: review.submitted_at,
      updatedAt: review.submitted_at,
      url: review.html_url,
      replies: [],
      hasHumanReply: false,
      hasAnyReply: false,
      isResolved: review.state === "APPROVED" || review.state === "DISMISSED",
    });
  }

  // Sort by date (newest first)
  processed.sort(
    (a, b) =>
      new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );

  return processed;
}

// ---------------------------------------------------------------------------
// Filtering
// ---------------------------------------------------------------------------

function filterComments(comments, options) {
  const ignored = new Set((options.ignoredAuthors || []).map((author) => author.toLowerCase()));
  let filtered = comments.filter((comment) => !ignored.has(comment.user?.toLowerCase()));

  if (options.botsOnly) {
    filtered = filtered.filter((c) => c.isBot);
  } else if (options.humansOnly) {
    filtered = filtered.filter((c) => !c.isBot);
  }

  if (options.filter === "unresolved") {
    filtered = filtered.filter((c) => !c.isResolved);
  } else if (options.filter === "unanswered") {
    filtered = filtered.filter((c) => !c.hasAnyReply && !(c.type === "review_comment" && c.isResolved));
  }

  return filtered;
}

// ---------------------------------------------------------------------------
// Reply
// ---------------------------------------------------------------------------

async function getOptionalJson(url, token, proxyFetch) {
  const response = await proxyFetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github.v3+json",
      "User-Agent": USER_AGENT,
    },
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Failed to inspect comment: ${response.status}`);
  return response.json();
}

async function fetchCommentDetail(owner, repo, prNumber, commentId, token, proxyFetch) {
  const base = `${API_BASE}/repos/${owner}/${repo}`;
  const reviewComments = await fetchAllPages(`${base}/pulls/${prNumber}/comments?per_page=100`, token, proxyFetch);
  const threadComments = reviewComments.filter((comment) => (comment.in_reply_to_id ?? comment.id) === commentId);
  if (threadComments.some((comment) => comment.id === commentId)) {
    const threadStates = await fetchThreadStates(owner, repo, prNumber, token, proxyFetch, commentId);
    return processComments({ reviewComments: threadComments, threadStates, issueComments: [], reviews: [] })[0];
  }

  const issue = await getOptionalJson(`${base}/issues/comments/${commentId}`, token, proxyFetch);
  const issueComments = issue && String(issue.issue_url || "").endsWith(`/issues/${prNumber}`) ? [issue] : [];
  const issueDetail = processComments({ reviewComments: [], issueComments, reviews: [] })[0];
  if (issueDetail) return issueDetail;

  const review = await getOptionalJson(`${base}/pulls/${prNumber}/reviews/${commentId}`, token, proxyFetch);
  return processComments({ reviewComments: [], issueComments: [], reviews: review ? [review] : [] })[0];
}

async function pullRequestExists(repo, prNumber, token, proxyFetch) {
  return Boolean(await getOptionalJson(`${API_BASE}/repos/${repo.owner}/${repo.repo}/pulls/${prNumber}`, token, proxyFetch));
}

async function isNonThreadComment(owner, repo, prNumber, commentId, token, proxyFetch) {
  const baseUrl = `${API_BASE}/repos/${owner}/${repo}`;
  const issueComment = await getOptionalJson(`${baseUrl}/issues/comments/${commentId}`, token, proxyFetch);
  if (issueComment) return String(issueComment.issue_url || "").endsWith(`/issues/${prNumber}`);
  const review = await getOptionalJson(`${baseUrl}/pulls/${prNumber}/reviews/${commentId}`, token, proxyFetch);
  return Boolean(review);
}

async function replyToComment(
  owner,
  repo,
  prNumber,
  commentId,
  message,
  token,
  proxyFetch
) {
  // Only inline review comments support threaded replies via this endpoint.
  // PR-level issue comments and review-summary submissions return 404 here.
  const response = await proxyFetch(
    `${API_BASE}/repos/${owner}/${repo}/pulls/${prNumber}/comments/${commentId}/replies`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/vnd.github.v3+json",
        "User-Agent": USER_AGENT,
      },
      body: JSON.stringify({ body: message }),
    }
  );

  if (response.status === 404) {
    // Not an inline review comment, so there's no thread to reply into.
    // Skip rather than post a top-level "Re: comment X" issue comment,
    // which is noisy and not actually a reply.
    if (await isNonThreadComment(owner, repo, prNumber, commentId, token, proxyFetch)) {
      return {
        skipped: true,
        reason:
          "comment is not part of a review thread (only inline review comments support threaded replies)",
      };
    }
    throw new Error(
      `Comment ${commentId} not found in ${owner}/${repo}#${prNumber}. Check the repository (GH_REPO), the PR number, and the token's access.`
    );
  }

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Failed to reply: ${response.status} - ${error}`);
  }

  const data = await response.json();
  return { replied: true, ...data };
}

// ---------------------------------------------------------------------------
// Thread resolution (GraphQL)
// ---------------------------------------------------------------------------

async function fetchThreadStates(owner, repo, prNumber, token, proxyFetch, targetId = null) {
  const query = `
    query($owner: String!, $repo: String!, $pr: Int!, $cursor: String) {
      repository(owner: $owner, name: $repo) {
        pullRequest(number: $pr) {
          reviewThreads(first: 100, after: $cursor) {
            pageInfo { hasNextPage endCursor }
            nodes {
              id
              isResolved
              comments(first: 1) {
                nodes { databaseId }
              }
            }
          }
        }
      }
    }
  `;

  let cursor = null;
  const threads = new Map();

  do {
    const response = await proxyFetch(GRAPHQL_URL, {
      method: "POST",
      readOnly: true,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "User-Agent": USER_AGENT,
      },
      body: JSON.stringify({
        query,
        variables: { owner, repo, pr: prNumber, cursor },
      }),
    });

    if (!response.ok) {
      throw new Error(`GraphQL query failed: ${response.status}`);
    }

    const data = await response.json();
    if (data.errors) {
      throw new Error(`GraphQL error: ${data.errors[0].message}`);
    }

    const reviewThreads = data.data?.repository?.pullRequest?.reviewThreads;
    if (!reviewThreads) throw new Error("GitHub did not return review threads for this PR");

    for (const thread of reviewThreads.nodes) {
      const id = thread?.comments.nodes[0]?.databaseId;
      if (id != null) threads.set(id, thread);
    }
    if (threads.has(targetId)) break;
    cursor = reviewThreads.pageInfo.hasNextPage ? reviewThreads.pageInfo.endCursor : null;
  } while (cursor);

  return threads;
}

async function resolveThread(owner, repo, prNumber, commentId, token, proxyFetch) {
  const targetId = Number(commentId);
  const thread = (await fetchThreadStates(owner, repo, prNumber, token, proxyFetch, targetId)).get(targetId);
  if (!thread) {
    return { skipped: true, reason: "not a review comment thread" };
  }

  if (thread.isResolved) {
    return { alreadyResolved: true, threadId: thread.id };
  }

  // Resolve the thread
  const mutation = `
    mutation($threadId: ID!) {
      resolveReviewThread(input: { threadId: $threadId }) {
        thread { id isResolved }
      }
    }
  `;

  const resolveResponse = await proxyFetch(GRAPHQL_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": USER_AGENT,
    },
    body: JSON.stringify({
      query: mutation,
      variables: { threadId: thread.id },
    }),
  });

  if (!resolveResponse.ok) {
    throw new Error(`Failed to resolve thread: ${resolveResponse.status}`);
  }

  const resolveData = await resolveResponse.json();
  if (resolveData.errors) {
    throw new Error(`GraphQL error: ${resolveData.errors[0].message}`);
  }

  return { resolved: true, threadId: thread.id };
}

module.exports = {
  findPRForBranch,
  getRepository,
  pullRequestExists,
  fetchAllPages,
  fetchPRComments,
  fetchCommentDetail,
  processComments,
  filterComments,
  replyToComment,
  resolveThread,
  isBot,
  isMetaComment,
  cleanBody,
  DEFAULT_META_FILTERS,
};
