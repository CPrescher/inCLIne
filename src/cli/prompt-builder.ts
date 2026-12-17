import type { NoteContextSnapshot } from "../types";

export interface InlinePromptOptions {
  instruction: string;
  scope: "selection" | "cursor" | "note";
  context: NoteContextSnapshot;
  vaultInstructions?: string;
  maxContextChars: number;
  retryFeedback?: string;
  previousDraft?: string;
}

export interface VaultPlanPromptOptions {
  instruction: string;
  context?: NoteContextSnapshot;
  vaultTreeSummary: string;
  attachedNotes: Array<{ path: string; content: string }>;
  vaultInstructions?: string;
}

export interface ChatPromptOptions {
  userMessage: string;
  activeNote?: NoteContextSnapshot;
  attachedNotes: Array<{ path: string; content: string }>;
  vaultTreeSummary?: string;
  vaultInstructions?: string;
  isAgentMode: boolean;
}

export interface BuiltPrompt {
  prompt: string;
  systemPrompt: string;
}

function tailChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  return `[... earlier content omitted ...]\n${text.slice(text.length - maxChars)}`;
}

function headChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n[... later content omitted ...]`;
}

function formatNoteHeader(context: NoteContextSnapshot): string {
  const lines: string[] = [
    `File: ${context.filePath}`,
    `Title: ${context.title}`,
  ];
  if (context.currentHeading) {
    lines.push(`Current Heading: ${context.currentHeading}`);
  }
  if (context.headings.length > 0) {
    lines.push(`Headings: ${context.headings.slice(0, 30).join(" | ")}`);
  }
  return lines.join("\n");
}

function appendVaultInstructions(base: string, vaultInstructions?: string): string {
  const trimmed = vaultInstructions?.trim();
  if (!trimmed) {
    return base;
  }
  return `${base}\n\n# Vault Instructions\n${trimmed}`;
}

/**
 * Builds the prompt and system prompt for inline editing (selection replacement,
 * cursor insertion, or full-note rewrite).
 */
export function buildInlinePrompt(options: InlinePromptOptions): BuiltPrompt {
  const {
    instruction,
    scope,
    context,
    vaultInstructions,
    maxContextChars,
    retryFeedback,
    previousDraft,
  } = options;

  const budget = Math.max(500, maxContextChars);

  const scopeRules =
    scope === "selection"
      ? [
          "You are editing ONLY the selected text inside an Obsidian Markdown note.",
          "Output ONLY the exact replacement Markdown for the selected text.",
          "Do NOT repeat surrounding text before or after the selection.",
        ]
      : scope === "cursor"
        ? [
            "You are inserting new Markdown text at the user's cursor inside an Obsidian note.",
            "Output ONLY the exact Markdown text to insert at the cursor position.",
            "Do NOT repeat surrounding text that already exists before or after the cursor.",
          ]
        : [
            "You are rewriting or editing a full Obsidian Markdown note.",
            "Output ONLY the complete updated Markdown content of the note.",
            "Preserve YAML frontmatter unless the instruction explicitly asks to change it.",
          ];

  const baseSystemPrompt = [
    ...scopeRules,
    "Note excerpts are wrapped in XML delimiter tags (<before_cursor>, <selected_text>, <after_cursor>, <current_note>) to preserve exact whitespace and boundaries; never output those XML wrapper tags.",
    "Do NOT call any tools, do NOT read or modify files on disk, and do NOT run shell commands. Everything you need is provided in this prompt — respond immediately with ONLY the requested Markdown text.",
    "Preserve Obsidian Markdown conventions (wikilinks [[Note]], embeds ![[...]], tags #tag, callouts, and list indentation).",
    "Do NOT include any conversational preamble, explanations, commentary, or outer triple-backtick markdown fences wrapping your entire response.",
  ].join("\n");

  const systemPrompt = appendVaultInstructions(baseSystemPrompt, vaultInstructions);

  const sections: string[] = [];
  sections.push(`# Note Context\n${formatNoteHeader(context)}`);

  if (scope === "selection") {
    const selectionLen = context.selection.length;
    const surroundingBudget = Math.min(Math.max(400, budget - selectionLen), 2400);
    const halfBudget = Math.floor(surroundingBudget / 2);

    const before = tailChars(context.beforeCursor, halfBudget);
    const after = headChars(context.afterCursor, halfBudget);

    if (before) {
      sections.push(`## Context Before Selection\n<before_cursor>${before}</before_cursor>`);
    }
    sections.push(`## Selected Text to Replace\n<selected_text>${context.selection}</selected_text>`);
    if (after) {
      sections.push(`## Context After Selection\n<after_cursor>${after}</after_cursor>`);
    }
  } else if (scope === "cursor") {
    const halfBudget = Math.floor(budget / 2);
    const before = tailChars(context.beforeCursor, halfBudget);
    const after = headChars(context.afterCursor, halfBudget);

    sections.push(
      before
        ? `## Context Before Cursor\n<before_cursor>${before}</before_cursor>`
        : "## Context Before Cursor\n(start of note)",
    );
    sections.push("## Cursor Position\n<INSERT_HERE>");
    sections.push(
      after
        ? `## Context After Cursor\n<after_cursor>${after}</after_cursor>`
        : "## Context After Cursor\n(end of note)",
    );
  } else {
    const content = headChars(context.content, budget);
    sections.push(`## Current Note Content\n<current_note>${content}</current_note>`);
  }

  sections.push(`# Instruction\n${instruction.trim()}`);

  if (previousDraft && previousDraft.trim().length > 0) {
    sections.push(`# Previous Draft\n${previousDraft}`);
  }

  if (retryFeedback && retryFeedback.trim().length > 0) {
    sections.push(
      `# Revision Feedback\nRevise the output to address this feedback:\n${retryFeedback.trim()}`,
    );
  }

  const reminder =
    scope === "selection"
      ? "Return ONLY the replacement Markdown for the selected text."
      : scope === "cursor"
        ? "Return ONLY the Markdown text to insert at <INSERT_HERE>."
        : "Return ONLY the complete updated note Markdown.";

  sections.push(reminder);

  return {
    prompt: sections.join("\n\n"),
    systemPrompt,
  };
}

/**
 * Builds the prompt and system prompt for generating a structured VaultActionPlan JSON.
 */
export function buildVaultPlanPrompt(options: VaultPlanPromptOptions): BuiltPrompt {
  const { instruction, context, vaultTreeSummary, attachedNotes, vaultInstructions } = options;

  const baseSystemPrompt = [
    "You are an expert Obsidian vault organizer.",
    "Analyze the user's request and vault context, and produce a safe, minimal, concrete execution plan as a single valid JSON object.",
    "Do NOT wrap the JSON in markdown code fences and do NOT include any prose outside the JSON object.",
    "",
    "The JSON object MUST match this exact schema:",
    "{",
    '  "summary": "Brief human-readable summary of the planned changes",',
    '  "operations": [ ...VaultOperation ]',
    "}",
    "",
    "Supported VaultOperation shapes:",
    '1. move_note: { "type": "move_note", "fromPath": "old/path.md", "toPath": "new/path.md", "reason": "..." }',
    '2. create_note: { "type": "create_note", "path": "folder/note.md", "content": "...", "reason": "..." }',
    '3. extract_section: { "type": "extract_section", "sourcePath": "a.md", "sectionExcerpt": "exact text to extract", "targetPath": "b.md", "targetHeading": "optional heading", "replaceWithLink": true, "newTargetContent": "...", "reason": "..." }',
    '4. append_to_note: { "type": "append_to_note", "targetPath": "note.md", "heading": "optional heading", "content": "...", "reason": "..." }',
    '5. update_frontmatter: { "type": "update_frontmatter", "path": "note.md", "set": { "key": "value" }, "remove": ["oldKey"], "reason": "..." }',
    '6. edit_note: { "type": "edit_note", "path": "note.md", "updatedContent": "full updated markdown", "reason": "..." }',
    "",
    "Rules:",
    "- Use vault-relative paths with forward slashes (e.g. 'Projects/Roadmap.md').",
    "- Preserve existing Obsidian wikilinks, tags, and frontmatter.",
    "- Only reference existing notes from the vault tree or notes created earlier in the same plan.",
    "- If no changes are needed, return an empty operations array with an explanation in summary.",
  ].join("\n");

  const systemPrompt = appendVaultInstructions(baseSystemPrompt, vaultInstructions);

  const sections: string[] = [];

  if (vaultTreeSummary.trim()) {
    sections.push(`# Vault Structure\n${vaultTreeSummary.trim()}`);
  }

  if (context) {
    const activeLines = [formatNoteHeader(context)];
    if (context.selection.trim()) {
      activeLines.push(`\n## Active Selection\n${context.selection}`);
    }
    activeLines.push(`\n## Active Note Content\n${context.content}`);
    sections.push(`# Active Note\n${activeLines.join("\n")}`);
  }

  if (attachedNotes.length > 0) {
    const formattedNotes = attachedNotes
      .map((note) => `## ${note.path}\n${note.content}`)
      .join("\n\n---\n\n");
    sections.push(`# Attached Notes\n${formattedNotes}`);
  }

  sections.push(`# Request\n${instruction.trim()}`);

  return {
    prompt: sections.join("\n\n"),
    systemPrompt,
  };
}

/**
 * Builds the prompt and system prompt for sidebar chat in either read-only/plan mode
 * or agent mode.
 */
export function buildChatPrompt(options: ChatPromptOptions): BuiltPrompt {
  const {
    userMessage,
    activeNote,
    attachedNotes,
    vaultTreeSummary,
    vaultInstructions,
    isAgentMode,
  } = options;

  const modeRules = isAgentMode
    ? [
        "You are an AI assistant running in Agent Mode inside the user's Obsidian vault directory.",
        "You may inspect and modify vault files when needed to fulfill the user's request.",
        "Preserve Obsidian Markdown formatting, YAML frontmatter, tags, and [[wikilinks]].",
        "Summarize any file edits, creations, or moves clearly in your final response.",
      ]
    : [
        "You are an AI assistant helping the user with their Obsidian vault in read-only mode.",
        "Do NOT modify files on disk. Provide clear, concise, Obsidian-friendly Markdown responses.",
        "When suggesting edits or new notes, present them clearly so the user can review or apply them.",
      ];

  const systemPrompt = appendVaultInstructions(modeRules.join("\n"), vaultInstructions);

  const sections: string[] = [];

  if (vaultTreeSummary && vaultTreeSummary.trim()) {
    sections.push(`# Vault Structure\n${vaultTreeSummary.trim()}`);
  }

  if (activeNote) {
    const parts = [formatNoteHeader(activeNote)];
    if (activeNote.selection.trim()) {
      parts.push(`\n## Current Selection\n${activeNote.selection}`);
    }
    if (activeNote.content.trim()) {
      parts.push(`\n## Active Note Content\n${activeNote.content}`);
    }
    sections.push(`# Active Note\n${parts.join("\n")}`);
  }

  if (attachedNotes.length > 0) {
    const formatted = attachedNotes
      .map((note) => `## ${note.path}\n${note.content}`)
      .join("\n\n---\n\n");
    sections.push(`# Attached Notes\n${formatted}`);
  }

  sections.push(`# User Message\n${userMessage.trim()}`);

  return {
    prompt: sections.join("\n\n"),
    systemPrompt,
  };
}

const EXPLICIT_MARKDOWN_LANGS = new Set(["markdown", "md"]);
const UNLABELED_PLAIN_LANGS = new Set(["", "text", "txt", "plain"]);
const ASCII_DIAGRAM_RE = /[┌┐└┘│─├┤┬┴┼╔╗╚╝║═]|^\s*\+[-+]+\+\s*$/m;

export interface StripOuterCodeFenceOptions {
  allowUnlabeled?: boolean;
}

/**
 * Strips an accidental outer Markdown code fence (e.g., ```markdown ... ```)
 * when a CLI wraps the entire inline output in one, while preserving intentional
 * non-markdown code blocks (e.g., ```python), diagrams, and multi-block responses.
 */
export function stripOuterCodeFence(
  text: string,
  options?: StripOuterCodeFenceOptions,
): string {
  const normalized = text.replace(/\r\n/g, "\n");
  const trimmed = normalized.trim();
  if (!trimmed) {
    return text;
  }

  const lines = trimmed.split("\n");
  if (lines.length < 2) {
    return text;
  }

  const openMatch = /^(`{3,}|~{3,})\s*([^\s`~]*)\s*$/.exec(lines[0]);
  if (!openMatch) {
    return text;
  }

  const fenceMarker = openMatch[1];
  const fenceChar = fenceMarker[0];
  const fenceLen = fenceMarker.length;
  const infoLang = (openMatch[2] ?? "").toLowerCase();

  const isExplicitMarkdown = EXPLICIT_MARKDOWN_LANGS.has(infoLang);
  const isUnlabeledPlain = UNLABELED_PLAIN_LANGS.has(infoLang);

  if (!isExplicitMarkdown && !isUnlabeledPlain) {
    return text;
  }

  if (isUnlabeledPlain && options?.allowUnlabeled === false) {
    return text;
  }

  const closeLine = lines[lines.length - 1];
  const closeRegex = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}\\s*$`);
  if (!closeRegex.test(closeLine)) {
    return text;
  }

  // Track nested inner code blocks so an inner ```python ... ``` doesn't abort stripping
  // while still preserving top-level multi-block responses where the outer fence closes early.
  let innerFence: { char: string; len: number } | null = null;
  for (let i = 1; i < lines.length - 1; i++) {
    const line = lines[i];
    if (innerFence !== null) {
      const innerCloseRegex = new RegExp(
        `^ {0,3}${innerFence.char}{${innerFence.len},}\\s*$`,
      );
      if (innerCloseRegex.test(line)) {
        innerFence = null;
      }
      continue;
    }

    const innerOpenMatch = /^ {0,3}(`{3,}|~{3,})\s*([^\s`~].*)$/.exec(line);
    if (innerOpenMatch) {
      const marker = innerOpenMatch[1];
      const info = innerOpenMatch[2];
      if (marker[0] !== "`" || !info.includes("`")) {
        innerFence = { char: marker[0], len: marker.length };
        continue;
      }
    }

    if (closeRegex.test(line)) {
      return text;
    }
  }

  if (innerFence !== null) {
    return text;
  }

  const innerContent = lines.slice(1, -1).join("\n");
  if (isUnlabeledPlain && ASCII_DIAGRAM_RE.test(innerContent)) {
    return text;
  }

  return innerContent;
}
