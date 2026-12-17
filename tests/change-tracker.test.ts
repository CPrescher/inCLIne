import { describe, expect, it, vi } from "vitest";
import { ChangeTracker } from "../src/editor/change-tracker";
import type { DiffHunk } from "../src/types";

function makeHunk(overrides: Partial<DiffHunk> & { id: string }): DiffHunk {
  return {
    filePath: "Note.md",
    mode: "preview",
    from: 0,
    to: 10,
    originalText: "old text..",
    newText: "new text..",
    createdAt: 1000,
    ...overrides,
  };
}

describe("ChangeTracker", () => {
  it("registers preview hunks, merges non-overlapping ranges sorted by offset, and replaces overlapping ranges", () => {
    const tracker = new ChangeTracker();
    const listener = vi.fn();
    const unsubscribe = tracker.subscribe(listener);

    // Empty input should be a no-op
    tracker.setPreviewHunks("Note.md", []);
    expect(listener).not.toHaveBeenCalled();

    const h1 = makeHunk({ id: "h1", from: 20, to: 30 });
    const h2 = makeHunk({ id: "h2", from: 0, to: 10 });
    tracker.setPreviewHunks("Note.md", [h1, h2]);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(tracker.getHunksForFile("Note.md").map((h) => h.id)).toEqual(["h2", "h1"]);

    // Non-overlapping hunk at 40..50 merges cleanly
    const h3 = makeHunk({ id: "h3", from: 40, to: 50 });
    tracker.setPreviewHunks("Note.md", [h3]);
    expect(tracker.getHunksForFile("Note.md").map((h) => h.id)).toEqual([
      "h2",
      "h1",
      "h3",
    ]);

    // Overlapping hunk at 25..45 replaces both h1 (20..30) and h3 (40..50), keeping h2 (0..10)
    const h4 = makeHunk({ id: "h4", from: 25, to: 45 });
    tracker.setPreviewHunks("Note.md", [h4]);
    expect(tracker.getHunksForFile("Note.md").map((h) => h.id)).toEqual(["h2", "h4"]);

    // Point insertion overlapping inside h2 (from=5, to=5) replaces h2
    const h5 = makeHunk({ id: "h5", from: 5, to: 5, originalText: "", newText: "ins" });
    tracker.setPreviewHunks("Note.md", [h5]);
    expect(tracker.getHunksForFile("Note.md").map((h) => h.id)).toEqual(["h5", "h4"]);

    expect(tracker.getTotalPendingHunkCount()).toBe(2);

    unsubscribe();
    tracker.setPreviewHunks("Other.md", [makeHunk({ id: "h6", filePath: "Other.md" })]);
    expect(listener).toHaveBeenCalledTimes(4); // Not notified after unsubscribe
  });

  it("removes individual hunks, deletes summary when last hunk is removed, and handles clearFile/clearAll", () => {
    const tracker = new ChangeTracker();
    const listener = vi.fn();
    tracker.subscribe(listener);

    tracker.setPreviewHunks("A.md", [
      makeHunk({ id: "a1", filePath: "A.md", from: 0, to: 5 }),
      makeHunk({ id: "a2", filePath: "A.md", from: 10, to: 15 }),
    ]);
    tracker.setPreviewHunks("B.md", [
      makeHunk({ id: "b1", filePath: "B.md", from: 0, to: 5 }),
    ]);
    expect(tracker.getTotalPendingHunkCount()).toBe(3);
    listener.mockClear();

    // Missing file or missing hunk id -> undefined, no notify
    expect(tracker.removeHunk("Missing.md", "a1")).toBeUndefined();
    expect(tracker.removeHunk("A.md", "missing")).toBeUndefined();
    expect(listener).not.toHaveBeenCalled();

    // Remove first hunk from A.md
    const removed = tracker.removeHunk("A.md", "a1");
    expect(removed?.id).toBe("a1");
    expect(tracker.getHunksForFile("A.md").map((h) => h.id)).toEqual(["a2"]);
    expect(listener).toHaveBeenCalledTimes(1);

    // Remove last hunk from A.md -> removes summary entirely
    tracker.removeHunk("A.md", "a2");
    expect(tracker.getFileSummary("A.md")).toBeUndefined();
    expect(tracker.getTotalPendingHunkCount()).toBe(1);

    // clearFile on missing file does not notify; on existing file clears & notifies
    listener.mockClear();
    tracker.clearFile("NonExistent.md");
    expect(listener).not.toHaveBeenCalled();

    tracker.clearFile("B.md");
    expect(tracker.getFileSummary("B.md")).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(1);

    // clearAll on already empty tracker does not notify
    listener.mockClear();
    tracker.clearAll();
    expect(listener).not.toHaveBeenCalled();

    tracker.setPreviewHunks("C.md", [makeHunk({ id: "c1", filePath: "C.md" })]);
    listener.mockClear();
    tracker.clearAll();
    expect(tracker.getAllFileSummaries()).toEqual([]);
    expect(tracker.getTotalPendingHunkCount()).toBe(0);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("updates mapped hunk positions via updateFileHunks without redundant notifications", () => {
    const tracker = new ChangeTracker();
    const listener = vi.fn();
    tracker.subscribe(listener);

    const h1 = makeHunk({ id: "h1", filePath: "Doc.md", from: 10, to: 20 });
    tracker.setPreviewHunks("Doc.md", [h1]);
    listener.mockClear();

    // Identical array -> no notification
    tracker.updateFileHunks("Doc.md", [{ ...h1 }]);
    expect(listener).not.toHaveBeenCalled();

    // Shifted positions -> updates and notifies
    tracker.updateFileHunks("Doc.md", [{ ...h1, from: 15, to: 25 }]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(tracker.getHunksForFile("Doc.md")[0].from).toBe(15);

    // Emptying a modified file summary removes it
    tracker.updateFileHunks("Doc.md", []);
    expect(tracker.getFileSummary("Doc.md")).toBeUndefined();
  });

  it("snapshots markdown files and diffs a Full Agent run (2 modified, 1 created, 1 deleted)", () => {
    const tracker = new ChangeTracker();
    const listener = vi.fn();
    tracker.subscribe(listener);

    const beforeFiles = [
      { path: "Notes/Alpha.md", content: "# Alpha\nOld line\nKeep me\n" },
      { path: "Notes/Beta.md", content: "# Beta\nTask 1\n" },
      { path: "Notes/Unchanged.md", content: "Exact same text\n" },
      { path: "Notes/Obsolete.md", content: "To be deleted\n" },
    ];

    const snapshot = tracker.snapshotMarkdownFiles(beforeFiles);
    expect(snapshot.size).toBe(4);

    const afterFiles = [
      { path: "Notes/Alpha.md", content: "# Alpha\nUpdated line\nKeep me\n" },
      { path: "Notes/Beta.md", content: "# Beta\nTask 1\nTask 2\n" },
      { path: "Notes/Unchanged.md", content: "Exact same text\n" },
      { path: "Notes/NewNote.md", content: "# Brand New\nHello vault!\n" },
    ];

    const detected = tracker.diffAgainstSnapshot(snapshot, afterFiles, "Agent run");
    expect(listener).toHaveBeenCalledTimes(1);
    expect(detected).toHaveLength(4);

    const byPath = new Map(detected.map((s) => [s.filePath, s]));

    // Modified file 1
    const alpha = byPath.get("Notes/Alpha.md");
    expect(alpha?.kind).toBe("modified");
    expect(alpha?.beforeContent).toBe("# Alpha\nOld line\nKeep me\n");
    expect(alpha?.afterContent).toBe("# Alpha\nUpdated line\nKeep me\n");
    expect(alpha?.hunks).toHaveLength(1);
    expect(alpha?.hunks[0].mode).toBe("applied");
    expect(alpha?.hunks[0].label).toBe("Agent run");

    // Modified file 2
    const beta = byPath.get("Notes/Beta.md");
    expect(beta?.kind).toBe("modified");
    expect(beta?.hunks).toHaveLength(1);
    expect(beta?.hunks[0].mode).toBe("applied");
    expect(beta?.hunks[0].originalText).toBe("");
    expect(beta?.hunks[0].newText).toBe("Task 2\n");

    // Created file
    const created = byPath.get("Notes/NewNote.md");
    expect(created?.kind).toBe("created");
    expect(created?.beforeContent).toBe("");
    expect(created?.afterContent).toBe("# Brand New\nHello vault!\n");
    expect(created?.hunks).toHaveLength(1);
    expect(created?.hunks[0].mode).toBe("applied");
    expect(created?.hunks[0].from).toBe(0);
    expect(created?.hunks[0].to).toBe("# Brand New\nHello vault!\n".length);

    // Deleted file
    const deleted = byPath.get("Notes/Obsolete.md");
    expect(deleted?.kind).toBe("deleted");
    expect(deleted?.beforeContent).toBe("To be deleted\n");
    expect(deleted?.afterContent).toBeUndefined();
    expect(deleted?.hunks).toEqual([]);

    // Unchanged file not registered
    expect(tracker.getFileSummary("Notes/Unchanged.md")).toBeUndefined();

    // Total pending hunks across the 2 modified + 1 created files = 3
    expect(tracker.getTotalPendingHunkCount()).toBe(3);
  });

  it("tracks moved files via recordMovedFile and relocates pending hunks", () => {
    const tracker = new ChangeTracker();
    const listener = vi.fn();
    tracker.subscribe(listener);

    tracker.recordAppliedFileDiff(
      "Inbox/Idea.md",
      "# Idea\nDraft",
      "# Idea\nPolished draft",
      "Polish",
    );
    expect(tracker.getTotalPendingHunkCount()).toBe(1);

    tracker.recordMovedFile("Inbox/Idea.md", "Projects/Idea.md");

    expect(tracker.getFileSummary("Inbox/Idea.md")).toBeUndefined();
    const moved = tracker.getFileSummary("Projects/Idea.md");
    expect(moved).toBeDefined();
    expect(moved?.kind).toBe("moved");
    expect(moved?.oldPath).toBe("Inbox/Idea.md");
    expect(moved?.hunks).toHaveLength(1);
    expect(moved?.hunks[0].filePath).toBe("Projects/Idea.md");
    expect(tracker.getTotalPendingHunkCount()).toBe(1);

    // Moving a file with no prior summary still records a moved summary
    tracker.recordMovedFile("Old/Plain.md", "New/Plain.md");
    const plainMoved = tracker.getFileSummary("New/Plain.md");
    expect(plainMoved?.kind).toBe("moved");
    expect(plainMoved?.oldPath).toBe("Old/Plain.md");
    expect(plainMoved?.hunks).toEqual([]);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("defensively clones returned summaries and hunks", () => {
    const tracker = new ChangeTracker();
    tracker.recordCreatedFile("Fresh.md", "Hello");

    const hunks = tracker.getHunksForFile("Fresh.md");
    hunks[0].newText = "MUTATED";
    expect(tracker.getHunksForFile("Fresh.md")[0].newText).toBe("Hello");
  });

  it("preserves earliest baseline across multi-op applied edits, chained moves, and removeHunk on created/moved files", () => {
    const tracker = new ChangeTracker();
    tracker.recordAppliedFileDiff("Note.md", "one", "two", "Op 1");
    tracker.recordAppliedFileDiff("Note.md", "two", "three", "Op 2");
    const summary = tracker.getFileSummary("Note.md");
    expect(summary?.beforeContent).toBe("one");
    expect(summary?.afterContent).toBe("three");
    expect(summary?.hunks[0].originalText).toBe("one");
    expect(summary?.hunks[0].newText).toBe("three");

    tracker.recordMovedFile("Note.md", "Folder/Note.md");
    tracker.recordMovedFile("Folder/Note.md", "Archive/Note.md");
    const moved = tracker.getFileSummary("Archive/Note.md");
    expect(moved?.kind).toBe("moved");
    expect(moved?.oldPath).toBe("Note.md");
    expect(moved?.hunks).toHaveLength(1);

    // Removing the content hunk on a moved file keeps the moved summary intact
    tracker.removeHunk("Archive/Note.md", moved!.hunks[0].id);
    const stillMoved = tracker.getFileSummary("Archive/Note.md");
    expect(stillMoved?.kind).toBe("moved");
    expect(stillMoved?.oldPath).toBe("Note.md");
  });

  it("keeps adjacent zero-width hunks without false overlap", () => {
    const tracker = new ChangeTracker();
    tracker.setPreviewHunks("A.md", [
      {
        id: "del-1",
        filePath: "A.md",
        mode: "applied",
        from: 10,
        to: 10,
        originalText: "deleted",
        newText: "",
        createdAt: 1,
      },
    ]);
    tracker.setPreviewHunks("A.md", [
      {
        id: "rep-1",
        filePath: "A.md",
        mode: "applied",
        from: 10,
        to: 15,
        originalText: "old",
        newText: "hello",
        createdAt: 2,
      },
    ]);
    expect(tracker.getHunksForFile("A.md").map((h) => h.id)).toEqual(["del-1", "rep-1"]);
  });
});
