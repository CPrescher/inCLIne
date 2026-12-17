import { describe, expect, it } from "vitest";
import {
  computeDiffHunks,
  computeWordDiffSpans,
  summarizeHunkStats,
} from "../src/editor/diff-engine";
import type { DiffHunk } from "../src/types";

/**
 * Applies all preview hunks (with offsets shifted by baseOffset) to `originalText`
 * from right to left to verify exact reconstruction of `newText`.
 */
function applyPreviewHunks(
  originalText: string,
  hunks: DiffHunk[],
  baseOffset = 0,
): string {
  let result = originalText;
  const sortedDesc = [...hunks].sort((a, b) => b.from - a.from || b.to - a.to);
  for (const hunk of sortedDesc) {
    const localFrom = hunk.from - baseOffset;
    const localTo = hunk.to - baseOffset;
    expect(result.slice(localFrom, localTo)).toBe(hunk.originalText);
    result = result.slice(0, localFrom) + hunk.newText + result.slice(localTo);
  }
  return result;
}

/**
 * Reverts all applied hunks (with offsets shifted by baseOffset) in `newText`
 * from right to left to verify exact reconstruction of `originalText`.
 */
function revertAppliedHunks(
  newText: string,
  hunks: DiffHunk[],
  baseOffset = 0,
): string {
  let result = newText;
  const sortedDesc = [...hunks].sort((a, b) => b.from - a.from || b.to - a.to);
  for (const hunk of sortedDesc) {
    const localFrom = hunk.from - baseOffset;
    const localTo = hunk.to - baseOffset;
    expect(result.slice(localFrom, localTo)).toBe(hunk.newText);
    result = result.slice(0, localFrom) + hunk.originalText + result.slice(localTo);
  }
  return result;
}

describe("diff-engine", () => {
  describe("computeDiffHunks", () => {
    it("returns an empty array when originalText and newText are identical", () => {
      const text = "# Title\n\nSame content.\n";
      expect(
        computeDiffHunks({
          filePath: "Note.md",
          originalText: text,
          newText: text,
          baseOffset: 10,
          mode: "preview",
        }),
      ).toEqual([]);

      expect(
        computeDiffHunks({
          filePath: "Note.md",
          originalText: "",
          newText: "",
          baseOffset: 0,
          mode: "applied",
        }),
      ).toEqual([]);
    });

    it("creates a single insertion hunk at baseOffset when originalText is empty", () => {
      const inserted = "## Next Section\n\nGenerated content.\n";

      const previewHunks = computeDiffHunks({
        filePath: "Draft.md",
        originalText: "",
        newText: inserted,
        baseOffset: 42,
        mode: "preview",
        label: "Write next section",
      });

      expect(previewHunks).toHaveLength(1);
      expect(previewHunks[0]).toMatchObject({
        filePath: "Draft.md",
        mode: "preview",
        from: 42,
        to: 42,
        originalText: "",
        newText: inserted,
        label: "Write next section",
      });
      expect(applyPreviewHunks("", previewHunks, 42)).toBe(inserted);

      const appliedHunks = computeDiffHunks({
        filePath: "Draft.md",
        originalText: "",
        newText: inserted,
        baseOffset: 42,
        mode: "applied",
      });

      expect(appliedHunks).toHaveLength(1);
      expect(appliedHunks[0]).toMatchObject({
        mode: "applied",
        from: 42,
        to: 42 + inserted.length,
        originalText: "",
        newText: inserted,
      });
      expect(revertAppliedHunks(inserted, appliedHunks, 42)).toBe("");
    });

    it("computes accurate offsets in both preview and applied modes for partial selection replacement", () => {
      const originalText = "Line 1\nOld line 2\nLine 3\n";
      const newText = "Line 1\nMuch longer replacement line 2\nExtra line 2b\nLine 3\n";
      const baseOffset = 100;

      const previewHunks = computeDiffHunks({
        filePath: "Doc.md",
        originalText,
        newText,
        baseOffset,
        mode: "preview",
      });

      expect(previewHunks).toHaveLength(1);
      expect(previewHunks[0].from).toBe(baseOffset + "Line 1\n".length);
      expect(previewHunks[0].to).toBe(baseOffset + "Line 1\nOld line 2\n".length);
      expect(previewHunks[0].originalText).toBe("Old line 2\n");
      expect(previewHunks[0].newText).toBe(
        "Much longer replacement line 2\nExtra line 2b\n",
      );
      expect(applyPreviewHunks(originalText, previewHunks, baseOffset)).toBe(newText);

      const appliedHunks = computeDiffHunks({
        filePath: "Doc.md",
        originalText,
        newText,
        baseOffset,
        mode: "applied",
      });

      expect(appliedHunks).toHaveLength(1);
      expect(appliedHunks[0].from).toBe(baseOffset + "Line 1\n".length);
      expect(appliedHunks[0].to).toBe(
        baseOffset +
          "Line 1\nMuch longer replacement line 2\nExtra line 2b\n".length,
      );
      expect(revertAppliedHunks(newText, appliedHunks, baseOffset)).toBe(originalText);
    });

    it("coalesces edits separated by a single empty line into one hunk", () => {
      const originalText = "First old paragraph.\n\nSecond old paragraph.\n";
      const newText = "First new paragraph.\n\nSecond new paragraph.\n";

      const previewHunks = computeDiffHunks({
        filePath: "Coalesce.md",
        originalText,
        newText,
        baseOffset: 0,
        mode: "preview",
      });

      expect(previewHunks).toHaveLength(1);
      expect(previewHunks[0].originalText).toBe(originalText);
      expect(previewHunks[0].newText).toBe(newText);
      expect(applyPreviewHunks(originalText, previewHunks)).toBe(newText);

      const appliedHunks = computeDiffHunks({
        filePath: "Coalesce.md",
        originalText,
        newText,
        baseOffset: 0,
        mode: "applied",
      });
      expect(appliedHunks).toHaveLength(1);
      expect(revertAppliedHunks(newText, appliedHunks)).toBe(originalText);
    });

    it("separates distant multi-paragraph edits and satisfies full round-trip reconstruction", () => {
      const originalText = [
        "# Heading",
        "",
        "Paragraph one original.",
        "",
        "Unchanged middle paragraph line 1.",
        "Unchanged middle paragraph line 2.",
        "",
        "Paragraph two original.",
        "",
        "Footer line 1 stays.",
        "Footer line 2 stays.",
        "Deprecated tail line.",
        "",
      ].join("\n");

      const newText = [
        "# Heading",
        "",
        "Paragraph one revised with extra detail.",
        "Added follow-up sentence.",
        "",
        "Unchanged middle paragraph line 1.",
        "Unchanged middle paragraph line 2.",
        "",
        "Paragraph two revised.",
        "",
        "Footer line 1 stays.",
        "Footer line 2 stays.",
        "",
      ].join("\n");

      const baseOffset = 25;

      const previewHunks = computeDiffHunks({
        filePath: "Multi.md",
        originalText,
        newText,
        baseOffset,
        mode: "preview",
      });
      const appliedHunks = computeDiffHunks({
        filePath: "Multi.md",
        originalText,
        newText,
        baseOffset,
        mode: "applied",
      });

      // Three separated edit regions
      expect(previewHunks).toHaveLength(3);
      expect(appliedHunks).toHaveLength(3);

      // Unique IDs across hunks
      expect(new Set(previewHunks.map((h) => h.id)).size).toBe(3);

      // Round-trip: preview transforms original -> new, applied reverts new -> original
      expect(applyPreviewHunks(originalText, previewHunks, baseOffset)).toBe(newText);
      expect(revertAppliedHunks(newText, appliedHunks, baseOffset)).toBe(originalText);
    });

    it("handles pure deletion and round-trips cleanly", () => {
      const originalText = "Remove everything.\nSecond line.\n";
      const newText = "";

      const previewHunks = computeDiffHunks({
        filePath: "Delete.md",
        originalText,
        newText,
        baseOffset: 5,
        mode: "preview",
      });
      expect(previewHunks).toHaveLength(1);
      expect(previewHunks[0].from).toBe(5);
      expect(previewHunks[0].to).toBe(5 + originalText.length);
      expect(applyPreviewHunks(originalText, previewHunks, 5)).toBe("");

      const appliedHunks = computeDiffHunks({
        filePath: "Delete.md",
        originalText,
        newText,
        baseOffset: 5,
        mode: "applied",
      });
      expect(appliedHunks).toHaveLength(1);
      expect(appliedHunks[0].from).toBe(5);
      expect(appliedHunks[0].to).toBe(5);
      expect(revertAppliedHunks("", appliedHunks, 5)).toBe(originalText);
    });
  });

  describe("computeWordDiffSpans", () => {
    it("returns empty array when both strings are empty", () => {
      expect(computeWordDiffSpans("", "")).toEqual([]);
    });

    it("computes word-level spans preserving whitespace and reconstructing both strings", () => {
      const original = "The quick brown fox jumps.";
      const updated = "The fast red fox leaps.";
      const spans = computeWordDiffSpans(original, updated);

      expect(spans.some((s) => s.type === "del" && s.value.includes("quick"))).toBe(true);
      expect(spans.some((s) => s.type === "add" && s.value.includes("fast"))).toBe(true);
      expect(spans.some((s) => s.type === "equal" && s.value.includes("fox"))).toBe(true);

      const reconstructedOrig = spans
        .filter((s) => s.type !== "add")
        .map((s) => s.value)
        .join("");
      const reconstructedNew = spans
        .filter((s) => s.type !== "del")
        .map((s) => s.value)
        .join("");

      expect(reconstructedOrig).toBe(original);
      expect(reconstructedNew).toBe(updated);
    });
  });

  describe("summarizeHunkStats", () => {
    it("returns zeroes for an empty hunk list", () => {
      expect(summarizeHunkStats([])).toEqual({
        addedLines: 0,
        removedLines: 0,
        count: 0,
      });
    });

    it("aggregates added lines, removed lines, and count across pure insert, pure delete, and replace hunks", () => {
      const hunks: DiffHunk[] = [
        // Pure insert of 2 lines
        {
          id: "h1",
          filePath: "A.md",
          mode: "preview",
          from: 0,
          to: 0,
          originalText: "",
          newText: "Line A\nLine B\n",
          createdAt: 1,
        },
        // Pure delete of 3 lines
        {
          id: "h2",
          filePath: "A.md",
          mode: "preview",
          from: 10,
          to: 30,
          originalText: "Old 1\nOld 2\nOld 3",
          newText: "",
          createdAt: 2,
        },
        // Replace 1 line with 2 lines (with 1 unchanged line in between)
        {
          id: "h3",
          filePath: "A.md",
          mode: "preview",
          from: 40,
          to: 60,
          originalText: "Same\nBefore\n",
          newText: "Same\nAfter 1\nAfter 2\n",
          createdAt: 3,
        },
      ];

      expect(summarizeHunkStats(hunks)).toEqual({
        addedLines: 4, // 2 + 0 + 2
        removedLines: 4, // 0 + 3 + 1
        count: 3,
      });
    });

    it("normalizes CRLF to LF so hunk offsets match CM6 coordinates", () => {
      const orig = "a\r\nb\r\nc\r\n";
      const next = "a\r\nB\r\nc\r\n";
      const hunks = computeDiffHunks({
        filePath: "crlf.md",
        originalText: orig,
        newText: next,
        baseOffset: 0,
        mode: "applied",
      });
      expect(hunks).toHaveLength(1);
      expect(hunks[0].from).toBe(2);
      expect(hunks[0].to).toBe(4);
      expect(hunks[0].originalText).toBe("b\n");
      expect(hunks[0].newText).toBe("B\n");
    });
  });
});
