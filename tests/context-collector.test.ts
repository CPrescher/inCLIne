import { describe, expect, it } from "vitest";
import { TFile, TFolder } from "obsidian";
import {
  buildVaultTreeSummary,
  extractMentionedNotes,
  readVaultInstructions,
  resolveNoteAttachments,
} from "../src/vault/context-collector";

function makeMockFile(filePath: string): TFile {
  const name = filePath.split("/").pop() ?? filePath;
  const dotIdx = name.lastIndexOf(".");
  const basename = dotIdx >= 0 ? name.slice(0, dotIdx) : name;
  const extension = dotIdx >= 0 ? name.slice(dotIdx + 1) : "";
  return Object.assign(new TFile(), { path: filePath, name, basename, extension });
}

function makeMockFolder(folderPath: string): TFolder {
  const name = folderPath.split("/").pop() ?? folderPath;
  return Object.assign(new TFolder(), { path: folderPath, name, children: [] });
}

describe("context-collector", () => {
  describe("extractMentionedNotes", () => {
    it("extracts @[[Note]] and @path/to/note.md references preserving order without duplicates", () => {
      const text =
        'Compare @[[Project Roadmap]] with @Projects/Spec.md and also check @[[Project Roadmap|Roadmap]] and @"Notes/My File.md".';
      expect(extractMentionedNotes(text)).toEqual([
        "[[Project Roadmap]]",
        "Projects/Spec.md",
        "Notes/My File.md",
      ]);
    });

    it("ignores email addresses and non-markdown @mentions", () => {
      const text =
        "Email alice@example.com or bob.smith@company.md.org, ping @alice, and review @Inbox/Todo.md";
      expect(extractMentionedNotes(text)).toEqual(["Inbox/Todo.md"]);
    });

    it("handles mentions at start of string and deduplicates repeated file paths", () => {
      const text = "@Daily/2026-01-01.md summarize @Daily/2026-01-01.md and @[[Alpha]]";
      expect(extractMentionedNotes(text)).toEqual(["Daily/2026-01-01.md", "[[Alpha]]"]);
    });
  });

  describe("buildVaultTreeSummary", () => {
    it("lists folders and markdown files while ignoring .obsidian, .trash, .git, and non-md files", () => {
      const mockApp = {
        vault: {
          configDir: ".obsidian",
          getAllLoadedFiles: () => [
            makeMockFolder("/"),
            makeMockFolder(".obsidian"),
            makeMockFile(".obsidian/app.json"),
            makeMockFolder(".git"),
            makeMockFile(".git/HEAD"),
            makeMockFolder(".trash"),
            makeMockFile(".trash/Old.md"),
            makeMockFolder("Projects"),
            makeMockFile("Projects/Roadmap.md"),
            makeMockFile("Projects/diagram.png"),
            makeMockFile("Inbox.md"),
          ],
        },
      } as unknown as Parameters<typeof buildVaultTreeSummary>[0];

      expect(buildVaultTreeSummary(mockApp)).toBe(
        ["Inbox.md", "Projects/", "Projects/Roadmap.md"].join("\n"),
      );
    });

    it("caps output to maxFiles and appends omission notice", () => {
      const mockApp = {
        vault: {
          configDir: ".obsidian",
          getAllLoadedFiles: () => [
            makeMockFile("A.md"),
            makeMockFile("B.md"),
            makeMockFile("C.md"),
          ],
        },
      } as unknown as Parameters<typeof buildVaultTreeSummary>[0];

      expect(buildVaultTreeSummary(mockApp, 2)).toBe(
        "A.md\nB.md\n... (1 more entries omitted; capped at 2)",
      );
    });
  });

  describe("readVaultInstructions & resolveNoteAttachments", () => {
    it("prefers AGENTS.md over CLAUDE.md and falls back cleanly", async () => {
      const agentsFile = makeMockFile("AGENTS.md");
      const claudeFile = makeMockFile("CLAUDE.md");
      const contents = new Map<string, string>([
        ["AGENTS.md", "Follow vault style guide."],
        ["CLAUDE.md", "Claude instructions."],
      ]);

      const mockApp = {
        vault: {
          getAbstractFileByPath: (p: string) =>
            p === "AGENTS.md" ? agentsFile : p === "CLAUDE.md" ? claudeFile : null,
          cachedRead: async (f: TFile) => contents.get(f.path) ?? "",
        },
      } as unknown as Parameters<typeof readVaultInstructions>[0];

      expect(await readVaultInstructions(mockApp)).toBe("Follow vault style guide.");

      contents.set("AGENTS.md", "   ");
      expect(await readVaultInstructions(mockApp)).toBe("Claude instructions.");
    });

    it("resolves wikilinks and paths, deduplicates, and truncates long notes", async () => {
      const specFile = makeMockFile("Projects/Spec.md");
      const mockApp = {
        vault: {
          getAbstractFileByPath: (p: string) =>
            p === "Projects/Spec.md" ? specFile : null,
          cachedRead: async () => "0123456789ABCDEF",
        },
        metadataCache: {
          getFirstLinkpathDest: (target: string) =>
            target === "Spec" ? specFile : null,
        },
      } as unknown as Parameters<typeof resolveNoteAttachments>[0];

      const resolved = await resolveNoteAttachments(
        mockApp,
        ["[[Spec|Alias#Heading]]", "Projects/Spec.md", "Missing.md"],
        10,
      );

      expect(resolved).toEqual([
        {
          path: "Projects/Spec.md",
          content: "0123456789\n...[truncated]",
        },
      ]);
    });

    it("ignores partial extension mentions like @foo.mdx and forwards sourcePath", () => {
      expect(
        extractMentionedNotes("Ignore @foo.mdx and @bar.mdbackup but keep @real.md"),
      ).toEqual(["real.md"]);
    });
  });
});
