import { diffLines, diffWordsWithSpace } from "diff";
import type { DiffHunk, HunkMode, WordDiffSpan } from "../types";

export interface ComputeDiffHunksOptions {
  filePath: string;
  originalText: string;
  newText: string;
  baseOffset: number;
  mode: HunkMode;
  label?: string;
}

export interface HunkStats {
  addedLines: number;
  removedLines: number;
  count: number;
}

interface IndexedDiffChunk {
  type: "equal" | "add" | "del";
  value: string;
  origFrom: number;
  origTo: number;
  newFrom: number;
  newTo: number;
}

interface PendingHunkAccumulator {
  origFrom: number;
  origTo: number;
  newFrom: number;
  newTo: number;
  origParts: string[];
  newParts: string[];
}

let hunkCounter = 0;

function generateHunkId(createdAt: number): string {
  hunkCounter += 1;
  return `hunk-${createdAt.toString(36)}-${hunkCounter.toString(36)}`;
}

/**
 * Returns true if an equal chunk consists of at most 1 empty or whitespace-only line
 * (e.g. "", "\n", "\r\n", "  \n"). Merging such tiny gaps prevents a single coherent
 * paragraph edit from being shattered into multiple micro-hunks.
 */
function isTinyWhitespaceGap(value: string): boolean {
  return /^[ \t]*\r?\n?$/.test(value);
}

function countTextLines(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  const normalized = text.endsWith("\n") ? text.slice(0, -1) : text;
  if (normalized.length === 0) {
    return 1;
  }
  return normalized.split("\n").length;
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

/**
 * Computes coherent, reviewable diff hunks between `originalText` and `newText`.
 *
 * - For `mode === "preview"`: `from`/`to` are offsets in `originalText` shifted by `baseOffset`.
 * - For `mode === "applied"`: `from`/`to` are offsets in `newText` shifted by `baseOffset`,
 *   because `newText` is already present in the document.
 */
export function computeDiffHunks(options: ComputeDiffHunksOptions): DiffHunk[] {
  const { filePath, baseOffset, mode, label } = options;
  const originalText = normalizeLineEndings(options.originalText);
  const newText = normalizeLineEndings(options.newText);

  if (originalText === newText) {
    return [];
  }

  const createdAt = Date.now();

  // Pure insertion (e.g. Write Next Section or newly populated file).
  if (originalText === "") {
    return [
      {
        id: generateHunkId(createdAt),
        filePath,
        mode,
        from: baseOffset,
        to: mode === "applied" ? baseOffset + newText.length : baseOffset,
        originalText: "",
        newText,
        label,
        createdAt,
      },
    ];
  }

  const rawChanges = diffLines(originalText, newText);
  const chunks: IndexedDiffChunk[] = [];

  let origPos = 0;
  let newPos = 0;

  for (const change of rawChanges) {
    const value = change.value;
    if (value.length === 0) {
      continue;
    }

    if (change.added) {
      chunks.push({
        type: "add",
        value,
        origFrom: origPos,
        origTo: origPos,
        newFrom: newPos,
        newTo: newPos + value.length,
      });
      newPos += value.length;
    } else if (change.removed) {
      chunks.push({
        type: "del",
        value,
        origFrom: origPos,
        origTo: origPos + value.length,
        newFrom: newPos,
        newTo: newPos,
      });
      origPos += value.length;
    } else {
      chunks.push({
        type: "equal",
        value,
        origFrom: origPos,
        origTo: origPos + value.length,
        newFrom: newPos,
        newTo: newPos + value.length,
      });
      origPos += value.length;
      newPos += value.length;
    }
  }

  const hunks: DiffHunk[] = [];
  let active: PendingHunkAccumulator | null = null;
  let pendingGap: IndexedDiffChunk | null = null;

  const flushActive = (): void => {
    if (!active) {
      return;
    }
    const hunkOriginal = active.origParts.join("");
    const hunkNew = active.newParts.join("");
    if (hunkOriginal !== hunkNew) {
      const from =
        mode === "preview"
          ? baseOffset + active.origFrom
          : baseOffset + active.newFrom;
      const to =
        mode === "preview"
          ? baseOffset + active.origTo
          : baseOffset + active.newTo;

      hunks.push({
        id: generateHunkId(createdAt),
        filePath,
        mode,
        from,
        to,
        originalText: hunkOriginal,
        newText: hunkNew,
        label,
        createdAt,
      });
    }
    active = null;
    pendingGap = null;
  };

  for (const chunk of chunks) {
    if (chunk.type === "equal") {
      if (active) {
        if (!pendingGap && isTinyWhitespaceGap(chunk.value)) {
          pendingGap = chunk;
        } else {
          flushActive();
        }
      }
      continue;
    }

    if (!active) {
      active = {
        origFrom: chunk.origFrom,
        origTo: chunk.origTo,
        newFrom: chunk.newFrom,
        newTo: chunk.newTo,
        origParts: chunk.type === "del" ? [chunk.value] : [],
        newParts: chunk.type === "add" ? [chunk.value] : [],
      };
      continue;
    }

    if (pendingGap) {
      active.origParts.push(pendingGap.value);
      active.newParts.push(pendingGap.value);
      active.origTo = pendingGap.origTo;
      active.newTo = pendingGap.newTo;
      pendingGap = null;
    }

    if (chunk.type === "del") {
      active.origParts.push(chunk.value);
    } else {
      active.newParts.push(chunk.value);
    }
    active.origTo = chunk.origTo;
    active.newTo = chunk.newTo;
  }

  flushActive();

  return hunks;
}

/**
 * Computes word-level diff spans (preserving whitespace) for fine-grained inline red/green rendering.
 */
export function computeWordDiffSpans(
  originalText: string,
  newText: string
): WordDiffSpan[] {
  if (originalText.length === 0 && newText.length === 0) {
    return [];
  }

  const changes = diffWordsWithSpace(originalText, newText);
  const spans: WordDiffSpan[] = [];

  for (const change of changes) {
    if (change.value.length === 0) {
      continue;
    }
    spans.push({
      type: change.added ? "add" : change.removed ? "del" : "equal",
      value: change.value,
    });
  }

  return spans;
}

/**
 * Summarizes added lines, removed lines, and hunk count across a list of hunks.
 */
export function summarizeHunkStats(hunks: DiffHunk[]): HunkStats {
  let addedLines = 0;
  let removedLines = 0;

  for (const hunk of hunks) {
    if (hunk.originalText === "" && hunk.newText !== "") {
      addedLines += countTextLines(hunk.newText);
      continue;
    }
    if (hunk.newText === "" && hunk.originalText !== "") {
      removedLines += countTextLines(hunk.originalText);
      continue;
    }

    const lineChanges = diffLines(hunk.originalText, hunk.newText);
    for (const change of lineChanges) {
      const lineCount = change.count ?? countTextLines(change.value);
      if (change.added) {
        addedLines += lineCount;
      } else if (change.removed) {
        removedLines += lineCount;
      }
    }
  }

  return {
    addedLines,
    removedLines,
    count: hunks.length,
  };
}
