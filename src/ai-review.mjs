#!/usr/bin/env node
import {
  callLLM,
  getRawDiff,
  hasExistingReviewForCommit,
  loadReviewContext,
  postPRReview,
} from "./clients.mjs";
import {
  annotateDiffWithLineNumbers,
  filterAndTruncateDiff,
} from "./diff.mjs";
import {
  buildReviewBody,
  buildSystemPrompt,
  buildUserPrompt,
  parseLLMReview,
  resolveReviewVerdict,
  validateComments,
} from "./review.mjs";

function readIntegerEnv(name, fallback, minimum) {
  const rawValue = process.env[name]?.trim();
  if (!rawValue || !/^\d+$/.test(rawValue)) return fallback;

  const value = Number(rawValue);
  return Number.isSafeInteger(value) && value >= minimum ? value : fallback;
}

/**
 * Parse CLI arguments for `--local [path]` (supports file path or `-` for stdin).
 */
function parseArgs(argv) {
  const args = argv.slice(2);
  const localIdx = args.indexOf("--local");
  if (localIdx !== -1) {
    const nextArg = args[localIdx + 1];
    const localPath = nextArg && !nextArg.startsWith("--") ? nextArg : "-";
    return { isLocal: true, localPath };
  }
  return { isLocal: false, localPath: null };
}

function sanitizeErrorMessage(error, secrets) {
  let message = error instanceof Error ? error.message : String(error);
  for (const secret of secrets) {
    if (secret) message = message.replaceAll(secret, "[redacted]");
  }

  // Escape workflow command data so errors cannot inject additional log commands.
  return message
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A");
}

async function main() {
  const { isLocal, localPath } = parseArgs(process.argv);

  const github = {
    repo: process.env.GITHUB_REPOSITORY,
    prNumber: process.env.PR_NUMBER,
    token: process.env.GITHUB_TOKEN,
    commitId: process.env.PR_HEAD_SHA,
  };
  const botName = process.env.BOT_NAME?.trim() || "🤖 AI Tech Lead Review";
  const model = process.env.LLM_MODEL || "google/gemini-4-argon";
  const llmApiKey =
    process.env.LLM_API_KEY || process.env.OPENROUTER_API_KEY || process.env.OPENAI_API_KEY;
  const maxDiffChars = readIntegerEnv("MAX_DIFF_CHARS", 30_000, 1);
  const maxInlineComments = readIntegerEnv("MAX_INLINE_COMMENTS", 5, 0);

  try {
    const rawDiff = await getRawDiff({ isLocal, localPath, github });
    const { diff, truncated, skippedFiles } = filterAndTruncateDiff(
      rawDiff,
      maxDiffChars,
    );

    if (!diff.trim()) {
      console.log(
        "No reviewable diff content found after filtering. Skipping AI review.",
      );
      return;
    }

    if (!isLocal && await hasExistingReviewForCommit(github, botName)) {
      console.log("An AI PR review already exists for this commit. Skipping AI review.");
      return;
    }

    const { annotatedDiff, validLines } = annotateDiffWithLineNumbers(diff);
    const adrContext = await loadReviewContext(
      process.env.REVIEW_CONTEXT_DIR || ".github/review-context",
    );
    const systemPrompt = buildSystemPrompt(adrContext, maxInlineComments);
    const userPrompt = buildUserPrompt({
      prTitle: process.env.PR_TITLE,
      prBody: process.env.PR_BODY,
      annotatedDiff,
    });

    const { content, usage } = await callLLM({
      systemPrompt,
      userPrompt,
      apiKey: llmApiKey,
      baseUrl:
        process.env.LLM_BASE_URL ||
        process.env.OPENROUTER_BASE_URL ||
        "https://openrouter.ai/api/v1",
      model,
      reasoningEffort: process.env.REASONING_EFFORT,
    });
    const { verdict, summary, comments } = parseLLMReview(
      content,
      maxInlineComments,
    );
    const { validInlineComments, fallbackNotes } = validateComments(
      comments,
      validLines,
    );

    const reviewBody = buildReviewBody({
      botName,
      model,
      maxDiffChars,
      verdict: resolveReviewVerdict(verdict, truncated),
      summary,
      fallbackNotes,
      truncated,
      skippedFiles,
      usage,
    });

    if (isLocal) {
      console.log(reviewBody);
      if (validInlineComments.length > 0) {
        console.log("");
        for (const comment of validInlineComments) {
          console.log(`[${comment.path}:${comment.line}] ${comment.body}`);
        }
      }
    } else {
      await postPRReview({
        github,
        body: reviewBody,
        comments: validInlineComments,
      });
    }
  } catch (error) {
    const message = sanitizeErrorMessage(error, [github.token, llmApiKey]);
    if (!isLocal && process.env.FAIL_ON_ERROR !== "true") {
      console.log(`::warning::AI PR Review skipped due to error: ${message}`);
      process.exitCode = 0;
      return;
    }
    console.error(`AI PR review failed: ${message}`);
    process.exitCode = 1;
  }
}
main();
