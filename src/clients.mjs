import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const MAX_CONTEXT_CHARS = 8_000;
const REASONING_EFFORTS = new Set(["low", "medium", "high", "minimal"]);

/**
 * Read from standard input.
 */
async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Fetch the raw diff from GitHub REST API or local file/stdin.
 */
export async function getRawDiff({ isLocal, localPath, github }) {
  if (isLocal) {
    if (!localPath || localPath === "-") {
      return readStdin();
    }
    const resolved = path.resolve(process.cwd(), localPath);
    return fs.readFile(resolved, "utf8");
  }

  const { repo, prNumber, token } = github;

  if (!repo || !prNumber || !token) {
    throw new Error(
      "Missing GITHUB_REPOSITORY, PR_NUMBER, or GITHUB_TOKEN environment variables (use --local <path> for local testing).",
    );
  }

  const url = `https://api.github.com/repos/${repo}/pulls/${prNumber}`;
  const response = await fetch(url, {
    signal: AbortSignal.timeout(20_000),
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github.v3.diff",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "ai-pr-reviewer",
    },
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(
      `GitHub API diff fetch failed (${response.status}): ${body}`,
    );
  }

  return response.text();
}

/**
 * Load all .md files from the context directory (capped at 8,000 characters total).
 */
export async function loadReviewContext(directory) {
  const contextDir = path.resolve(process.cwd(), directory);

  if (!existsSync(contextDir)) {
    return "";
  }

  const entries = await fs.readdir(contextDir, { withFileTypes: true });
  const mdFiles = entries
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".md"))
    .map((e) => e.name)
    .sort();

  if (mdFiles.length === 0) {
    return "";
  }

  let accumulated = "";
  for (const filename of mdFiles) {
    const filePath = path.join(contextDir, filename);
    const content = (await fs.readFile(filePath, "utf8")).trim();
    const section = `#### File: \`${filename}\`\n${content}\n\n`;

    if (accumulated.length + section.length > MAX_CONTEXT_CHARS) {
      const remaining = MAX_CONTEXT_CHARS - accumulated.length;
      if (remaining > 60) {
        accumulated += `${section.slice(0, remaining)}\n... [Context capped at ${MAX_CONTEXT_CHARS} chars]`;
      }
      break;
    }
    accumulated += section;
  }

  return accumulated.trim();
}

/**
 * Call an OpenAI-compatible Chat Completions endpoint.
 */
export async function callLLM({
  systemPrompt,
  userPrompt,
  apiKey,
  baseUrl,
  model,
  reasoningEffort,
}) {
  if (!apiKey) {
    throw new Error("Missing LLM_API_KEY environment variable.");
  }

  const rawBaseUrl = baseUrl.replace(/\/+$/, "");
  const endpoint = rawBaseUrl.endsWith("/chat/completions")
    ? rawBaseUrl
    : `${rawBaseUrl}/chat/completions`;
  const { hostname } = new URL(endpoint);
  const isOpenRouter = hostname === "openrouter.ai" || hostname.endsWith(".openrouter.ai");
  const payload = {
    model,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
  };
  if (isOpenRouter) {
    payload.usage = { include: true };
  }
  if (REASONING_EFFORTS.has(reasoningEffort)) {
    if (isOpenRouter) {
      payload.reasoning = { effort: reasoningEffort };
    } else {
      payload.reasoning_effort = reasoningEffort;
    }
  }

  const sendRequest = () => fetch(endpoint, {
    method: "POST",
    signal: AbortSignal.timeout(45_000),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
  });

  let response = await sendRequest();
  if (response.status === 429 || (response.status >= 500 && response.status < 600)) {
    await response.body?.cancel().catch(() => {});
    await delay(2_000);
    response = await sendRequest();
  }

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    const details = body.replace(/\s+/g, " ").trim().slice(0, 500);
    const message = `LLM API request failed (HTTP ${response.status}) for model ${model}`;
    throw new Error(details ? `${message}: ${details}` : `${message}.`);
  }

  const data = await response.json();
  const content = data?.choices?.[0]?.message?.content?.trim();
  if (!content) {
    throw new Error("LLM API returned an empty response.");
  }
  return { content, usage: data.usage };
}

function getPRReviewsRequest({ repo, prNumber, token }) {
  if (!repo || !prNumber || !token) {
    throw new Error(
      "Missing GITHUB_REPOSITORY, PR_NUMBER, or GITHUB_TOKEN environment variables.",
    );
  }

  return {
    url: `https://api.github.com/repos/${repo}/pulls/${prNumber}/reviews`,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "ai-pr-reviewer",
    },
  };
}

export async function hasExistingReviewForCommit(github, botName = "🤖 AI Tech Lead Review") {
  const { commitId } = github;
  if (!commitId) return false;

  const { url, headers } = getPRReviewsRequest(github);
  for (let page = 1; ; page += 1) {
    const response = await fetch(`${url}?per_page=100&page=${page}`, {
      headers,
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      throw new Error(`GitHub API review listing failed (${response.status}).`);
    }

    const reviews = await response.json();
    if (reviews.some((review) =>
      review.commit_id === commitId &&
      typeof review.body === "string" &&
      review.body.startsWith(`## ${botName}`),
    )) {
      return true;
    }

    if (!response.headers.get("link")?.includes('rel="next"')) return false;
  }
}

/**
 * Post a Pull Request review with inline comments via the GitHub Pull Request Reviews API.
 */
export async function postPRReview({ body, comments, github }) {
  const { url, headers } = getPRReviewsRequest(github);
  const payload = {
    commit_id: github.commitId,
    event: "COMMENT",
    body,
    comments,
  };

  const response = await fetch(url, {
    method: "POST",
    signal: AbortSignal.timeout(20_000),
    headers: {
      ...headers,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(
      `Failed to post PR review (${response.status}): ${errText}`,
    );
  }

  console.log(
    `Posted AI PR review with ${comments.length} inline comment(s) on PR #${github.prNumber}.`,
  );
}
