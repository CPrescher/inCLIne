import { promises as fs } from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { App, FileSystemAdapter, MarkdownView, Notice } from "obsidian";
import type { EditorView } from "@codemirror/view";
import type {
  CliRunResult,
  CliStreamEvent,
  DiffHunk,
  FileChangeSummary,
  LocalCliSettings,
  NoteContextSnapshot,
  ProviderId,
  VaultActionPlan,
} from "../types";
import { CliExecutionError, ProviderRegistry } from "../cli/provider";
import {
  buildInlinePrompt,
  buildVaultPlanPrompt,
  stripOuterCodeFence,
} from "../cli/prompt-builder";
import {
  buildVaultTreeSummary,
  collectActiveNoteContext,
  extractMentionedNotes,
  readVaultInstructions,
  resolveNoteAttachments,
} from "../vault/context-collector";
import {
  VAULT_ACTION_PLAN_JSON_SCHEMA,
  formatOperationSummary,
  parseVaultActionPlan,
} from "../vault/action-plan-schema";
import {
  PlanExecutionResult,
  createObsidianVaultAdapter,
  executeVaultActionPlan,
} from "../vault/plan-executor";
import { computeDiffHunks } from "./diff-engine";
import { ChangeTracker } from "./change-tracker";
import {
  getStreamingRange,
  setStreamingIndicatorEffect,
  setTrackChangesEffect,
  syncHunksToView,
  updateStreamingPreviewEffect,
} from "./track-changes-extension";

const IGNORED_FS_DIRS = new Set([".obsidian", ".trash", ".git", "node_modules"]);

export interface InlineRetryContext {
  filePath: string;
  instruction: string;
  scope: "selection" | "cursor" | "note";
  providerId: ProviderId;
  label?: string;
  previousDraft: string;
  originalText: string;
}

export interface RunningStatus {
  running: boolean;
  providerId?: ProviderId;
  label?: string;
}

export interface InlineEditOptions {
  view: MarkdownView;
  instruction: string;
  scope: "selection" | "cursor" | "note";
  providerId?: ProviderId;
  label?: string;
  retryFeedback?: string;
  previousDraft?: string;
  replaceHunk?: DiffHunk;
  explicitRange?: {
    from: number;
    to: number;
    originalText: string;
  };
}

export interface VaultPlanOptions {
  view?: MarkdownView | null;
  instruction: string;
  providerId?: ProviderId;
  extraAttachments?: string[];
  signal?: AbortSignal;
}

export interface FullAgentTaskOptions {
  prompt: string;
  systemPrompt?: string;
  providerId?: ProviderId;
  sessionId?: string;
  onEvent?: (ev: CliStreamEvent) => void;
  signal?: AbortSignal;
  label?: string;
}

export function getEditorView(view: MarkdownView): EditorView | null {
  const editor = view.editor as unknown as { cm?: EditorView } | undefined;
  return editor?.cm ?? null;
}

export function isCmAttached(cm: EditorView | null): cm is EditorView {
  return Boolean(cm && cm.dom?.isConnected);
}

export function getVaultBasePath(app: App): string {
  const adapter = app.vault.adapter;
  if (adapter instanceof FileSystemAdapter) {
    return adapter.getBasePath();
  }
  const maybeFs = adapter as unknown as { getBasePath?: () => string };
  if (typeof maybeFs.getBasePath === "function") {
    return maybeFs.getBasePath();
  }
  return process.cwd();
}

export function interpolatePromptTemplate(
  template: string,
  context: NoteContextSnapshot | null
): string {
  const selection = context?.selection ?? "";
  const noteTitle = context?.title ?? "";
  const heading = context?.currentHeading ?? "";
  return template.replace(
    /\{\{\s*(selection|note_title|heading)\s*\}\}/gi,
    (_match, key: string) => {
      switch (key.toLowerCase()) {
        case "selection":
          return selection;
        case "note_title":
          return noteTitle;
        case "heading":
          return heading;
        default:
          return "";
      }
    }
  );
}

/**
 * Resolves the enclosing paragraph (bounded by blank lines) around `offset`,
 * falling back to the current line if the cursor sits on a blank line.
 */
function findParagraphOrLineRange(
  content: string,
  offset: number
): { from: number; to: number } {
  const clamped = Math.max(0, Math.min(offset, content.length));

  // Find current line bounds first
  const lineStart =
    clamped === 0 ? 0 : content.lastIndexOf("\n", clamped - 1) + 1;
  const nextNewline = content.indexOf("\n", clamped);
  const lineEnd = nextNewline === -1 ? content.length : nextNewline;

  // If current line is empty/whitespace, just return the line bounds
  if (content.slice(lineStart, lineEnd).trim().length === 0) {
    return { from: lineStart, to: lineEnd };
  }

  // Expand upwards until a blank line or start of document
  let paraStart = lineStart;
  while (paraStart > 0) {
    const prevLineEnd = paraStart - 1; // index of '\n'
    const prevLineStart =
      prevLineEnd === 0 ? 0 : content.lastIndexOf("\n", prevLineEnd - 1) + 1;
    const prevLine = content.slice(prevLineStart, prevLineEnd);
    if (prevLine.trim().length === 0) {
      break;
    }
    paraStart = prevLineStart;
  }

  // Expand downwards until a blank line or end of document
  let paraEnd = lineEnd;
  while (paraEnd < content.length) {
    const nextLineStart = paraEnd + 1;
    const followingNewline = content.indexOf("\n", nextLineStart);
    const nextLineEnd =
      followingNewline === -1 ? content.length : followingNewline;
    const nextLine = content.slice(nextLineStart, nextLineEnd);
    if (nextLine.trim().length === 0) {
      break;
    }
    paraEnd = nextLineEnd;
  }

  return { from: paraStart, to: paraEnd };
}

function isAbortError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof CliExecutionError && err.aborted) return true;
  if (err instanceof Error && err.name === "AbortError") return true;
  return false;
}

function normalizeEolAndBom(text: string): string {
  const stripped = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return stripped.replace(/\r\n/g, "\n");
}

function normalizeInlineOutput(
  rawText: string,
  originalText: string,
  instruction: string,
  scope: "selection" | "cursor" | "note"
): string {
  const allowUnlabeled =
    !originalText.trimStart().startsWith("```") &&
    !/\b(code block|diagram|ascii|fence)\b/i.test(instruction);

  let text = stripOuterCodeFence(rawText.replace(/\r\n/g, "\n"), {
    allowUnlabeled,
  });

  if (scope === "cursor") {
    return text.replace(/\n+$/, "");
  }

  const origNewlineMatch = /\n+$/.exec(originalText);
  if (origNewlineMatch) {
    const withoutTrailingNl = text.replace(/\n+$/, "");
    text = withoutTrailingNl + origNewlineMatch[0];
  } else {
    text = text.replace(/\n+$/, "");
    const origSpaceMatch = /[ \t]+$/.exec(originalText);
    if (origSpaceMatch && !/[ \t]+$/.test(text)) {
      text = text + origSpaceMatch[0];
    }
  }

  return text;
}

function isExplicitDeletionInstruction(instruction: string): boolean {
  const lower = instruction.toLowerCase();
  if (/\b(do not|don't|never|avoid|without)\s+(delete|remove|clear|erase)\b/.test(lower)) {
    return false;
  }
  return /^\s*(delete|remove|clear|erase)\b/i.test(lower);
}

async function readDiskMarkdownFiles(
  basePath: string,
  configDir?: string
): Promise<Array<{ path: string; content: string }>> {
  const results: Array<{ path: string; content: string }> = [];
  const normalizedConfigDir = configDir?.replace(/^\/+|\/+$/g, "");

  const walk = async (currentDir: string): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (IGNORED_FS_DIRS.has(entry.name)) {
        continue;
      }
      if (normalizedConfigDir && entry.name === normalizedConfigDir) {
        continue;
      }
      if (entry.name.startsWith(".")) {
        continue;
      }

      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        try {
          const raw = await fs.readFile(fullPath, "utf8");
          const relPath = path.relative(basePath, fullPath).split(path.sep).join("/");
          results.push({ path: relPath, content: normalizeEolAndBom(raw) });
        } catch {
          // Skip unreadable files
        }
      }
    }
  };

  await walk(basePath);
  return results;
}

export class InlineActionRunner {
  private readonly app: App;
  private readonly getSettings: () => LocalCliSettings;
  private readonly registry: ProviderRegistry;
  private readonly changeTracker: ChangeTracker;
  private readonly onStatusChange?: (status: RunningStatus) => void;

  private activeController: AbortController | null = null;
  private status: RunningStatus = { running: false };
  private readonly retryContexts = new Map<string, InlineRetryContext>();

  constructor(
    app: App,
    getSettings: () => LocalCliSettings,
    registry: ProviderRegistry,
    changeTracker: ChangeTracker,
    onStatusChange?: (status: RunningStatus) => void
  ) {
    this.app = app;
    this.getSettings = getSettings;
    this.registry = registry;
    this.changeTracker = changeTracker;
    this.onStatusChange = onStatusChange;
  }

  getStatus(): RunningStatus {
    return { ...this.status };
  }

  private setStatus(next: RunningStatus): void {
    this.status = next;
    this.onStatusChange?.(this.getStatus());
  }

  getRetryContext(hunkId: string): InlineRetryContext | undefined {
    return this.retryContexts.get(hunkId);
  }

  deleteRetryContext(hunkId: string): void {
    this.retryContexts.delete(hunkId);
  }

  clearRetryContextsForFile(filePath: string): void {
    for (const [id, ctx] of this.retryContexts.entries()) {
      if (ctx.filePath === filePath) {
        this.retryContexts.delete(id);
      }
    }
  }

  abortActive(): boolean {
    if (!this.activeController) {
      return false;
    }
    this.activeController.abort();
    return true;
  }

  getVaultBasePath(): string {
    return getVaultBasePath(this.app);
  }

  syncOpenMarkdownViews(targetPath?: string): void {
    const leaves = this.app.workspace.getLeavesOfType("markdown");
    for (const leaf of leaves) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView) || !view.file) {
        continue;
      }
      if (targetPath && view.file.path !== targetPath) {
        continue;
      }
      if (view.getMode() !== "source") {
        continue;
      }
      const cm = getEditorView(view);
      if (!isCmAttached(cm)) {
        continue;
      }
      const filePath = view.file.path;
      const summary = this.changeTracker.getFileSummary(filePath);
      if (summary?.afterContent !== undefined) {
        const expected = normalizeEolAndBom(summary.afterContent);
        const liveDoc = cm.state.doc.toString();
        // Wait until Obsidian finishes asynchronously reloading disk modifications
        // before pushing post-edit hunks into CM6, unless the view already holds them.
        if (
          liveDoc !== expected &&
          summary.beforeContent !== undefined &&
          liveDoc === normalizeEolAndBom(summary.beforeContent)
        ) {
          continue;
        }
      }
      const hunks = summary ? summary.hunks : [];
      syncHunksToView(cm, hunks, filePath);
    }
  }

  private async flushOpenMarkdownViews(): Promise<void> {
    const leaves = this.app.workspace.getLeavesOfType("markdown");
    for (const leaf of leaves) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView)) {
        continue;
      }
      const dirty = (view as unknown as { dirty?: boolean }).dirty;
      if (dirty === false) {
        continue;
      }
      try {
        await view.save();
      } catch {
        // Ignore save errors on read-only/missing views
      }
    }
  }

  async runInlineEdit(options: InlineEditOptions): Promise<void> {
    const {
      view,
      instruction,
      scope,
      label,
      retryFeedback,
      previousDraft,
      replaceHunk,
      explicitRange,
    } = options;

    // Ensure Live Preview / Source mode when invoked from Reading View
    if (view.getMode() === "preview") {
      const state = view.getState();
      await view.setState(
        { ...state, mode: "source", source: false },
        { history: false }
      );
    }

    const context = collectActiveNoteContext(this.app, view);
    if (!context) {
      new Notice("Open a Markdown note before running an inline CLI edit.");
      return;
    }

    const settings = this.getSettings();
    const providerId = options.providerId ?? settings.defaultProvider;
    const provider = this.registry.get(providerId);
    const providerConfig = settings.providers[providerId];
    const effectiveLabel = label ?? `AI (${providerId})`;
    const cm = getEditorView(view);

    let from: number;
    let to: number;
    let expectedDocSlice: string;
    let originalText: string;

    if (replaceHunk) {
      const doc = cm?.state.doc;
      const docLen = doc ? doc.length : context.content.length;
      from = Math.max(0, Math.min(replaceHunk.from, docLen));
      to = Math.max(from, Math.min(replaceHunk.to, docLen));
      expectedDocSlice = doc ? doc.sliceString(from, to) : context.content.slice(from, to);
      originalText = replaceHunk.originalText;
    } else if (explicitRange) {
      from = Math.max(0, Math.min(explicitRange.from, context.content.length));
      to = Math.max(from, Math.min(explicitRange.to, context.content.length));
      expectedDocSlice = context.content.slice(from, to);
      originalText = explicitRange.originalText;
    } else if (scope === "selection") {
      if (context.selection.length > 0) {
        from = context.selectionFrom;
        to = context.selectionTo;
        expectedDocSlice = context.selection;
        originalText = context.selection;
      } else {
        const range = findParagraphOrLineRange(context.content, context.cursorOffset);
        from = range.from;
        to = range.to;
        expectedDocSlice = context.content.slice(from, to);
        originalText = expectedDocSlice;
      }
    } else if (scope === "cursor") {
      from = context.cursorOffset;
      to = context.cursorOffset;
      expectedDocSlice = "";
      originalText = "";
    } else {
      if (context.content.length > settings.maxContextChars) {
        new Notice(
          `Note is ${context.content.length.toLocaleString()} chars, exceeding the ${settings.maxContextChars.toLocaleString()}-char context limit. Select a section to rewrite or raise Max context in Settings.`,
          8000
        );
        return;
      }
      from = 0;
      to = context.content.length;
      expectedDocSlice = context.content;
      originalText = context.content;
    }

    const adjustedContext: NoteContextSnapshot = {
      ...context,
      selection: originalText,
      selectionFrom: from,
      selectionTo: to,
      cursorOffset: scope === "cursor" ? from : to,
      beforeCursor: context.content.slice(0, from),
      afterCursor: context.content.slice(to),
    };

    const resolvedInstruction = interpolatePromptTemplate(instruction, adjustedContext);

    // Register active controller BEFORE any async preparation so cancellation
    // or a subsequent request cleanly supersedes this one.
    if (this.activeController) {
      this.activeController.abort();
    }
    const controller = new AbortController();
    const runId = `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    this.activeController = controller;
    this.setStatus({ running: true, providerId, label: effectiveLabel });

    const onCancel = (): void => {
      controller.abort();
    };

    let streamingText = "";
    let lastStepHint = "";
    let lastDispatchAt = 0;

    const dispatchPreviewUpdate = (force = false): void => {
      if (!isCmAttached(cm)) return;
      if (this.activeController !== controller || controller.signal.aborted) return;
      const now = Date.now();
      if (!force && now - lastDispatchAt < 80) {
        return;
      }
      lastDispatchAt = now;
      const previewText = streamingText || lastStepHint;
      cm.dispatch({
        effects: updateStreamingPreviewEffect.of({
          runId,
          previewText,
        }),
      });
    };

    if (isCmAttached(cm)) {
      cm.dispatch({
        effects: setStreamingIndicatorEffect.of({
          runId,
          from,
          to,
          label: effectiveLabel,
          provider: providerId,
          previewText: "",
          onCancel,
        }),
      });
    }

    try {
      const vaultInstructions = settings.includeVaultInstructions
        ? await readVaultInstructions(this.app)
        : undefined;

      if (controller.signal.aborted || this.activeController !== controller) {
        return;
      }

      const { prompt, systemPrompt } = buildInlinePrompt({
        instruction: resolvedInstruction,
        scope,
        context: adjustedContext,
        vaultInstructions,
        maxContextChars: settings.maxContextChars,
        retryFeedback,
        previousDraft,
      });

      const result = await provider.run(
        {
          prompt,
          systemPrompt,
          mode: "inline",
          cwd: os.tmpdir(),
          timeoutMs: settings.timeoutSeconds * 1000,
        },
        providerConfig,
        (ev: CliStreamEvent) => {
          if (ev.type === "delta" && ev.text) {
            streamingText += ev.text;
            dispatchPreviewUpdate(false);
          } else if (ev.type === "step" && ev.stepName) {
            lastStepHint = ev.stepName;
            dispatchPreviewUpdate(false);
          } else if (ev.type === "tool_use" && ev.toolName) {
            lastStepHint = `Using ${ev.toolName}…`;
            dispatchPreviewUpdate(false);
          }
        },
        controller.signal
      );

      if (controller.signal.aborted || this.activeController !== controller) {
        return;
      }

      if (view.file?.path !== context.filePath) {
        new Notice(
          `Inline edit cancelled because the active tab switched away from ${context.filePath}.`,
          6000
        );
        return;
      }

      const newText = normalizeInlineOutput(
        result.text,
        originalText,
        instruction,
        scope
      );

      if (newText.trim().length === 0 && !isExplicitDeletionInstruction(instruction)) {
        new Notice(
          `CLI (${providerId}) returned an empty response. Check Developer Console or try again.`
        );
        if (result.stderr.trim()) {
          console.warn(
            `[inCLIne] Empty response from ${providerId}. stderr:`,
            result.stderr
          );
        }
        return;
      }

      let liveFrom = from;
      let liveTo = to;
      if (isCmAttached(cm)) {
        const mappedRange = getStreamingRange(cm, runId);
        if (mappedRange) {
          liveFrom = mappedRange.from;
          liveTo = mappedRange.to;
        } else {
          const len = cm.state.doc.length;
          liveFrom = Math.max(0, Math.min(from, len));
          liveTo = Math.max(liveFrom, Math.min(to, len));
        }

        const currentSlice = cm.state.doc.sliceString(liveFrom, liveTo);
        if (currentSlice !== expectedDocSlice) {
          new Notice(
            "Target text changed while CLI was generating — skipped applying to prevent corruption.",
            7000
          );
          return;
        }
      }

      if (settings.showTrackChanges) {
        const hunks = computeDiffHunks({
          filePath: context.filePath,
          originalText,
          newText,
          baseOffset: liveFrom,
          mode: "applied",
          label: effectiveLabel,
        });

        if (hunks.length === 0) {
          new Notice("No changes suggested by CLI.");
          return;
        }

        // Remove any prior unresolved hunks overlapping the replaced range so
        // no zombie zero-width hunks survive in the tracker.
        const existingHunks = this.changeTracker.getHunksForFile(context.filePath);
        const shiftDelta = newText.length - (liveTo - liveFrom);
        const survivingHunks: DiffHunk[] = [];
        for (const existing of existingHunks) {
          if (replaceHunk && existing.id === replaceHunk.id) {
            this.retryContexts.delete(existing.id);
            continue;
          }
          const overlaps =
            existing.from === existing.to
              ? existing.from >= liveFrom && existing.from <= liveTo
              : existing.from < liveTo && liveFrom < existing.to;
          if (overlaps) {
            this.retryContexts.delete(existing.id);
            continue;
          }
          if (existing.from >= liveTo) {
            survivingHunks.push({
              ...existing,
              from: existing.from + shiftDelta,
              to: existing.to + shiftDelta,
            });
          } else {
            survivingHunks.push(existing);
          }
        }

        const mergedHunks = [...survivingHunks, ...hunks].sort(
          (a, b) => a.from - b.from || a.to - b.to
        );

        for (const hunk of hunks) {
          this.retryContexts.set(hunk.id, {
            filePath: context.filePath,
            instruction: resolvedInstruction,
            scope,
            providerId,
            label: effectiveLabel,
            previousDraft: hunk.newText,
            originalText: hunk.originalText,
          });
        }

        // Apply replacement + update Track Changes decorations atomically in one CM6 transaction
        if (isCmAttached(cm)) {
          cm.dispatch({
            changes: { from: liveFrom, to: liveTo, insert: newText },
            effects: [
              setStreamingIndicatorEffect.of(null),
              setTrackChangesEffect.of({
                filePath: context.filePath,
                hunks: mergedHunks,
              }),
            ],
          });
        } else {
          const editor = view.editor;
          const fromPos = editor.offsetToPos(liveFrom);
          const toPos = editor.offsetToPos(liveTo);
          editor.replaceRange(newText, fromPos, toPos);
        }

        this.changeTracker.updateFileHunks(context.filePath, mergedHunks);
        this.syncOpenMarkdownViews(context.filePath);
      } else if (isCmAttached(cm)) {
        cm.dispatch({
          changes: { from: liveFrom, to: liveTo, insert: newText },
          effects: setStreamingIndicatorEffect.of(null),
        });
      } else {
        const editor = view.editor;
        const fromPos = editor.offsetToPos(liveFrom);
        const toPos = editor.offsetToPos(liveTo);
        editor.replaceRange(newText, fromPos, toPos);
      }
    } catch (err) {
      if (controller.signal.aborted || isAbortError(err)) {
        new Notice("inCLIne generation cancelled.");
      } else {
        const message = err instanceof Error ? err.message : String(err);
        new Notice(`inCLIne (${providerId}) failed: ${message}`, 9000);
      }
    } finally {
      if (this.activeController === controller) {
        if (isCmAttached(cm)) {
          cm.dispatch({
            effects: setStreamingIndicatorEffect.of(null),
          });
        }
        this.activeController = null;
        this.setStatus({ running: false });
      }
    }
  }

  async runVaultPlan(options: VaultPlanOptions): Promise<VaultActionPlan | null> {
    const settings = this.getSettings();
    const providerId = options.providerId ?? settings.defaultProvider;
    const provider = this.registry.get(providerId);
    const providerConfig = settings.providers[providerId];

    if (this.activeController) {
      this.activeController.abort();
    }
    const controller = new AbortController();
    const onExternalAbort = (): void => controller.abort();
    if (options.signal) {
      if (options.signal.aborted) {
        controller.abort();
      } else {
        options.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }
    this.activeController = controller;
    this.setStatus({
      running: true,
      providerId,
      label: "Planning vault changes",
    });

    const notice = new Notice(`Planning vault changes with ${providerId}…`, 0);

    try {
      const context = options.view
        ? collectActiveNoteContext(this.app, options.view) ?? undefined
        : undefined;
      const vaultTreeSummary = buildVaultTreeSummary(this.app);
      const vaultInstructions = settings.includeVaultInstructions
        ? await readVaultInstructions(this.app)
        : undefined;

      const mentioned = extractMentionedNotes(options.instruction);
      const allRefs = [...(options.extraAttachments ?? []), ...mentioned];
      const attachedNotes = await resolveNoteAttachments(
        this.app,
        allRefs,
        settings.maxContextChars,
        context?.filePath ?? ""
      );

      if (controller.signal.aborted || this.activeController !== controller) {
        return null;
      }

      const resolvedInstruction = interpolatePromptTemplate(
        options.instruction,
        context ?? null
      );

      const { prompt, systemPrompt } = buildVaultPlanPrompt({
        instruction: resolvedInstruction,
        context,
        vaultTreeSummary,
        attachedNotes,
        vaultInstructions,
      });

      const result = await provider.run(
        {
          prompt,
          systemPrompt,
          mode: "plan",
          cwd: this.getVaultBasePath(),
          jsonSchema: VAULT_ACTION_PLAN_JSON_SCHEMA,
          timeoutMs: settings.timeoutSeconds * 1000,
        },
        providerConfig,
        () => {
          // Progress is reflected in status bar
        },
        controller.signal
      );

      const parsed = parseVaultActionPlan(result.text);
      if (!parsed.ok) {
        new Notice(`Could not parse vault plan: ${parsed.error}`, 9000);
        return null;
      }

      return parsed.plan;
    } catch (err) {
      if (controller.signal.aborted || isAbortError(err)) {
        new Notice("Vault planning cancelled.");
      } else {
        const message = err instanceof Error ? err.message : String(err);
        new Notice(`Vault planning (${providerId}) failed: ${message}`, 9000);
      }
      return null;
    } finally {
      notice.hide();
      if (options.signal) {
        options.signal.removeEventListener("abort", onExternalAbort);
      }
      if (this.activeController === controller) {
        this.activeController = null;
        this.setStatus({ running: false });
      }
    }
  }

  async applyVaultPlan(
    plan: VaultActionPlan,
    selectedIndices: number[]
  ): Promise<PlanExecutionResult> {
    await this.flushOpenMarkdownViews();

    const indexSet = new Set(selectedIndices);
    const selectedOps = plan.operations.filter((_, idx) => indexSet.has(idx));

    const result = await executeVaultActionPlan(
      createObsidianVaultAdapter(this.app),
      selectedOps
    );

    for (const record of result.records) {
      if (record.status !== "applied") {
        continue;
      }

      const op = record.operation;
      const summaryTitle = formatOperationSummary(op).title;

      switch (op.type) {
        case "move_note": {
          if (record.secondaryPath && record.affectedPath) {
            this.changeTracker.recordMovedFile(
              record.secondaryPath,
              record.affectedPath
            );
          }
          break;
        }
        case "create_note": {
          if (record.affectedPath) {
            this.changeTracker.recordCreatedFile(
              record.affectedPath,
              record.afterContent ?? ""
            );
          }
          break;
        }
        case "extract_section": {
          if (
            record.affectedPath &&
            record.beforeContent !== undefined &&
            record.afterContent !== undefined &&
            record.beforeContent !== record.afterContent
          ) {
            this.changeTracker.recordAppliedFileDiff(
              record.affectedPath,
              record.beforeContent,
              record.afterContent,
              summaryTitle
            );
          }
          if (
            record.secondaryPath &&
            record.secondaryAfterContent !== undefined
          ) {
            if (record.secondaryCreated) {
              this.changeTracker.recordCreatedFile(
                record.secondaryPath,
                record.secondaryAfterContent
              );
            } else if (
              record.secondaryBeforeContent !== undefined &&
              record.secondaryBeforeContent !== record.secondaryAfterContent
            ) {
              this.changeTracker.recordAppliedFileDiff(
                record.secondaryPath,
                record.secondaryBeforeContent,
                record.secondaryAfterContent,
                summaryTitle
              );
            }
          }
          break;
        }
        case "append_to_note": {
          if (record.affectedPath && record.afterContent !== undefined) {
            if (record.created) {
              this.changeTracker.recordCreatedFile(
                record.affectedPath,
                record.afterContent
              );
            } else if (
              record.beforeContent !== undefined &&
              record.beforeContent !== record.afterContent
            ) {
              this.changeTracker.recordAppliedFileDiff(
                record.affectedPath,
                record.beforeContent,
                record.afterContent,
                summaryTitle
              );
            }
          }
          break;
        }
        case "update_frontmatter":
        case "edit_note": {
          if (
            record.affectedPath &&
            record.beforeContent !== undefined &&
            record.afterContent !== undefined &&
            record.beforeContent !== record.afterContent
          ) {
            this.changeTracker.recordAppliedFileDiff(
              record.affectedPath,
              record.beforeContent,
              record.afterContent,
              summaryTitle
            );
          }
          break;
        }
      }
    }

    this.syncOpenMarkdownViews();
    // Obsidian reloads open editors asynchronously after vault.modify; re-sync shortly after.
    window.setTimeout(() => this.syncOpenMarkdownViews(), 220);

    return result;
  }

  private async readAllVaultMarkdownFiles(): Promise<
    Array<{ path: string; content: string }>
  > {
    const adapter = this.app.vault.adapter;
    const hasFs =
      adapter instanceof FileSystemAdapter ||
      typeof (adapter as unknown as { getBasePath?: () => string }).getBasePath ===
        "function";

    if (hasFs) {
      return readDiskMarkdownFiles(
        this.getVaultBasePath(),
        this.app.vault.configDir
      );
    }

    const mdFiles = this.app.vault.getMarkdownFiles();
    const out: Array<{ path: string; content: string }> = [];
    for (const file of mdFiles) {
      try {
        const content = await this.app.vault.read(file);
        out.push({ path: file.path, content: normalizeEolAndBom(content) });
      } catch {
        // Ignore unreadable files
      }
    }
    return out;
  }

  async runFullAgentTask(options: FullAgentTaskOptions): Promise<{
    result: CliRunResult;
    changedFiles: FileChangeSummary[];
    trackingEnabled: boolean;
  }> {
    const settings = this.getSettings();
    const providerId = options.providerId ?? settings.defaultProvider;
    const provider = this.registry.get(providerId);
    const providerConfig = settings.providers[providerId];

    if (this.activeController) {
      this.activeController.abort();
    }
    const controller = new AbortController();
    const onExternalAbort = (): void => controller.abort();
    if (options.signal) {
      if (options.signal.aborted) {
        controller.abort();
      } else {
        options.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    this.activeController = controller;
    this.setStatus({
      running: true,
      providerId,
      label: options.label ?? "Full Agent mode",
    });

    let beforeSnapshot: Map<string, string> | null = null;
    if (settings.trackAgentChanges) {
      await this.flushOpenMarkdownViews();
      const beforeFiles = await this.readAllVaultMarkdownFiles();
      beforeSnapshot = this.changeTracker.snapshotMarkdownFiles(beforeFiles);
    }

    try {
      const result = await provider.run(
        {
          prompt: options.prompt,
          systemPrompt: options.systemPrompt,
          mode: "agent",
          cwd: this.getVaultBasePath(),
          sessionId: options.sessionId,
          timeoutMs: settings.timeoutSeconds * 1000,
        },
        providerConfig,
        (ev) => options.onEvent?.(ev),
        controller.signal
      );

      let changedFiles: FileChangeSummary[] = [];
      if (beforeSnapshot) {
        const afterFiles = await this.readAllVaultMarkdownFiles();
        changedFiles = this.changeTracker.diffAgainstSnapshot(
          beforeSnapshot,
          afterFiles,
          `Agent (${providerId})`
        );
        if (changedFiles.length > 0) {
          this.syncOpenMarkdownViews();
          window.setTimeout(() => this.syncOpenMarkdownViews(), 300);
        }
      }

      return {
        result,
        changedFiles,
        trackingEnabled: settings.trackAgentChanges,
      };
    } catch (err) {
      // Even if the agent errored or was cancelled mid-run, capture any partial disk edits
      if (beforeSnapshot) {
        try {
          const afterFiles = await this.readAllVaultMarkdownFiles();
          const changedFiles = this.changeTracker.diffAgainstSnapshot(
            beforeSnapshot,
            afterFiles,
            `Agent (${providerId})`
          );
          if (changedFiles.length > 0) {
            this.syncOpenMarkdownViews();
            window.setTimeout(() => this.syncOpenMarkdownViews(), 300);
          }
        } catch {
          // Best-effort snapshot diff
        }
      }
      throw err;
    } finally {
      if (options.signal) {
        options.signal.removeEventListener("abort", onExternalAbort);
      }
      if (this.activeController === controller) {
        this.activeController = null;
        this.setStatus({ running: false });
      }
    }
  }
}
