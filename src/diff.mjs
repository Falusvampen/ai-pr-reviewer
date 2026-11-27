const IGNORED_PATTERNS = [
  /(^|\/)package-lock\.json$/,
  /(^|\/)yarn\.lock$/,
  /(^|\/)pnpm-lock\.yaml$/,
  /^dist\//,
  /\/dist\//,
  /^build\//,
  /\/build\//,
  /\.min\.(?:js|css)$/,
  /\.(?:map|svg|snap)$/,
  /\.generated\.[^/]*$/,
];

const NOISY_GIT_METADATA =
  /^(?:index [0-9a-f]+\.\.[0-9a-f]+[^\r\n]*|(?:old mode|new mode|deleted file mode|new file mode) \d+)\r?(?:\n|$)/gm;

/**
 * Filter noisy files and Git header lines, then truncate safely at maxDiffChars.
 */
export function filterAndTruncateDiff(rawDiff, maxDiffChars) {
  if (!rawDiff || !rawDiff.trim()) {
    return { diff: "", truncated: false, skippedFiles: [] };
  }

  const fileBlocks = rawDiff.split(/(?=^diff --git )/m);
  const keptBlocks = [];
  const skippedFiles = [];

  for (const block of fileBlocks) {
    if (!block.trim()) continue;

    const headerMatch = block.match(/^diff --git a\/(.+?) b\/(.+?)$/m);
    const filePath = headerMatch ? headerMatch[2].trim() : "";

    const isBinary =
      /^Binary files .+ differ$/m.test(block) ||
      /^GIT binary patch$/m.test(block);
    const isIgnoredPath =
      filePath && IGNORED_PATTERNS.some((re) => re.test(filePath));

    if (isBinary || isIgnoredPath) {
      if (filePath) skippedFiles.push(filePath);
      continue;
    }

    const firstHunk = block.search(/^@@ /m);
    const headerEnd = firstHunk === -1 ? block.length : firstHunk;
    const header = block.slice(0, headerEnd).replace(NOISY_GIT_METADATA, "");
    keptBlocks.push(header + block.slice(headerEnd));
  }

  const combined = keptBlocks.join("");
  if (combined.length <= maxDiffChars) {
    return { diff: combined, truncated: false, skippedFiles };
  }

  const slice = combined.slice(0, maxDiffChars);
  const lastNewline = slice.lastIndexOf("\n");
  const safeDiff = lastNewline > 0 ? slice.slice(0, lastNewline) : slice;

  return {
    diff: `${safeDiff}\n\n... [Diff truncated at ${maxDiffChars} characters]`,
    truncated: true,
    skippedFiles,
  };
}

/**
 * Annotate unified diff hunks with RIGHT-side (new-file) line numbers (`L<lineNumber>: `)
 * for added (`+`) and context (` `) lines, and record valid commentable lines per file.
 */
export function annotateDiffWithLineNumbers(diff) {
  const validLines = new Map();
  if (!diff || !diff.trim()) {
    return { annotatedDiff: "", validLines };
  }

  const lines = diff.split("\n");
  const annotatedLines = [];
  let currentFile = null;
  let currentNewLine = null;

  for (const line of lines) {
    const gitHeaderMatch = line.match(/^diff --git a\/(.+?) b\/(.+?)\r?$/);
    if (gitHeaderMatch) {
      currentFile = gitHeaderMatch[2].trim();
      currentNewLine = null;
      if (!validLines.has(currentFile)) {
        validLines.set(currentFile, new Set());
      }
      annotatedLines.push(line);
      continue;
    }

    if (currentNewLine === null) {
      const plusHeaderMatch = line.match(/^\+\+\+ b\/(.+?)\r?$/);
      if (plusHeaderMatch) {
        currentFile = plusHeaderMatch[1].trim();
        currentNewLine = null;
        if (!validLines.has(currentFile)) {
          validLines.set(currentFile, new Set());
        }
        annotatedLines.push(line);
        continue;
      }
    }

    const hunkMatch = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunkMatch) {
      currentNewLine = Number.parseInt(hunkMatch[1], 10);
      annotatedLines.push(line);
      continue;
    }

    if (currentFile && currentNewLine !== null) {
      if (line.startsWith("+")) {
        annotatedLines.push(`L${currentNewLine}: ${line}`);
        validLines.get(currentFile).add(currentNewLine);
        currentNewLine += 1;
        continue;
      }

      if (line.startsWith(" ")) {
        annotatedLines.push(`L${currentNewLine}: ${line}`);
        validLines.get(currentFile).add(currentNewLine);
        currentNewLine += 1;
        continue;
      }

      if (line.startsWith("-")) {
        annotatedLines.push(line);
        continue;
      }

      if (line.startsWith("\\")) {
        annotatedLines.push(line);
        continue;
      }

      // Any non-hunk line (e.g. truncation notice) resets hunk state
      currentNewLine = null;
    }

    annotatedLines.push(line);
  }

  return {
    annotatedDiff: annotatedLines.join("\n"),
    validLines,
  };
}
