import * as path from "node:path";
import * as os from "node:os";
import { describe, expect, it } from "vitest";
import { buildEnrichedPath, parseExtraArgs } from "../src/cli/path-resolver";
import {
  AgyProvider,
  createAgyStreamAccumulator,
  parseAgyModelsOutput,
} from "../src/cli/agy-provider";
import {
  formatAgyStreamInputMessage,
  MAX_INLINE_WORKER_TURNS,
} from "../src/cli/agy-worker";
import { mergeSettings } from "../src/settings";
import { ClaudeProvider } from "../src/cli/claude-provider";
import { CodexProvider } from "../src/cli/codex-provider";
import { combineSystemAndPrompt, ProviderRegistry } from "../src/cli/provider";
import {
  buildChatPrompt,
  buildInlinePrompt,
  buildVaultPlanPrompt,
  stripOuterCodeFence,
} from "../src/cli/prompt-builder";
import type { CliRunRequest, CliStreamEvent, NoteContextSnapshot, ProviderConfig } from "../src/types";

function makeConfig(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    binaryPath: "",
    model: "",
    extraArgs: "",
    ...overrides,
  };
}

function makeRequest(overrides: Partial<CliRunRequest> = {}): CliRunRequest {
  return {
    prompt: "Rewrite this cleanly.",
    mode: "inline",
    cwd: "/tmp/test-vault",
    ...overrides,
  };
}

function makeNoteContext(overrides: Partial<NoteContextSnapshot> = {}): NoteContextSnapshot {
  const content = "# Project Notes\n\nIntro paragraph.\n\n## Tasks\n- Item one\n- Item two\n";
  return {
    filePath: "Projects/Notes.md",
    title: "Notes",
    content,
    selection: "Intro paragraph.",
    selectionFrom: 17,
    selectionTo: 33,
    cursorOffset: 33,
    beforeCursor: "# Project Notes\n\n",
    afterCursor: "\n\n## Tasks\n- Item one\n- Item two\n",
    currentHeading: "# Project Notes",
    headings: ["# Project Notes", "## Tasks"],
    ...overrides,
  };
}

describe("path-resolver utilities", () => {
  describe("parseExtraArgs", () => {
    it("returns empty array for blank input", () => {
      expect(parseExtraArgs("")).toEqual([]);
      expect(parseExtraArgs("   \t\n  ")).toEqual([]);
    });

    it("splits basic whitespace-separated arguments", () => {
      expect(parseExtraArgs("--max-turns 5 --verbose")).toEqual([
        "--max-turns",
        "5",
        "--verbose",
      ]);
    });

    it("respects double quotes, single quotes, and spaces inside quotes", () => {
      expect(
        parseExtraArgs('--tag "hello world" --note \'single quoted value\' plain'),
      ).toEqual(["--tag", "hello world", "--note", "single quoted value", "plain"]);
    });

    it("handles backslash escapes inside and outside quotes", () => {
      expect(
        parseExtraArgs('--msg "say \\"hi\\" \\\\ \\$HOME" path\\ with\\ spaces'),
      ).toEqual(["--msg", 'say "hi" \\ $HOME', "path with spaces"]);
    });

    it("preserves non-special backslashes inside double quotes and literal backslashes in single quotes", () => {
      expect(parseExtraArgs('--re "\\d+" \'\\n\\t\'')).toEqual([
        "--re",
        "\\d+",
        "\\n\\t",
      ]);
    });

    it("preserves explicit empty quoted arguments and attached quoted values", () => {
      expect(parseExtraArgs('--tools "" --label=\'my label\'')).toEqual([
        "--tools",
        "",
        "--label=my label",
      ]);
    });
  });

  describe("buildEnrichedPath", () => {
    it("adds standard directories without duplicating existing segments", () => {
      const home = os.homedir();
      const base =
        process.platform === "win32"
          ? `${path.join(home, ".local", "bin")};C:\\Custom\\Bin`
          : `/usr/local/bin:/custom/bin:${path.join(home, ".local", "bin")}`;

      const enriched = buildEnrichedPath(base);
      const segments = enriched.split(path.delimiter);

      // No duplicates
      const normalizedKeys = segments.map((s) =>
        process.platform === "win32" ? s.toLowerCase() : s,
      );
      expect(new Set(normalizedKeys).size).toBe(segments.length);

      // Preserves base segments at the front
      if (process.platform === "win32") {
        expect(segments[0]).toBe(path.join(home, ".local", "bin"));
        expect(segments[1]).toBe("C:\\Custom\\Bin");
        expect(segments).toContain(path.join(home, ".cargo", "bin"));
      } else {
        expect(segments[0]).toBe("/usr/local/bin");
        expect(segments[1]).toBe("/custom/bin");
        expect(segments[2]).toBe(path.join(home, ".local", "bin"));
        expect(segments).toContain("/opt/homebrew/bin");
        expect(segments).toContain("/usr/bin");
        expect(segments).toContain(path.join(home, ".bun", "bin"));
        expect(segments).toContain(path.join(home, ".cargo", "bin"));
      }
    });

    it("handles empty base path and ignores blank segments", () => {
      const enriched = buildEnrichedPath(`::/my/dir::`);
      const segments = enriched.split(path.delimiter);
      expect(segments.every((s) => s.length > 0)).toBe(true);
      expect(segments[0]).toBe("/my/dir");
    });
  });
});

describe("ProviderRegistry and combineSystemAndPrompt", () => {
  it("lists and retrieves all three providers and throws on unknown id", () => {
    const registry = new ProviderRegistry();
    expect(registry.list().map((p) => p.id)).toEqual(["agy", "claude", "codex"]);
    expect(registry.get("agy").displayName).toBe("Antigravity CLI");
    expect(registry.get("claude").displayName).toBe("Claude Code");
    expect(registry.get("codex").displayName).toBe("Codex CLI");
    expect(() => registry.get("unknown" as "agy")).toThrow(/Unknown CLI provider/);
  });

  it("combines system prompt and user prompt cleanly", () => {
    expect(combineSystemAndPrompt("Hello", undefined)).toBe("Hello");
    expect(combineSystemAndPrompt("Hello", "   ")).toBe("Hello");
    expect(combineSystemAndPrompt("Hello", "  System rules  ")).toBe(
      "System rules\n\nHello",
    );
  });
});

describe("AgyProvider.buildArgs", () => {
  const provider = new AgyProvider();

  it("builds inline mode args with --disable-slash-commands and omits --effort unless configured", () => {
    const args = provider.buildArgs(
      makeRequest({ mode: "inline", prompt: "Fix grammar." }),
      makeConfig(),
    );

    expect(args).toEqual([
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
      "--print=Fix grammar.",
    ]);

    const explicitEffortArgs = provider.buildArgs(
      makeRequest({ mode: "inline", prompt: "Fix grammar." }),
      makeConfig({ effort: "high" }),
    );
    expect(explicitEffortArgs[explicitEffortArgs.indexOf("--effort") + 1]).toBe("high");
  });

  it("builds plan mode args with --json-schema and without --disable-slash-commands", () => {
    const schema = { type: "object", required: ["summary"] };
    const args = provider.buildArgs(
      makeRequest({ mode: "plan", prompt: "Organize vault", jsonSchema: schema }),
      makeConfig({ model: "gemini-2.5-pro", effort: "high" }),
    );

    expect(args).toContain("--mode");
    expect(args[args.indexOf("--mode") + 1]).toBe("plan");
    expect(args).not.toContain("--disable-slash-commands");
    expect(args[args.indexOf("--model") + 1]).toBe("gemini-2.5-pro");
    expect(args[args.indexOf("--effort") + 1]).toBe("high");
    expect(args[args.indexOf("--json-schema") + 1]).toBe(JSON.stringify(schema));
  });

  it("builds agent mode args conservatively and includes --mode accept-edits --dangerously-skip-permissions only when autoApproveAgent is true", () => {
    const safeArgs = provider.buildArgs(
      makeRequest({ mode: "agent", prompt: "Refactor notes" }),
      makeConfig({ autoApproveAgent: false }),
    );
    expect(safeArgs).not.toContain("--mode");
    expect(safeArgs).not.toContain("--dangerously-skip-permissions");

    const autoArgs = provider.buildArgs(
      makeRequest({ mode: "agent", prompt: "Refactor notes" }),
      makeConfig({ autoApproveAgent: true }),
    );
    expect(autoArgs[autoArgs.indexOf("--mode") + 1]).toBe("accept-edits");
    expect(autoArgs).toContain("--dangerously-skip-permissions");
  });

  it("builds chat mode args with main model, --mode plan, and without --disable-slash-commands or inlineModel", () => {
    const args = provider.buildArgs(
      makeRequest({ mode: "chat", prompt: "What is in my vault?" }),
      makeConfig({ model: "gemini-4-neon-high", inlineModel: "gemini-4-hydrogen-low" }),
    );
    expect(args[args.indexOf("--model") + 1]).toBe("gemini-4-neon-high");
    expect(args[args.indexOf("--mode") + 1]).toBe("plan");
    expect(args).not.toContain("--disable-slash-commands");
  });

  it("includes --resume, extraArgs, passes --print= safely for '-' prompts, and uses stdin fallback above 128KB", () => {
    const resumeArgs = provider.buildArgs(
      makeRequest({
        mode: "inline",
        prompt: "Continue",
        sessionId: "conv-123",
        systemPrompt: "Be concise.",
      }),
      makeConfig({ extraArgs: '--flag "val 1"' }),
    );
    expect(resumeArgs[resumeArgs.indexOf("--resume") + 1]).toBe("conv-123");
    expect(resumeArgs).toContain("--flag");
    expect(resumeArgs).toContain("val 1");
    expect(resumeArgs[resumeArgs.length - 1]).toBe("--print=Be concise.\n\nContinue");

    const dashPromptArgs = provider.buildArgs(
      makeRequest({ mode: "inline", prompt: "- bullet item" }),
      makeConfig(),
    );
    expect(dashPromptArgs[dashPromptArgs.length - 1]).toBe("--print=- bullet item");

    const hugePrompt = "x".repeat(129 * 1024);
    const hugeArgs = provider.buildArgs(
      makeRequest({ mode: "inline", prompt: hugePrompt }),
      makeConfig(),
    );
    expect(hugeArgs[hugeArgs.length - 1]).toBe("--print=");
  });
});

describe("createAgyStreamAccumulator (agy 1.6.0 nested stream-json)", () => {
  it("parses nested init, step_update.text_delta, and result.response events", () => {
    const events: CliStreamEvent[] = [];
    const acc = createAgyStreamAccumulator(undefined, (ev) => events.push(ev));

    acc.handleObject({
      event: "init",
      conversation_id: "conv-agy-1",
      init: { cwd: "/vault", tools: [] },
    });
    acc.handleObject({
      event: "step_update",
      step_update: {
        conversation_id: "conv-agy-1",
        step_index: 0,
        state: "DONE",
        step_type: "user_input",
      },
    });
    acc.handleObject({
      event: "step_update",
      step_update: {
        conversation_id: "conv-agy-1",
        step_index: 1,
        state: "ACTIVE",
        step_type: "agent_response",
        text_delta: "Hello ",
      },
    });
    acc.handleObject({
      event: "step_update",
      step_update: {
        conversation_id: "conv-agy-1",
        step_index: 1,
        state: "DONE",
        step_type: "agent_response",
        text_delta: "world!",
      },
    });
    acc.handleObject({
      event: "result",
      result: {
        conversation_id: "conv-agy-1",
        status: "SUCCESS",
        response: "Hello world!\n",
      },
    });

    const state = acc.getState();
    expect(state.sessionId).toBe("conv-agy-1");
    expect(state.streamedText).toBe("Hello world!");
    expect(state.resultText).toBe("Hello world!\n");
    expect(state.sawResultEvent).toBe(true);
    expect(state.isError).toBe(false);
    expect(events.map((e) => e.type)).toEqual(["init", "delta", "delta", "result"]);
    expect(events[1].text).toBe("Hello ");
    expect(events[2].text).toBe("world!");
    expect(events[3].text).toBe("Hello world!\n");
  });

  it("handles nested result error status cleanly", () => {
    const events: CliStreamEvent[] = [];
    const acc = createAgyStreamAccumulator(undefined, (ev) => events.push(ev));

    acc.handleObject({
      event: "result",
      result: {
        conversation_id: "conv-err",
        status: "ERROR",
        error: "Quota exceeded",
      },
    });

    const state = acc.getState();
    expect(state.isError).toBe(true);
    expect(state.errorMessage).toBe("Quota exceeded");
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("error");
    expect(events[0].text).toBe("Quota exceeded");
  });
});

describe("parseAgyModelsOutput and inlineModel selection", () => {
  it("parses spinner-prefixed ANSI agy models output cleanly", () => {
    const raw =
      "\r\x1b[36m⠋\x1b[0m Fetching available models...\r\x1b[36m⠙\x1b[0m Fetching available models...\rgemini-4-neon-high            Gemini 4 Neon (High)\n" +
      "gemini-4-hydrogen-low         Gemini 4 Hydrogen (Low)\n" +
      "gemini-pro-orchestrator-neon  Orchestrator (Neon)\n" +
      "gemini-4-neon-high            Gemini 4 Neon (High)\n";

    expect(parseAgyModelsOutput(raw)).toEqual([
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
      { id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (Low)" },
      { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
    ]);
  });

  it("uses inlineModel in inline mode and main model in plan/agent modes", () => {
    const provider = new AgyProvider();
    const cfg = makeConfig({
      model: "gemini-4-neon-high",
      inlineModel: "gemini-4-hydrogen-low",
    });

    const inlineArgs = provider.buildArgs(makeRequest({ mode: "inline" }), cfg);
    expect(inlineArgs[inlineArgs.indexOf("--model") + 1]).toBe("gemini-4-hydrogen-low");

    const planArgs = provider.buildArgs(makeRequest({ mode: "plan" }), cfg);
    expect(planArgs[planArgs.indexOf("--model") + 1]).toBe("gemini-4-neon-high");

    const fallbackInlineArgs = provider.buildArgs(
      makeRequest({ mode: "inline" }),
      makeConfig({ model: "gemini-4-neon-high", inlineModel: "" }),
    );
    expect(fallbackInlineArgs[fallbackInlineArgs.indexOf("--model") + 1]).toBe(
      "gemini-4-neon-high",
    );
  });

  it("formats agy stream-json user input frames with newline", () => {
    const line = formatAgyStreamInputMessage("Rewrite this.");
    expect(line.endsWith("\n")).toBe(true);
    expect(JSON.parse(line)).toEqual({
      event: "user",
      message: { content: "Rewrite this." },
    });
  });

  it("uses 1 isolated turn per agy inline worker to avoid cross-note bleed", () => {
    expect(MAX_INLINE_WORKER_TURNS).toBe(1);
  });

  it("mergeSettings defaults inlineModel to gemini-4-hydrogen-low, keepAgyWarm to true, and preserves empty customCommands", () => {
    const fresh = mergeSettings(null);
    expect(fresh.keepAgyWarm).toBe(true);
    expect(fresh.providers.agy.inlineModel).toBe("gemini-4-hydrogen-low");
    expect(fresh.customCommands.length).toBeGreaterThan(0);

    const legacy = mergeSettings({
      customCommands: [],
      providers: {
        agy: { binaryPath: "", model: "gemini-4-neon-high", extraArgs: "" },
        claude: { binaryPath: "", model: "", extraArgs: "" },
        codex: { binaryPath: "", model: "", extraArgs: "" },
      },
    });
    expect(legacy.keepAgyWarm).toBe(true);
    expect(legacy.providers.agy.inlineModel).toBe("gemini-4-hydrogen-low");
    expect(legacy.customCommands).toEqual([]);

    const explicitSameAsMain = mergeSettings({
      keepAgyWarm: false,
      providers: {
        agy: {
          binaryPath: "",
          model: "gemini-4-neon-high",
          inlineModel: "",
          extraArgs: "",
        },
        claude: { binaryPath: "", model: "", extraArgs: "" },
        codex: { binaryPath: "", model: "", extraArgs: "" },
      },
    });
    expect(explicitSameAsMain.keepAgyWarm).toBe(false);
    expect(explicitSameAsMain.providers.agy.inlineModel).toBe("");
  });
});

describe("ClaudeProvider.buildArgs", () => {
  const provider = new ClaudeProvider();

  it("builds inline mode args with --tools empty string", () => {
    const args = provider.buildArgs(makeRequest({ mode: "inline" }), makeConfig());

    expect(args).toEqual([
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--tools",
      "",
    ]);
  });

  it("builds plan mode args with read-only tools and --json-schema", () => {
    const schema = { type: "object", properties: { operations: { type: "array" } } };
    const args = provider.buildArgs(
      makeRequest({
        mode: "plan",
        jsonSchema: schema,
        systemPrompt: "You are a vault planner.",
      }),
      makeConfig({ model: "claude-sonnet-4-5" }),
    );

    expect(args[args.indexOf("--model") + 1]).toBe("claude-sonnet-4-5");
    expect(args[args.indexOf("--append-system-prompt") + 1]).toBe(
      "You are a vault planner.",
    );
    expect(args[args.indexOf("--json-schema") + 1]).toBe(JSON.stringify(schema));
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Glob,Grep");
  });

  it("builds agent mode args with --permission-mode acceptEdits only when autoApproveAgent is true", () => {
    const withoutAuto = provider.buildArgs(
      makeRequest({ mode: "agent" }),
      makeConfig({ autoApproveAgent: false }),
    );
    expect(withoutAuto).not.toContain("--permission-mode");
    expect(withoutAuto).not.toContain("--tools");

    const withAuto = provider.buildArgs(
      makeRequest({ mode: "agent", sessionId: "sess-99" }),
      makeConfig({ autoApproveAgent: true, extraArgs: "--max-turns 10" }),
    );
    expect(withAuto[withAuto.indexOf("--resume") + 1]).toBe("sess-99");
    expect(withAuto[withAuto.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
    expect(withAuto.slice(-2)).toEqual(["--max-turns", "10"]);
  });
});

describe("CodexProvider.buildArgs", () => {
  const provider = new CodexProvider();

  it("builds inline and plan mode args with read-only sandbox and optional --output-schema", () => {
    const schema = { type: "object" };
    const inlineArgs = provider.buildArgs(
      makeRequest({ mode: "inline", cwd: "/vault/path" }),
      makeConfig({ model: "o4-mini" }),
    );
    expect(inlineArgs).toEqual([
      "exec",
      "--json",
      "--skip-git-repo-check",
      "-C",
      "/vault/path",
      "-m",
      "o4-mini",
      "-s",
      "read-only",
      "-",
    ]);

    const planArgs = provider.buildArgs(
      makeRequest({ mode: "plan", cwd: "/vault/path", jsonSchema: schema }),
      makeConfig(),
      "/tmp/schema.json",
    );
    expect(planArgs[planArgs.indexOf("-s") + 1]).toBe("read-only");
    expect(planArgs[planArgs.indexOf("--output-schema") + 1]).toBe("/tmp/schema.json");
    expect(planArgs[planArgs.length - 1]).toBe("-");

    // Without schemaFilePath, --output-schema should not be emitted
    const noSchemaPathArgs = provider.buildArgs(
      makeRequest({ mode: "plan", jsonSchema: schema }),
      makeConfig(),
    );
    expect(noSchemaPathArgs).not.toContain("--output-schema");
  });

  it("builds agent mode args with workspace-write and --approve-for-me only when autoApproveAgent is true", () => {
    const manualArgs = provider.buildArgs(
      makeRequest({ mode: "agent" }),
      makeConfig({ autoApproveAgent: false }),
    );
    expect(manualArgs[manualArgs.indexOf("-s") + 1]).toBe("workspace-write");
    expect(manualArgs).not.toContain("--approve-for-me");

    const autoArgs = provider.buildArgs(
      makeRequest({ mode: "agent" }),
      makeConfig({ autoApproveAgent: true, extraArgs: "--color never" }),
    );
    expect(autoArgs[autoArgs.indexOf("-s") + 1]).toBe("workspace-write");
    expect(autoArgs).toContain("--approve-for-me");
    expect(autoArgs.slice(-3)).toEqual(["--color", "never", "-"]);
  });

  it("places parent exec options before 'resume <id> -' when sessionId is provided", () => {
    const args = provider.buildArgs(
      makeRequest({ mode: "chat", sessionId: "thread-42", cwd: "/vault" }),
      makeConfig(),
    );

    expect(args[0]).toBe("exec");
    expect(args).toContain("--json");
    expect(args).toContain("--skip-git-repo-check");
    expect(args[args.indexOf("-C") + 1]).toBe("/vault");
    expect(args[args.indexOf("-s") + 1]).toBe("read-only");
    const resumeIdx = args.indexOf("resume");
    expect(resumeIdx).toBeGreaterThan(args.indexOf("-C"));
    expect(args.slice(resumeIdx)).toEqual(["resume", "thread-42", "-"]);
  });
});

describe("prompt-builder", () => {
  describe("stripOuterCodeFence", () => {
    it("strips outer markdown, md, txt, plain, tilde, and unlabeled fences", () => {
      expect(stripOuterCodeFence("```markdown\n# Heading\nBody\n```")).toBe(
        "# Heading\nBody",
      );
      expect(stripOuterCodeFence("```md\r\nLine 1\r\nLine 2\r\n```")).toBe(
        "Line 1\nLine 2",
      );
      expect(stripOuterCodeFence("```\nJust text\n```")).toBe("Just text");
      expect(stripOuterCodeFence("~~~txt\nPlain text\n~~~")).toBe("Plain text");
    });

    it("preserves intentional non-markdown code blocks", () => {
      const py = "```python\ndef add(a, b):\n    return a + b\n```";
      expect(stripOuterCodeFence(py)).toBe(py);
    });

    it("preserves multi-block responses where an inner fence closes early", () => {
      const multi = "```markdown\nBlock A\n```\n\nBetween\n\n```markdown\nBlock B\n```";
      expect(stripOuterCodeFence(multi)).toBe(multi);
    });

    it("strips outer markdown fence even when inner code blocks are present, and honors allowUnlabeled: false", () => {
      const nested = "```markdown\n# Guide\n\n```python\nprint(1)\n```\n\nDone.\n```";
      expect(stripOuterCodeFence(nested)).toBe("# Guide\n\n```python\nprint(1)\n```\n\nDone.");

      const unlabeled = "```\nkeep fence\n```";
      expect(stripOuterCodeFence(unlabeled, { allowUnlabeled: false })).toBe(unlabeled);
    });

    it("returns plain text or empty text unchanged", () => {
      expect(stripOuterCodeFence("")).toBe("");
      expect(stripOuterCodeFence("   ")).toBe("   ");
      expect(stripOuterCodeFence("Regular paragraph.")).toBe("Regular paragraph.");
    });
  });

  describe("buildInlinePrompt", () => {
    it("builds selection scope prompt with surrounding context, retry feedback, and vault instructions", () => {
      const built = buildInlinePrompt({
        instruction: "Make this punchier",
        scope: "selection",
        context: makeNoteContext(),
        vaultInstructions: "Use British spelling.",
        maxContextChars: 4000,
        previousDraft: "Old draft.",
        retryFeedback: "Keep it under 10 words.",
      });

      expect(built.systemPrompt).toContain("ONLY the selected text");
      expect(built.systemPrompt).toContain("# Vault Instructions\nUse British spelling.");
      expect(built.prompt).toContain("File: Projects/Notes.md");
      expect(built.prompt).toContain("## Context Before Selection");
      expect(built.prompt).toContain("<selected_text>Intro paragraph.</selected_text>");
      expect(built.prompt).toContain("## Context After Selection");
      expect(built.prompt).toContain("# Instruction\nMake this punchier");
      expect(built.prompt).toContain("# Previous Draft\nOld draft.");
      expect(built.prompt).toContain("# Revision Feedback");
      expect(built.prompt).toContain("Keep it under 10 words.");
      expect(built.prompt).toContain(
        "Return ONLY the replacement Markdown for the selected text.",
      );
    });

    it("builds cursor scope prompt with <INSERT_HERE> marker and start/end fallbacks", () => {
      const built = buildInlinePrompt({
        instruction: "Write next section",
        scope: "cursor",
        context: makeNoteContext({
          beforeCursor: "",
          afterCursor: "",
          selection: "",
        }),
        maxContextChars: 2000,
      });

      expect(built.systemPrompt).toContain("inserting new Markdown text at the user's cursor");
      expect(built.prompt).toContain("## Context Before Cursor\n(start of note)");
      expect(built.prompt).toContain("## Cursor Position\n<INSERT_HERE>");
      expect(built.prompt).toContain("## Context After Cursor\n(end of note)");
      expect(built.prompt).toContain(
        "Return ONLY the Markdown text to insert at <INSERT_HERE>.",
      );
    });

    it("builds note scope prompt and truncates long content according to maxContextChars", () => {
      const longContent = "A".repeat(2000);
      const built = buildInlinePrompt({
        instruction: "Summarize entire note",
        scope: "note",
        context: makeNoteContext({ content: longContent }),
        maxContextChars: 600,
      });

      expect(built.systemPrompt).toContain("rewriting or editing a full Obsidian Markdown note");
      expect(built.prompt).toContain("## Current Note Content");
      expect(built.prompt).toContain("[... later content omitted ...]");
    });
  });

  describe("buildVaultPlanPrompt", () => {
    it("includes JSON schema guidance, vault structure, active note, and attached notes", () => {
      const built = buildVaultPlanPrompt({
        instruction: "Move inbox items into Projects/",
        context: makeNoteContext(),
        vaultTreeSummary: "Inbox/\nInbox/Idea.md\nProjects/\nProjects/Notes.md",
        attachedNotes: [{ path: "Inbox/Idea.md", content: "# Idea\nBuild plugin." }],
        vaultInstructions: "Never delete daily notes.",
      });

      expect(built.systemPrompt).toContain("VaultOperation");
      expect(built.systemPrompt).toContain("move_note");
      expect(built.systemPrompt).toContain("extract_section");
      expect(built.systemPrompt).toContain("# Vault Instructions\nNever delete daily notes.");
      expect(built.prompt).toContain("# Vault Structure\nInbox/");
      expect(built.prompt).toContain("# Active Note");
      expect(built.prompt).toContain("## Active Selection\nIntro paragraph.");
      expect(built.prompt).toContain("# Attached Notes\n## Inbox/Idea.md");
      expect(built.prompt).toContain("# Request\nMove inbox items into Projects/");
    });
  });

  describe("buildChatPrompt", () => {
    it("switches system rules between read-only mode and agent mode", () => {
      const readOnly = buildChatPrompt({
        userMessage: "What are my open tasks?",
        activeNote: makeNoteContext(),
        attachedNotes: [{ path: "Daily/2026-01-01.md", content: "- [ ] Call Bob" }],
        vaultTreeSummary: "Daily/\nProjects/",
        isAgentMode: false,
      });

      expect(readOnly.systemPrompt).toContain("read-only mode");
      expect(readOnly.systemPrompt).toContain("Do NOT modify files on disk");
      expect(readOnly.prompt).toContain("# Vault Structure");
      expect(readOnly.prompt).toContain("# Active Note");
      expect(readOnly.prompt).toContain("# Attached Notes\n## Daily/2026-01-01.md");
      expect(readOnly.prompt).toContain("# User Message\nWhat are my open tasks?");

      const agent = buildChatPrompt({
        userMessage: "Update task statuses across notes",
        attachedNotes: [],
        vaultInstructions: "Use ISO dates.",
        isAgentMode: true,
      });

      expect(agent.systemPrompt).toContain("Agent Mode");
      expect(agent.systemPrompt).toContain("may inspect and modify vault files");
      expect(agent.systemPrompt).toContain("# Vault Instructions\nUse ISO dates.");
      expect(agent.prompt).not.toContain("# Active Note");
      expect(agent.prompt).not.toContain("# Attached Notes");
    });
  });
});
