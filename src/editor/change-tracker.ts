import type { DiffHunk, FileChangeSummary } from "../types";
import { computeDiffHunks } from "./diff-engine";

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

function hunksOverlap(a: DiffHunk, b: DiffHunk): boolean {
  if (a.id === b.id) {
    return true;
  }
  const aEmpty = a.from === a.to;
  const bEmpty = b.from === b.to;

  if (aEmpty && bEmpty) {
    return a.from === b.from;
  }
  if (aEmpty) {
    return a.from > b.from && a.from < b.to;
  }
  if (bEmpty) {
    return b.from > a.from && b.from < a.to;
  }
  return a.from < b.to && b.from < a.to;
}

function compareHunks(a: DiffHunk, b: DiffHunk): number {
  if (a.from !== b.from) {
    return a.from - b.from;
  }
  if (a.to !== b.to) {
    return a.to - b.to;
  }
  return a.createdAt - b.createdAt;
}

function areHunkArraysEqual(a: DiffHunk[], b: DiffHunk[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (
      left.id !== right.id ||
      left.filePath !== right.filePath ||
      left.mode !== right.mode ||
      left.from !== right.from ||
      left.to !== right.to ||
      left.originalText !== right.originalText ||
      left.newText !== right.newText ||
      left.label !== right.label
    ) {
      return false;
    }
  }
  return true;
}

function cloneSummary(summary: FileChangeSummary): FileChangeSummary {
  return {
    ...summary,
    hunks: summary.hunks.map((hunk) => ({ ...hunk })),
  };
}

/**
 * Reactive cross-file store managing pending Track Changes (`DiffHunk[]`)
 * and vault file snapshots for Full Agent Mode and Plan Undo.
 */
export class ChangeTracker {
  private readonly summaries = new Map<string, FileChangeSummary>();
  private readonly listeners = new Set<() => void>();

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of Array.from(this.listeners)) {
      listener();
    }
  }

  getHunksForFile(filePath: string): DiffHunk[] {
    const summary = this.summaries.get(filePath);
    if (!summary) {
      return [];
    }
    return summary.hunks.map((hunk) => ({ ...hunk }));
  }

  getFileSummary(filePath: string): FileChangeSummary | undefined {
    const summary = this.summaries.get(filePath);
    return summary ? cloneSummary(summary) : undefined;
  }

  getAllFileSummaries(): FileChangeSummary[] {
    return Array.from(this.summaries.values())
      .map(cloneSummary)
      .sort((a, b) => b.timestamp - a.timestamp);
  }

  getTotalPendingHunkCount(): number {
    let total = 0;
    for (const summary of this.summaries.values()) {
      total += summary.hunks.length;
    }
    return total;
  }

  /**
   * Appends or replaces preview hunks for `filePath`, keeping any existing
   * non-overlapping hunks intact, and notifies listeners.
   */
  setPreviewHunks(filePath: string, hunks: DiffHunk[]): void {
    if (hunks.length === 0) {
      return;
    }

    const incoming = hunks.map((hunk) => ({
      ...hunk,
      filePath,
    }));

    const existing = this.summaries.get(filePath);
    const preserved = existing
      ? existing.hunks.filter(
          (current) => !incoming.some((next) => hunksOverlap(current, next))
        )
      : [];

    const merged = [...preserved, ...incoming].sort(compareHunks);

    if (existing) {
      this.summaries.set(filePath, {
        ...existing,
        hunks: merged,
        timestamp: Date.now(),
      });
    } else {
      this.summaries.set(filePath, {
        filePath,
        kind: "modified",
        hunks: merged,
        timestamp: Date.now(),
      });
    }

    this.notify();
  }

  removeHunk(filePath: string, hunkId: string): DiffHunk | undefined {
    const summary = this.summaries.get(filePath);
    if (!summary) {
      return undefined;
    }

    const index = summary.hunks.findIndex((hunk) => hunk.id === hunkId);
    if (index === -1) {
      return undefined;
    }

    const [removed] = summary.hunks.splice(index, 1);
    if (summary.hunks.length === 0 && summary.kind === "modified") {
      this.summaries.delete(filePath);
    } else {
      summary.timestamp = Date.now();
    }

    this.notify();
    return { ...removed };
  }

  clearFile(filePath: string): void {
    if (this.summaries.delete(filePath)) {
      this.notify();
    }
  }

  clearAll(): void {
    if (this.summaries.size === 0) {
      return;
    }
    this.summaries.clear();
    this.notify();
  }

  /**
   * Updates stored hunk positions for a file (e.g. after CodeMirror 6 maps
   * positions across unrelated user edits). Avoids notifying if nothing changed.
   */
  updateFileHunks(filePath: string, hunks: DiffHunk[]): void {
    const existing = this.summaries.get(filePath);
    const normalized = hunks
      .map((hunk) => ({ ...hunk, filePath }))
      .sort(compareHunks);

    if (!existing) {
      if (normalized.length === 0) {
        return;
      }
      this.summaries.set(filePath, {
        filePath,
        kind: "modified",
        hunks: normalized,
        timestamp: Date.now(),
      });
      this.notify();
      return;
    }

    if (areHunkArraysEqual(existing.hunks, normalized)) {
      return;
    }

    if (normalized.length === 0 && existing.kind === "modified") {
      this.summaries.delete(filePath);
    } else {
      existing.hunks = normalized;
    }

    this.notify();
  }

  /**
   * Computes `mode: "applied"` hunks for an already-written file change, stores the
   * `FileChangeSummary`, notifies listeners, and returns the created hunks.
   */
  recordAppliedFileDiff(
    filePath: string,
    beforeContent: string,
    afterContent: string,
    label?: string
  ): DiffHunk[] {
    const normalizedBefore = normalizeLineEndings(beforeContent);
    const normalizedAfter = normalizeLineEndings(afterContent);
    const existing = this.summaries.get(filePath);

    const preservedKind: FileChangeSummary["kind"] =
      existing && (existing.kind === "created" || existing.kind === "moved")
        ? existing.kind
        : "modified";

    const effectiveBefore =
      preservedKind === "created"
        ? ""
        : existing?.beforeContent !== undefined
          ? normalizeLineEndings(existing.beforeContent)
          : normalizedBefore;

    const hunks =
      preservedKind === "created" && normalizedAfter.length === 0
        ? []
        : computeDiffHunks({
            filePath,
            originalText: effectiveBefore,
            newText: normalizedAfter,
            baseOffset: 0,
            mode: "applied",
            label:
              preservedKind === "created"
                ? (label ?? existing?.hunks[0]?.label ?? "Created file")
                : label,
          });

    if (hunks.length === 0 && preservedKind === "modified") {
      if (existing && existing.beforeContent !== undefined) {
        this.summaries.delete(filePath);
        this.notify();
      }
      return [];
    }

    this.summaries.set(filePath, {
      filePath,
      kind: preservedKind,
      ...(existing?.oldPath !== undefined ? { oldPath: existing.oldPath } : {}),
      beforeContent: effectiveBefore,
      afterContent: normalizedAfter,
      hunks,
      timestamp: Date.now(),
    });

    this.notify();
    return hunks.map((hunk) => ({ ...hunk }));
  }

  recordCreatedFile(filePath: string, content: string): void {
    const normalizedContent = normalizeLineEndings(content);
    const hunks =
      normalizedContent.length > 0
        ? computeDiffHunks({
            filePath,
            originalText: "",
            newText: normalizedContent,
            baseOffset: 0,
            mode: "applied",
            label: "Created file",
          })
        : [];

    this.summaries.set(filePath, {
      filePath,
      kind: "created",
      beforeContent: "",
      afterContent: normalizedContent,
      hunks,
      timestamp: Date.now(),
    });

    this.notify();
  }

  recordMovedFile(oldPath: string, newPath: string): void {
    const existing = this.summaries.get(oldPath);
    const relocatedHunks = existing
      ? existing.hunks.map((hunk) => ({ ...hunk, filePath: newPath }))
      : [];
    const earliestOldPath = existing?.oldPath ?? oldPath;

    if (existing) {
      this.summaries.delete(oldPath);
    }

    this.summaries.set(newPath, {
      filePath: newPath,
      kind: "moved",
      oldPath: earliestOldPath,
      beforeContent: existing?.beforeContent,
      afterContent: existing?.afterContent,
      hunks: relocatedHunks,
      timestamp: Date.now(),
    });

    this.notify();
  }

  /**
   * Relocates an existing summary and updates every hunk's `filePath` when
   * Obsidian renames a file externally, preserving `kind` and `oldPath`.
   */
  relocateFile(oldPath: string, newPath: string): void {
    if (oldPath === newPath) {
      return;
    }
    const existing = this.summaries.get(oldPath);
    if (!existing) {
      return;
    }

    this.summaries.delete(oldPath);
    this.summaries.set(newPath, {
      ...existing,
      filePath: newPath,
      hunks: existing.hunks.map((hunk) => ({ ...hunk, filePath: newPath })),
    });

    this.notify();
  }

  snapshotMarkdownFiles(
    files: Array<{ path: string; content: string }>
  ): Map<string, string> {
    const snapshot = new Map<string, string>();
    for (const file of files) {
      snapshot.set(file.path, file.content);
    }
    return snapshot;
  }

  /**
   * Compares a pre-run vault snapshot against post-run file contents, automatically
   * detecting modified, created, and deleted files and registering `mode: "applied"`
   * Track Changes hunks for every modified/created file.
   */
  diffAgainstSnapshot(
    beforeSnapshot: Map<string, string>,
    afterFiles: Array<{ path: string; content: string }>,
    label?: string
  ): FileChangeSummary[] {
    const afterMap = new Map<string, string>();
    for (const file of afterFiles) {
      afterMap.set(file.path, normalizeLineEndings(file.content));
    }

    const timestamp = Date.now();
    const detected: FileChangeSummary[] = [];
    let mutated = false;

    for (const [filePath, afterContent] of afterMap.entries()) {
      const rawBeforeContent = beforeSnapshot.get(filePath);
      const existing = this.summaries.get(filePath);

      if (rawBeforeContent === undefined) {
        const preservedKind: FileChangeSummary["kind"] =
          existing?.kind === "moved"
            ? "moved"
            : existing?.kind === "deleted" && existing.beforeContent !== undefined
              ? "modified"
              : "created";
        const effectiveBefore =
          preservedKind === "created"
            ? ""
            : existing?.beforeContent !== undefined
              ? normalizeLineEndings(existing.beforeContent)
              : "";

        const hunks =
          preservedKind === "created" && afterContent.length === 0
            ? []
            : computeDiffHunks({
                filePath,
                originalText: effectiveBefore,
                newText: afterContent,
                baseOffset: 0,
                mode: "applied",
                label:
                  preservedKind === "created"
                    ? (label ?? "Created file")
                    : label,
              });

        const summary: FileChangeSummary = {
          filePath,
          kind: preservedKind,
          ...(existing?.oldPath !== undefined ? { oldPath: existing.oldPath } : {}),
          beforeContent: effectiveBefore,
          afterContent,
          hunks,
          timestamp,
        };
        this.summaries.set(filePath, summary);
        detected.push(cloneSummary(summary));
        mutated = true;
        continue;
      }

      const snapshotBefore = normalizeLineEndings(rawBeforeContent);
      if (snapshotBefore !== afterContent) {
        const preservedKind: FileChangeSummary["kind"] =
          existing && (existing.kind === "created" || existing.kind === "moved")
            ? existing.kind
            : "modified";
        const effectiveBefore =
          preservedKind === "created"
            ? ""
            : existing?.beforeContent !== undefined
              ? normalizeLineEndings(existing.beforeContent)
              : snapshotBefore;

        const hunks =
          preservedKind === "created" && afterContent.length === 0
            ? []
            : computeDiffHunks({
                filePath,
                originalText: effectiveBefore,
                newText: afterContent,
                baseOffset: 0,
                mode: "applied",
                label:
                  preservedKind === "created"
                    ? (label ?? existing?.hunks[0]?.label ?? "Created file")
                    : label,
              });

        if (hunks.length > 0 || preservedKind !== "modified") {
          const summary: FileChangeSummary = {
            filePath,
            kind: preservedKind,
            ...(existing?.oldPath !== undefined ? { oldPath: existing.oldPath } : {}),
            beforeContent: effectiveBefore,
            afterContent,
            hunks,
            timestamp,
          };
          this.summaries.set(filePath, summary);
          detected.push(cloneSummary(summary));
          mutated = true;
        } else if (existing && existing.beforeContent !== undefined) {
          this.summaries.delete(filePath);
          mutated = true;
        }
      }
    }

    for (const [filePath, rawBeforeContent] of beforeSnapshot.entries()) {
      if (!afterMap.has(filePath)) {
        const snapshotBefore = normalizeLineEndings(rawBeforeContent);
        const existing = this.summaries.get(filePath);
        const effectiveBefore =
          existing &&
          existing.kind !== "created" &&
          existing.beforeContent !== undefined
            ? normalizeLineEndings(existing.beforeContent)
            : snapshotBefore;

        const summary: FileChangeSummary = {
          filePath,
          kind: "deleted",
          ...(existing?.oldPath !== undefined ? { oldPath: existing.oldPath } : {}),
          beforeContent: effectiveBefore,
          afterContent: undefined,
          hunks: [],
          timestamp,
        };
        this.summaries.set(filePath, summary);
        detected.push(cloneSummary(summary));
        mutated = true;
      }
    }

    if (mutated) {
      this.notify();
    }

    return detected;
  }
}
