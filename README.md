# AI PR Reviewer

A dependency-free Composite GitHub Action that reviews pull request diffs against your team's architecture decisions. It uses native Node.js 20+ APIs to call an OpenAI-compatible chat completions endpoint and posts a GitHub review with a summary and line-specific comments. Reviews are advisory. The footer shows the model, token count, and provider-reported cost when available.

## Quick Start

Add your provider key as the `LLM_API_KEY` Actions secret. Save this workflow as `.github/workflows/ai-pr-review.yml`.

```yaml
name: AI PR Review

on:
  pull_request:
    types: [opened, synchronize, reopened]

concurrency:
  group: ai-pr-review-${{ github.event.pull_request.number }}
  cancel-in-progress: true

permissions:
  contents: read
  pull-requests: write

jobs:
  review:
    if: github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v4
        with:
          ref: ${{ github.base_ref }}
          persist-credentials: false

      - uses: Falusvampen/ai-pr-reviewer@v1
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
          llm-api-key: ${{ secrets.LLM_API_KEY }}
```

The base branch supplies the trusted review context. GitHub's API supplies the diff. This example runs on same-repository PRs because standard fork-triggered runs restrict secrets and write access. Self-hosted runners need Node.js 20 or newer and Bash on `PATH`. [GitHub pull request events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request)

The workflow cancels stale runs when new commits arrive. Before calling the model, the action also checks for an existing review with the configured bot heading on the same commit.

## Custom Bot Name & Logo

Use `bot-name` to set the review heading. For a branded review author, register a GitHub App with your organization's name and logo, disable webhooks, grant **Pull requests: Read and write**, and install it on the repository. Save its App ID as `REVIEW_APP_ID` and private key as the `REVIEW_APP_PRIVATE_KEY` secret. GitHub Actions creates the installation token on the runner without a hosted server. [GitHub App branding](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/creating-a-custom-badge-for-your-github-app) · [Installation token action](https://github.com/actions/create-github-app-token/tree/v1)

Keep the checkout step and replace the reviewer step with these two steps. The workflow's own token only needs `contents: read` for checkout when the App token posts the review.

```yaml
- uses: actions/create-github-app-token@v1
  id: review-app
  with:
    app-id: ${{ vars.REVIEW_APP_ID }}
    private-key: ${{ secrets.REVIEW_APP_PRIVATE_KEY }}

- uses: Falusvampen/ai-pr-reviewer@v1
  with:
    github-token: ${{ steps.review-app.outputs.token }}
    llm-api-key: ${{ secrets.LLM_API_KEY }}
    bot-name: '🛡️ Acme Engineering Review'
```

## Architecture & ADR Context

Commit Markdown files such as `.github/review-context/adr-001-api-boundaries.md` to the base branch. Write concrete rules the reviewer can check against a diff. The action reads the directory's `.md` files in filename order with an 8,000-character context budget and asks the model to cite relevant rules by filename, for example `[Policy: adr-001-api-boundaries.md]`. Set `review-context-dir` to use a different directory.

The reviewer skips common lockfiles, build output under `dist/` and `build/`, binary patches, minified JavaScript and CSS, source maps, SVGs, snapshots, and `*.generated.*` files. It removes Git index and mode headers before truncating the diff and adding line numbers.

## Inputs Reference Table

| Name | Required | Default | Description |
| --- | --- | --- | --- |
| `github-token` | Yes | — | GitHub token with pull request write access. |
| `llm-api-key` | Yes | — | API key for the configured LLM endpoint. |
| `llm-base-url` | No | `https://openrouter.ai/api/v1` | OpenAI-compatible API base URL. |
| `llm-model` | No | `google/gemini-4-argon` | Model identifier understood by the provider. |
| `reasoning-effort` | No | Empty | Optional reasoning effort for supported models. Accepts `low`, `medium`, `high`, or `minimal`. Leave empty for the model default. |
| `review-context-dir` | No | `.github/review-context` | Markdown context directory relative to the workspace. |
| `bot-name` | No | `🤖 AI Tech Lead Review` | Review heading. |
| `max-diff-chars` | No | `30000` | Positive integer character budget before line annotation. |
| `max-inline-comments` | No | `5` | Nonnegative integer comment limit. Use `0` to disable inline comments. |
| `fail-on-error` | No | `false` | Use `true` to fail the workflow job if the review encounters an error. By default, the action emits a warning and exits successfully. |

## Security & Enterprise Usage

Bring your own key and run the action on a GitHub-hosted or self-hosted runner. The runner uses credentials to authenticate directly to GitHub and your configured LLM endpoint. The LLM endpoint receives the filtered diff, PR title and description, and any ADR context. Use an approved endpoint for your source code and policies. The endpoint must accept the `usage` request field. [OpenRouter usage accounting](https://openrouter.ai/support)

Pin the reviewer and other workflow actions to full commit SHAs in production. Keep write access scoped to pull requests and keep base-branch checkout when running with credentials. [GitHub Actions secure use](https://docs.github.com/en/actions/reference/security/secure-use)

## Local Testing

Set `LLM_API_KEY` in your shell. Local mode prints the review without calling GitHub. It accepts a file path or `-` for standard input.

```bash
node src/ai-review.mjs --local changes.diff
git diff HEAD | node src/ai-review.mjs --local -
```

[MIT License](LICENSE)
