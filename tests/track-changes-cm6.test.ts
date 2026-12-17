// @vitest-environment node
import { EditorState, Transaction } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import {
  createTrackChangesExtension,
  getStreamingRange,
  setStreamingIndicatorEffect,
  setTrackChangesEffect,
  trackChangesField,
  updateStreamingPreviewEffect,
} from "../src/editor/track-changes-extension";
import type { DiffHunk } from "../src/types";

function makeHunk(overrides: Partial<DiffHunk> = {}): DiffHunk {
  return {
    id: "hunk-1",
    filePath: "note.md",
    mode: "applied",
    from: 0,
    to: 3,
    originalText: "cat",
    newText: "dog",
    label: "Rewrite",
    createdAt: 1,
    ...overrides,
  };
}

describe("track-changes-extension CM6 state", () => {
  it("maps streaming range across concurrent typing without updateStreamingPreviewEffect clobbering it", () => {
    let state = EditorState.create({
      doc: "A cat sleeps",
      extensions: [createTrackChangesExtension({ onAcceptHunk: () => {}, onRejectHunk: () => {} })],
    });

    state = state.update({
      effects: setStreamingIndicatorEffect.of({
        runId: "r1",
        from: 2,
        to: 5,
        label: "Rewrite",
        provider: "agy",
        previewText: "",
      }),
    }).state;

    // User types "My " at the beginning while streaming
    state = state.update({
      changes: { from: 0, to: 0, insert: "My " },
    }).state;

    // Streaming delta arrives
    state = state.update({
      effects: updateStreamingPreviewEffect.of({
        runId: "r1",
        previewText: "dog",
      }),
    }).state;

    const field = state.field(trackChangesField);
    expect(field.streaming?.from).toBe(5);
    expect(field.streaming?.to).toBe(8);
    expect(field.streaming?.previewText).toBe("dog");
    expect(state.doc.sliceString(5, 8)).toBe("cat");
  });

  it("clamps stale hunk positions without throwing RangeError on subsequent typing", () => {
    let state = EditorState.create({
      doc: "short",
      extensions: [createTrackChangesExtension({ onAcceptHunk: () => {}, onRejectHunk: () => {} })],
    });

    state = state.update({
      effects: setTrackChangesEffect.of({
        filePath: "note.md",
        hunks: [makeHunk({ from: 50, to: 80 })],
      }),
    }).state;

    expect(() => {
      state = state.update({
        changes: { from: 0, to: 0, insert: "X" },
      }).state;
    }).not.toThrow();

    const field = state.field(trackChangesField);
    expect(field.hunks[0].from).toBeLessThanOrEqual(state.doc.length);
    expect(field.hunks[0].to).toBeLessThanOrEqual(state.doc.length);
  });

  it("expands applied hunk when user types at the end of green text", () => {
    let state = EditorState.create({
      doc: "Hello world",
      extensions: [createTrackChangesExtension({ onAcceptHunk: () => {}, onRejectHunk: () => {} })],
    });

    state = state.update({
      effects: setTrackChangesEffect.of({
        filePath: "note.md",
        hunks: [makeHunk({ from: 6, to: 11, originalText: "there", newText: "world" })],
      }),
    }).state;

    // User types "!" right at end of "world" (pos 11)
    state = state.update({
      changes: { from: 11, to: 11, insert: "!" },
    }).state;

    const field = state.field(trackChangesField);
    expect(field.hunks[0].from).toBe(6);
    expect(field.hunks[0].to).toBe(12);
    expect(state.doc.sliceString(6, 12)).toBe("world!");
  });

  it("dismisses applied hunk automatically when CM6 undo restores originalText", () => {
    let state = EditorState.create({
      doc: "A dog sleeps",
      extensions: [createTrackChangesExtension({ onAcceptHunk: () => {}, onRejectHunk: () => {} })],
    });

    state = state.update({
      effects: setTrackChangesEffect.of({
        filePath: "note.md",
        hunks: [makeHunk({ from: 2, to: 5, originalText: "cat", newText: "dog" })],
      }),
    }).state;

    // Simulate Cmd+Z undo transaction restoring "cat"
    state = state.update({
      changes: { from: 2, to: 5, insert: "cat" },
      annotations: Transaction.userEvent.of("undo"),
    }).state;

    expect(state.doc.toString()).toBe("A cat sleeps");
    expect(state.field(trackChangesField).hunks).toEqual([]);
  });

  it("clears stale hunks on full-document swap instead of mapping Note A hunks onto Note B", () => {
    let state = EditorState.create({
      doc: "Note A content with a long paragraph",
      extensions: [createTrackChangesExtension({ onAcceptHunk: () => {}, onRejectHunk: () => {} })],
    });

    state = state.update({
      effects: setTrackChangesEffect.of({
        filePath: "noteA.md",
        hunks: [makeHunk({ filePath: "noteA.md", from: 7, to: 14, originalText: "old", newText: "content" })],
      }),
    }).state;

    // Obsidian swaps document content in the same leaf to Note B
    state = state.update({
      changes: { from: 0, to: state.doc.length, insert: "Note B" },
    }).state;

    const field = state.field(trackChangesField);
    expect(field.filePath).toBeNull();
    expect(field.hunks).toEqual([]);
    expect(getStreamingRange({ state } as never, "any")).toBeNull();
  });
});
