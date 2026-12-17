import { describe, expect, it, vi } from "vitest";
import {
  formatOperationSummary,
  parseVaultActionPlan,
  validateAndNormalizeNotePath,
} from "../src/vault/action-plan-schema";
import {
  executeVaultActionPlan,
  type TFileLike,
  type VaultApiLike,
} from "../src/vault/plan-executor";

/**
 * Simple YAML frontmatter parser/serializer for testing `processFrontMatter`
 * against an in-memory vault.
 */
function parseSimpleFrontmatter(content: string): {
  fm: Record<string, unknown>;
  body: string;
} {
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(content);
  if (!match) {
    return { fm: {}, body: content };
  }
  const fm: Record<string, unknown> = {};
  for (const line of match[1].split("\n")) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    const rawVal = line.slice(idx + 1).trim();
    if (!key) continue;
    try {
      fm[key] = JSON.parse(rawVal);
    } catch {
      fm[key] = rawVal;
    }
  }
  return { fm, body: match[2] };
}

function serializeSimpleFrontmatter(fm: Record<string, unknown>, body: string): string {
  const entries = Object.entries(fm);
  if (entries.length === 0) {
    return body;
  }
  const yamlLines = entries.map(([k, v]) => {
    const val = typeof v === "string" ? v : JSON.stringify(v);
    return `${k}: ${val}`;
  });
  return `---\n${yamlLines.join("\n")}\n---\n${body}`;
}

function makeFileLike(filePath: string): TFileLike {
  const name = filePath.split("/").pop() ?? filePath;
  const dotIdx = name.lastIndexOf(".");
  const basename = dotIdx >= 0 ? name.slice(0, dotIdx) : name;
  const extension = dotIdx >= 0 ? name.slice(dotIdx + 1) : "";
  return { path: filePath, basename, name, extension };
}

function createInMemoryVault(initialFiles: Record<string, string>) {
  const files = new Map<string, string>(Object.entries(initialFiles));
  const folders = new Set<string>();

  const createFolder = vi.fn(async (folderPath: string) => {
    folders.add(folderPath);
  });

  const renameFile = vi.fn(async (file: TFileLike, newPath: string) => {
    const existing = files.get(file.path);
    if (existing === undefined) {
      throw new Error(`Missing file: ${file.path}`);
    }
    files.delete(file.path);
    files.set(newPath, existing);
    file.path = newPath;
  });

  const api: VaultApiLike = {
    getFileByPath(filePath: string): TFileLike | null {
      return files.has(filePath) ? makeFileLike(filePath) : null;
    },
    async read(file: TFileLike): Promise<string> {
      const content = files.get(file.path);
      if (content === undefined) {
        throw new Error(`Missing file: ${file.path}`);
      }
      return content;
    },
    async modify(file: TFileLike, content: string): Promise<void> {
      if (!files.has(file.path)) {
        throw new Error(`Missing file: ${file.path}`);
      }
      files.set(file.path, content);
    },
    async create(filePath: string, content: string): Promise<TFileLike> {
      if (files.has(filePath)) {
        throw new Error(`File already exists: ${filePath}`);
      }
      files.set(filePath, content);
      return makeFileLike(filePath);
    },
    createFolder,
    renameFile,
    async processFrontMatter(
      file: TFileLike,
      fn: (fm: Record<string, unknown>) => void,
    ): Promise<void> {
      const current = files.get(file.path);
      if (current === undefined) {
        throw new Error(`Missing file: ${file.path}`);
      }
      const { fm, body } = parseSimpleFrontmatter(current);
      fn(fm);
      files.set(file.path, serializeSimpleFrontmatter(fm, body));
    },
    async deleteFile(file: TFileLike): Promise<void> {
      files.delete(file.path);
    },
  };

  return { api, files, folders, createFolder, renameFile };
}

describe("parseVaultActionPlan & path validation", () => {
  it("parses raw JSON and normalizes .md extensions and path slashes", () => {
    const raw = JSON.stringify({
      summary: "Organize project notes",
      operations: [
        {
          type: "move_note",
          fromPath: "Inbox\\Idea",
          toPath: "Projects/Idea.MD",
          reason: "Move to Projects folder",
        },
        {
          type: "create_note",
          path: "Projects/Index",
          content: "# Index\n",
          reason: "Add index note",
        },
      ],
    });

    const res = parseVaultActionPlan(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.plan.summary).toBe("Organize project notes");
    expect(res.plan.operations).toEqual([
      {
        type: "move_note",
        fromPath: "Inbox/Idea.md",
        toPath: "Projects/Idea.md",
        reason: "Move to Projects folder",
      },
      {
        type: "create_note",
        path: "Projects/Index.md",
        content: "# Index\n",
        reason: "Add index note",
      },
    ]);
  });

  it("parses JSON wrapped in ```json markdown code fences", () => {
    const fenced = [
      "Here is the vault plan:",
      "```json",
      JSON.stringify(
        {
          summary: "Update frontmatter",
          operations: [
            {
              type: "update_frontmatter",
              path: "Notes/Alpha",
              set: { status: "active" },
              remove: ["draft"],
              reason: "Mark active",
            },
          ],
        },
        null,
        2,
      ),
      "```",
    ].join("\n");

    const res = parseVaultActionPlan(fenced);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plan.operations).toHaveLength(1);
    expect(res.plan.operations[0]).toMatchObject({
      type: "update_frontmatter",
      path: "Notes/Alpha.md",
      set: { status: "active" },
      remove: ["draft"],
    });
  });

  it("extracts a balanced JSON plan embedded in prose", () => {
    const prose = `Sure! I analyzed the vault (note {meta} ignored) and prepared this plan:
    {"summary": "Append checklist", "operations": [{"type": "append_to_note", "targetPath": "Tasks/Weekly", "heading": "## Todo", "content": "- Ship tests", "reason": "Track work"}]}
    Let me know if you want changes.`;

    const res = parseVaultActionPlan(prose);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plan.summary).toBe("Append checklist");
    expect(res.plan.operations[0]).toMatchObject({
      type: "append_to_note",
      targetPath: "Tasks/Weekly.md",
      heading: "## Todo",
    });
  });

  it("rejects path traversal, absolute paths, home paths, and directory paths", () => {
    const badPaths = [
      "../secret.md",
      "Projects/../../secret.md",
      "/etc/passwd",
      "~/file.md",
      "~",
      "C:\\Windows\\System32\\config.md",
      "\\unc\\share.md",
      "Projects/",
      "bad\0name.md",
      "   ",
    ];

    for (const bad of badPaths) {
      const checked = validateAndNormalizeNotePath(bad, "path");
      expect(checked.ok, `expected "${bad}" to be rejected`).toBe(false);

      const planRes = parseVaultActionPlan(
        JSON.stringify({
          summary: "Bad path test",
          operations: [
            {
              type: "create_note",
              path: bad,
              content: "x",
              reason: "test",
            },
          ],
        }),
      );
      expect(planRes.ok, `expected plan with "${bad}" to fail`).toBe(false);
    }
  });

  it("rejects invalid operation types and missing required fields", () => {
    const badOpType = parseVaultActionPlan(
      JSON.stringify({
        summary: "Invalid op",
        operations: [{ type: "delete_vault", path: "A.md", reason: "nope" }],
      }),
    );
    expect(badOpType.ok).toBe(false);
    if (!badOpType.ok) {
      expect(badOpType.error).toContain("unsupported operation type");
    }

    const emptyFm = parseVaultActionPlan(
      JSON.stringify({
        summary: "Empty frontmatter update",
        operations: [{ type: "update_frontmatter", path: "A.md", reason: "nothing" }],
      }),
    );
    expect(emptyFm.ok).toBe(false);

    const missingSummary = parseVaultActionPlan(
      JSON.stringify({ summary: "   ", operations: [] }),
    );
    expect(missingSummary.ok).toBe(false);

    const badExtract = parseVaultActionPlan(
      JSON.stringify({
        summary: "Bad extract",
        operations: [
          {
            type: "extract_section",
            sourcePath: "A.md",
            sectionExcerpt: "   ",
            targetPath: "B.md",
            replaceWithLink: true,
            newTargetContent: "content",
            reason: "empty excerpt",
          },
        ],
      }),
    );
    expect(badExtract.ok).toBe(false);
  });

  it("formats operation summaries for UI display", () => {
    expect(
      formatOperationSummary({
        type: "move_note",
        fromPath: "Inbox/A.md",
        toPath: "Projects/A.md",
        reason: "org",
      }),
    ).toEqual({
      icon: "folder-input",
      title: "Move note",
      detail: "Inbox/A.md → Projects/A.md",
    });

    expect(
      formatOperationSummary({
        type: "update_frontmatter",
        path: "Note.md",
        set: { status: "done" },
        remove: ["draft"],
        reason: "clean",
      }),
    ).toEqual({
      icon: "tags",
      title: "Update frontmatter",
      detail: "Note.md (set: status; remove: draft)",
    });
  });
});

describe("executeVaultActionPlan", () => {
  it("executes move_note creating parent folders and calling renameFile", async () => {
    const { api, files, folders, createFolder, renameFile } = createInMemoryVault({
      "Inbox/Idea.md": "# Great Idea\nDetails here.\n",
    });

    const result = await executeVaultActionPlan(api, [
      {
        type: "move_note",
        fromPath: "Inbox/Idea.md",
        toPath: "Projects/2026/Idea.md",
        reason: "Organize into Projects",
      },
    ]);

    expect(result.succeeded).toBe(1);
    expect(result.failed).toBe(0);
    expect(createFolder).toHaveBeenCalledWith("Projects");
    expect(createFolder).toHaveBeenCalledWith("Projects/2026");
    expect(folders.has("Projects/2026")).toBe(true);
    expect(renameFile).toHaveBeenCalledTimes(1);
    expect(files.has("Inbox/Idea.md")).toBe(false);
    expect(files.get("Projects/2026/Idea.md")).toBe("# Great Idea\nDetails here.\n");
    expect(result.records[0]).toMatchObject({
      status: "applied",
      affectedPath: "Projects/2026/Idea.md",
      secondaryPath: "Inbox/Idea.md",
      beforeContent: "# Great Idea\nDetails here.\n",
      afterContent: "# Great Idea\nDetails here.\n",
    });
  });

  it("executes create_note and fails safely if the note already exists", async () => {
    const { api, files, folders } = createInMemoryVault({
      "Existing.md": "Already here",
    });

    const result = await executeVaultActionPlan(api, [
      {
        type: "create_note",
        path: "Guides/Setup.md",
        content: "# Setup\nStep 1\n",
        reason: "Create setup guide",
      },
      {
        type: "create_note",
        path: "Existing.md",
        content: "Overwrite attempt",
        reason: "Should fail safely",
      },
    ]);

    expect(result.succeeded).toBe(1);
    expect(result.failed).toBe(1);
    expect(folders.has("Guides")).toBe(true);
    expect(files.get("Guides/Setup.md")).toBe("# Setup\nStep 1\n");
    expect(files.get("Existing.md")).toBe("Already here");
    expect(result.records[0]).toMatchObject({
      status: "applied",
      affectedPath: "Guides/Setup.md",
      beforeContent: "",
      afterContent: "# Setup\nStep 1\n",
    });
    expect(result.records[1].status).toBe("failed");
    expect(result.records[1].error).toContain("already exists");
  });

  it("executes extract_section replacing excerpt with [[wikilink]], appending under heading, and recording primary & secondary snapshots", async () => {
    const sourceInitial = [
      "# Meeting Notes",
      "",
      "## Architecture",
      "Use SQLite for local caching.",
      "Keep sync stateless.",
      "",
      "## Next Steps",
      "- Ship MVP",
    ].join("\n");

    const targetInitial = [
      "# Engineering Handbook",
      "",
      "## Decisions",
      "- Prefer TypeScript strict mode.",
      "",
      "## Glossary",
      "- ADR: Architecture Decision Record",
    ].join("\n");

    const { api, files } = createInMemoryVault({
      "Meetings/2026-03-01.md": sourceInitial,
      "Engineering/Handbook.md": targetInitial,
    });

    const excerpt = "Use SQLite for local caching.\nKeep sync stateless.";

    const result = await executeVaultActionPlan(api, [
      {
        type: "extract_section",
        sourcePath: "Meetings/2026-03-01.md",
        sectionExcerpt: excerpt,
        targetPath: "Engineering/Handbook.md",
        targetHeading: "## Decisions",
        replaceWithLink: true,
        newTargetContent: "- Use SQLite for local caching and stateless sync.",
        reason: "Move architecture decision to handbook",
      },
    ]);

    expect(result.succeeded).toBe(1);
    expect(result.failed).toBe(0);

    const record = result.records[0];
    expect(record.status).toBe("applied");
    expect(record.affectedPath).toBe("Meetings/2026-03-01.md");
    expect(record.beforeContent).toBe(sourceInitial);
    expect(record.afterContent).toContain("[[Handbook]]");
    expect(record.afterContent).not.toContain("Use SQLite for local caching.");

    expect(record.secondaryPath).toBe("Engineering/Handbook.md");
    expect(record.secondaryBeforeContent).toBe(targetInitial);
    expect(record.secondaryAfterContent).toBe(
      [
        "# Engineering Handbook",
        "",
        "## Decisions",
        "- Prefer TypeScript strict mode.",
        "- Use SQLite for local caching and stateless sync.",
        "",
        "## Glossary",
        "- ADR: Architecture Decision Record",
      ].join("\n"),
    );

    expect(files.get("Meetings/2026-03-01.md")).toBe(record.afterContent);
    expect(files.get("Engineering/Handbook.md")).toBe(record.secondaryAfterContent);
  });

  it("executes extract_section creating a missing target note with heading and supports replaceWithLink: false", async () => {
    const sourceInitial = "# Scratch\n\nExtract me please.\n\nKeep this.\n";
    const { api, files } = createInMemoryVault({
      "Scratch.md": sourceInitial,
    });

    const result = await executeVaultActionPlan(api, [
      {
        type: "extract_section",
        sourcePath: "Scratch.md",
        sectionExcerpt: "Extract me please.",
        targetPath: "Archive/Extracted.md",
        targetHeading: "Extracted Notes",
        replaceWithLink: false,
        newTargetContent: "Extracted content body.",
        reason: "Archive note",
      },
    ]);

    expect(result.succeeded).toBe(1);
    const record = result.records[0];
    expect(record.secondaryBeforeContent).toBe("");
    expect(record.secondaryAfterContent).toBe(
      "## Extracted Notes\n\nExtracted content body.",
    );
    expect(files.get("Archive/Extracted.md")).toBe(
      "## Extracted Notes\n\nExtracted content body.",
    );
    expect(files.get("Scratch.md")).toBe("# Scratch\n\nKeep this.\n");
  });

  it("executes append_to_note under an existing heading and creates missing target note", async () => {
    const existingNote = [
      "# Journal",
      "",
      "## Tasks",
      "- Existing task",
      "",
      "## Reflections",
      "Good day.",
    ].join("\n");

    const { api, files } = createInMemoryVault({
      "Journal.md": existingNote,
    });

    const result = await executeVaultActionPlan(api, [
      {
        type: "append_to_note",
        targetPath: "Journal.md",
        heading: "## Tasks",
        content: "- New appended task",
        reason: "Add task under heading",
      },
      {
        type: "append_to_note",
        targetPath: "Logs/2026.md",
        heading: "### March",
        content: "- Started plugin",
        reason: "Create log if missing",
      },
    ]);

    expect(result.succeeded).toBe(2);
    expect(result.failed).toBe(0);

    expect(files.get("Journal.md")).toBe(
      [
        "# Journal",
        "",
        "## Tasks",
        "- Existing task",
        "- New appended task",
        "",
        "## Reflections",
        "Good day.",
      ].join("\n"),
    );

    expect(files.get("Logs/2026.md")).toBe("### March\n\n- Started plugin");
    expect(result.records[1]).toMatchObject({
      status: "applied",
      affectedPath: "Logs/2026.md",
      beforeContent: "",
      afterContent: "### March\n\n- Started plugin",
    });
  });

  it("executes update_frontmatter setting and removing keys while recording before/after", async () => {
    const initial = "---\nstatus: draft\nlegacy: old\n---\n# Note Body\n";
    const { api, files } = createInMemoryVault({
      "Projects/Spec.md": initial,
    });

    const result = await executeVaultActionPlan(api, [
      {
        type: "update_frontmatter",
        path: "Projects/Spec.md",
        set: { status: "published", priority: 1 },
        remove: ["legacy"],
        reason: "Finalize spec metadata",
      },
    ]);

    expect(result.succeeded).toBe(1);
    const record = result.records[0];
    expect(record.status).toBe("applied");
    expect(record.beforeContent).toBe(initial);
    expect(record.afterContent).toContain("status: published");
    expect(record.afterContent).toContain("priority: 1");
    expect(record.afterContent).not.toContain("legacy");
    expect(record.afterContent).toContain("# Note Body");
    expect(files.get("Projects/Spec.md")).toBe(record.afterContent);
  });

  it("executes edit_note updating content and recording before/after snapshots", async () => {
    const before = "# Draft\nOld body.\n";
    const after = "# Final\nRewritten body.\n";
    const { api, files } = createInMemoryVault({
      "Draft.md": before,
    });

    const result = await executeVaultActionPlan(api, [
      {
        type: "edit_note",
        path: "Draft.md",
        updatedContent: after,
        reason: "Rewrite note",
      },
      {
        type: "edit_note",
        path: "DoesNotExist.md",
        updatedContent: "nope",
        reason: "Should fail safely",
      },
    ]);

    expect(result.succeeded).toBe(1);
    expect(result.failed).toBe(1);
    expect(files.get("Draft.md")).toBe(after);
    expect(result.records[0]).toMatchObject({
      status: "applied",
      affectedPath: "Draft.md",
      beforeContent: before,
      afterContent: after,
    });
    expect(result.records[1]).toMatchObject({
      status: "failed",
      affectedPath: "DoesNotExist.md",
    });
  });

  it("sets created: false when appending to an existing empty note and preserves ## C# headings", async () => {
    const { api, files } = createInMemoryVault({
      "Empty.md": "",
      "Langs.md": "# Languages\n\n## C#\n- LINQ\n\n## C\n- Pointers\n",
    });

    const result = await executeVaultActionPlan(api, [
      {
        type: "append_to_note",
        targetPath: "Empty.md",
        content: "First entry",
        reason: "Append to empty",
      },
      {
        type: "append_to_note",
        targetPath: "Langs.md",
        heading: "## C",
        content: "- Structs",
        reason: "Append to C section, not C#",
      },
      {
        type: "append_to_note",
        targetPath: "Langs.md",
        heading: "## Missing Section",
        content: "- Created heading",
        reason: "Create missing heading when appending",
      },
    ]);

    expect(result.succeeded).toBe(3);
    expect(result.records[0].created).toBe(false);
    expect(files.get("Langs.md")).toContain("## C#\n- LINQ\n\n## C\n- Pointers\n- Structs");
    expect(files.get("Langs.md")).toContain("## Missing Section\n\n- Created heading");
  });

  it("rejects .obsidian paths, self-moves, and handles prose quotes + inner code fences in JSON extraction", () => {
    const proseWithQuoteAndInnerFence = [
      'Here is the plan for your 5" notes:',
      "```json",
      JSON.stringify({
        summary: "Create snippet",
        operations: [
          {
            type: "create_note",
            path: "Notes/Code.md",
            content: "```ts\nconst x = 1;\n```",
            reason: "Add code",
          },
        ],
      }),
      "```",
    ].join("\n");

    const parsed = parseVaultActionPlan(proseWithQuoteAndInnerFence);
    expect(parsed.ok).toBe(true);

    const badDot = parseVaultActionPlan(
      JSON.stringify({
        summary: "Bad",
        operations: [
          { type: "create_note", path: ".obsidian/plugins/x.md", content: "x", reason: "r" },
        ],
      }),
    );
    expect(badDot.ok).toBe(false);

    const selfMove = parseVaultActionPlan(
      JSON.stringify({
        summary: "Bad move",
        operations: [
          { type: "move_note", fromPath: "A.md", toPath: "A", reason: "same" },
        ],
      }),
    );
    expect(selfMove.ok).toBe(false);
  });
});
