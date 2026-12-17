import { App, TFile, TFolder, normalizePath } from "obsidian";
import {
  AppendToNoteOp,
  CreateNoteOp,
  EditNoteOp,
  ExtractSectionOp,
  MoveNoteOp,
  UpdateFrontmatterOp,
  VaultOperation,
} from "../types";
import { validateAndNormalizeNotePath } from "./action-plan-schema";

export interface TFileLike {
  path: string;
  basename: string;
  name: string;
  extension: string;
}

/**
 * Minimal subset of Obsidian's Vault + FileManager API needed to execute
 * vault action plans, allowing clean mocking in unit tests while real
 * Obsidian `App` instances wrap directly via `createObsidianVaultAdapter`.
 */
export interface VaultApiLike {
  getFileByPath(path: string): TFileLike | null;
  read(file: TFileLike): Promise<string>;
  modify(file: TFileLike, content: string): Promise<void>;
  create(path: string, content: string): Promise<TFileLike>;
  createFolder(path: string): Promise<void>;
  renameFile(file: TFileLike, newPath: string): Promise<void>;
  processFrontMatter(
    file: TFileLike,
    fn: (fm: Record<string, unknown>) => void
  ): Promise<void>;
  deleteFile(file: TFileLike): Promise<void>;
}

export interface ExecutedOperationRecord {
  operation: VaultOperation;
  status: "applied" | "failed";
  error?: string;
  beforeContent?: string;
  afterContent?: string;
  affectedPath?: string;
  created?: boolean;
  secondaryBeforeContent?: string;
  secondaryAfterContent?: string;
  secondaryPath?: string;
  secondaryCreated?: boolean;
}

export interface PlanExecutionResult {
  records: ExecutedOperationRecord[];
  succeeded: number;
  failed: number;
}

/**
 * Wraps an Obsidian `App` into a `VaultApiLike` adapter.
 * Uses `app.fileManager.renameFile` so wikilinks auto-update on moves/renames,
 * and `app.fileManager.trashFile` to respect the user's deletion preference.
 */
export function createObsidianVaultAdapter(app: App): VaultApiLike {
  const resolveRealFile = (file: TFileLike): TFile => {
    if (file instanceof TFile) {
      return file;
    }
    const found = app.vault.getAbstractFileByPath(normalizePath(file.path));
    if (found instanceof TFile) {
      return found;
    }
    throw new Error(`Obsidian file not found: "${file.path}"`);
  };

  return {
    getFileByPath(path: string): TFileLike | null {
      const normalized = normalizePath(path);
      const abstract = app.vault.getAbstractFileByPath(normalized);
      return abstract instanceof TFile ? abstract : null;
    },

    read(file: TFileLike): Promise<string> {
      return app.vault.read(resolveRealFile(file));
    },

    modify(file: TFileLike, content: string): Promise<void> {
      return app.vault.modify(resolveRealFile(file), content);
    },

    create(path: string, content: string): Promise<TFileLike> {
      return app.vault.create(normalizePath(path), content);
    },

    async createFolder(path: string): Promise<void> {
      const normalized = normalizePath(path);
      if (!normalized || normalized === "/" || normalized === ".") {
        return;
      }
      const existing = app.vault.getAbstractFileByPath(normalized);
      if (existing) {
        if (existing instanceof TFolder) {
          return;
        }
        throw new Error(
          `Cannot create folder "${normalized}": a file already exists at that path.`
        );
      }
      await app.vault.createFolder(normalized);
    },

    renameFile(file: TFileLike, newPath: string): Promise<void> {
      return app.fileManager.renameFile(resolveRealFile(file), normalizePath(newPath));
    },

    processFrontMatter(
      file: TFileLike,
      fn: (fm: Record<string, unknown>) => void
    ): Promise<void> {
      return app.fileManager.processFrontMatter(
        resolveRealFile(file),
        (fm: Record<string, unknown>) => {
          fn(fm);
        }
      );
    },

    async deleteFile(file: TFileLike): Promise<void> {
      await app.fileManager.trashFile(resolveRealFile(file));
    },
  };
}

function getParentFolders(filePath: string): string[] {
  const parts = filePath.split("/").filter(Boolean);
  if (parts.length <= 1) {
    return [];
  }
  const folders: string[] = [];
  for (let i = 0; i < parts.length - 1; i++) {
    folders.push(parts.slice(0, i + 1).join("/"));
  }
  return folders;
}

function isAlreadyExistsError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return /already exists|eexist/i.test(err.message);
}

async function ensureParentFolders(api: VaultApiLike, filePath: string): Promise<void> {
  const folders = getParentFolders(filePath);
  for (const folder of folders) {
    try {
      await api.createFolder(folder);
    } catch (err) {
      if (!isAlreadyExistsError(err)) {
        throw err;
      }
    }
  }
}

function getNoteBasename(notePath: string): string {
  const lastSlash = notePath.lastIndexOf("/");
  const fileName = lastSlash >= 0 ? notePath.slice(lastSlash + 1) : notePath;
  return fileName.toLowerCase().endsWith(".md") ? fileName.slice(0, -3) : fileName;
}

function detectLineEnding(content: string): "\r\n" | "\n" {
  return content.includes("\r\n") ? "\r\n" : "\n";
}

function normalizeLineEndings(content: string, lineEnding: "\r\n" | "\n"): string {
  const lf = content.replace(/\r\n/g, "\n");
  return lineEnding === "\r\n" ? lf.replace(/\n/g, "\r\n") : lf;
}

function parseHeadingSpec(rawHeading: string): { level?: number; text: string } {
  const trimmed = rawHeading.trim();
  const match = /^(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(trimmed);
  if (match) {
    return { level: match[1].length, text: match[2].trim() };
  }
  return { text: trimmed };
}

function formatHeadingLine(rawHeading: string): string {
  const parsed = parseHeadingSpec(rawHeading);
  const level = parsed.level ?? 2;
  return `${"#".repeat(level)} ${parsed.text}`;
}

function isListItemLine(line: string): boolean {
  return /^\s*(?:[-*+]|\d+[.)])\s+/.test(line);
}

function contentStartsWithHeading(content: string, rawHeading: string): boolean {
  const firstNonEmpty = content
    .split(/\r?\n/)
    .find((line) => line.trim().length > 0);
  if (!firstNonEmpty) return false;
  const parsedFirst = parseHeadingSpec(firstNonEmpty);
  const parsedTarget = parseHeadingSpec(rawHeading);
  return (
    parsedFirst.level !== undefined &&
    parsedFirst.text.toLowerCase() === parsedTarget.text.toLowerCase()
  );
}

function appendToEnd(existingContent: string, addition: string): string {
  const lineEnding = detectLineEnding(existingContent);
  const normalizedAddition = normalizeLineEndings(addition, lineEnding);
  if (existingContent.trim().length === 0) {
    return normalizedAddition;
  }
  const hadTrailingNewline = existingContent.endsWith("\n");
  const base = existingContent.replace(/\s+$/, "");
  const cleanAddition = normalizedAddition.replace(/^(?:\r?\n)+/, "");
  const joined = `${base}${lineEnding}${lineEnding}${cleanAddition}`;
  return hadTrailingNewline && !joined.endsWith("\n") ? `${joined}${lineEnding}` : joined;
}

interface FenceState {
  inFence: boolean;
  fenceChar: string;
  fenceLen: number;
}

function stepFenceState(line: string, state: FenceState): boolean {
  const fenceMatch = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
  if (!fenceMatch) {
    return false;
  }
  const marker = fenceMatch[1];
  const rest = fenceMatch[2] ?? "";
  if (!state.inFence) {
    // CommonMark: backtick info strings cannot contain backticks (prevents inline ```foo``` false positives)
    if (marker[0] === "`" && rest.includes("`")) {
      return false;
    }
    state.inFence = true;
    state.fenceChar = marker[0];
    state.fenceLen = marker.length;
    return true;
  }
  if (
    marker[0] === state.fenceChar &&
    marker.length >= state.fenceLen &&
    rest.trim().length === 0
  ) {
    state.inFence = false;
    state.fenceChar = "";
    state.fenceLen = 0;
  }
  return true;
}

/**
 * Inserts `addition` at the end of the section matching `heading` (if found),
 * or appends cleanly to the end of `existingContent`.
 */
function insertContentAtHeadingOrEnd(
  existingContent: string,
  addition: string,
  heading?: string
): string {
  if (!heading || !heading.trim()) {
    return appendToEnd(existingContent, addition);
  }

  const target = parseHeadingSpec(heading);
  if (!target.text) {
    return appendToEnd(existingContent, addition);
  }

  const lineEnding = detectLineEnding(existingContent);
  const lines = existingContent.split(/\r?\n/);

  let inFrontmatter = false;
  const fenceState: FenceState = { inFence: false, fenceChar: "", fenceLen: 0 };
  let matchedIdx = -1;
  let matchedLevel = 0;

  // Track a fallback match (matching text with different heading level) in case
  // an exact level+text match is not found.
  let fallbackIdx = -1;
  let fallbackLevel = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Skip YAML frontmatter block at top of file
    if (i === 0 && line.trim() === "---") {
      inFrontmatter = true;
      continue;
    }
    if (inFrontmatter) {
      if (line.trim() === "---" || line.trim() === "...") {
        inFrontmatter = false;
      }
      continue;
    }

    // Track fenced code blocks so `# comments` inside code aren't treated as headings
    if (stepFenceState(line, fenceState) || fenceState.inFence) {
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(line);
    if (!headingMatch) continue;

    const level = headingMatch[1].length;
    const text = headingMatch[2].trim();

    if (text.toLowerCase() === target.text.toLowerCase()) {
      if (target.level === undefined || level === target.level) {
        matchedIdx = i;
        matchedLevel = level;
        break;
      }
      if (fallbackIdx === -1) {
        fallbackIdx = i;
        fallbackLevel = level;
      }
    }
  }

  const headingIdx = matchedIdx !== -1 ? matchedIdx : fallbackIdx;
  const headingLevel = matchedIdx !== -1 ? matchedLevel : fallbackLevel;

  if (headingIdx === -1) {
    const cleanAddition = addition.replace(/^(?:\r?\n)+/, "");
    const blockToAppend = contentStartsWithHeading(cleanAddition, heading)
      ? cleanAddition
      : `${formatHeadingLine(heading)}${lineEnding}${lineEnding}${cleanAddition}`;
    return appendToEnd(existingContent, blockToAppend);
  }

  // Locate the end of this heading's section (next heading with level <= headingLevel)
  let sectionEndIdx = lines.length;
  fenceState.inFence = false;
  fenceState.fenceChar = "";
  fenceState.fenceLen = 0;
  for (let i = headingIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (stepFenceState(line, fenceState) || fenceState.inFence) {
      continue;
    }

    const nextHeading = /^(#{1,6})\s+/.exec(line);
    if (nextHeading && nextHeading[1].length <= headingLevel) {
      sectionEndIdx = i;
      break;
    }
  }

  // Walk back over blank lines right before the next heading / EOF
  let lastContentIdx = sectionEndIdx - 1;
  while (lastContentIdx > headingIdx && lines[lastContentIdx].trim() === "") {
    lastContentIdx--;
  }

  const additionLines = addition.replace(/^\r?\n+|\r?\n+$/g, "").split(/\r?\n/);
  const beforeLines = lines.slice(0, lastContentIdx + 1);
  const afterLines = lines.slice(sectionEndIdx);

  const lastLine = beforeLines[beforeLines.length - 1] ?? "";
  const firstAdded = additionLines[0] ?? "";

  const isDirectlyAfterHeading = lastContentIdx === headingIdx;
  const bothListItems = !isDirectlyAfterHeading && isListItemLine(lastLine) && isListItemLine(firstAdded);

  const insertedBlock: string[] = [];
  if (!isDirectlyAfterHeading && !bothListItems) {
    insertedBlock.push("");
  }
  insertedBlock.push(...additionLines);

  const trailingLines: string[] = [];
  if (afterLines.length > 0) {
    trailingLines.push("");
    trailingLines.push(...afterLines);
  } else if (existingContent.endsWith("\n")) {
    trailingLines.push("");
  }

  return [...beforeLines, ...insertedBlock, ...trailingLines].join(lineEnding);
}

/**
 * Finds the start and end character offsets of `excerpt` within `source`,
 * supporting exact match, trimmed match, and CRLF/LF-normalized match.
 */
function findExcerptRange(
  source: string,
  excerpt: string
): { start: number; end: number } | null {
  if (!excerpt) return null;

  const exactIdx = source.indexOf(excerpt);
  if (exactIdx !== -1) {
    return { start: exactIdx, end: exactIdx + excerpt.length };
  }

  const trimmed = excerpt.trim();
  if (trimmed.length > 0) {
    const trimmedIdx = source.indexOf(trimmed);
    if (trimmedIdx !== -1) {
      return { start: trimmedIdx, end: trimmedIdx + trimmed.length };
    }
  }

  // CRLF/LF normalized search with index mapping back to `source`
  const normChars: string[] = [];
  const normToOrig: number[] = [];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === "\r" && source[i + 1] === "\n") {
      continue;
    }
    normChars.push(source[i]);
    normToOrig.push(i);
  }
  const normSource = normChars.join("");
  const normExcerpt = excerpt.replace(/\r\n/g, "\n").trim();
  if (!normExcerpt) return null;

  const normIdx = normSource.indexOf(normExcerpt);
  if (normIdx === -1) return null;

  const origStart = normToOrig[normIdx];
  const lastNormIdx = normIdx + normExcerpt.length - 1;
  const origEnd = normToOrig[lastNormIdx] + 1;
  return { start: origStart, end: origEnd };
}

function spliceExtractedSection(
  source: string,
  start: number,
  end: number,
  replacement: string
): string {
  const lineEnding = detectLineEnding(source);
  const before = source.slice(0, start);
  const matched = source.slice(start, end);
  const after = source.slice(end);

  if (replacement.length > 0) {
    const leadingNl = /^(?:\r?\n)+/.exec(matched)?.[0] ?? "";
    const rest = matched.slice(leadingNl.length);
    const trailingNl = /(?:\r?\n)+$/.exec(rest)?.[0] ?? "";
    return `${before}${leadingNl}${replacement}${trailingNl}${after}`;
  }

  // Removing section completely: avoid leaving triple blank lines or stray leading blanks
  const cleanBefore = before.replace(/[ \t]+$/, "");
  const cleanAfter = after.replace(/^[ \t]+/, "");

  if (cleanBefore.trim().length === 0) {
    return cleanAfter.replace(/^(?:\r?\n)+/, "");
  }
  if (cleanAfter.trim().length === 0) {
    const hadTrailingNewline = source.endsWith("\n");
    const stripped = cleanBefore.replace(/(?:\r?\n)+$/, "");
    return hadTrailingNewline ? `${stripped}${lineEnding}` : stripped;
  }

  const left = cleanBefore.replace(/(?:\r?\n)+$/, "");
  const right = cleanAfter.replace(/^(?:\r?\n)+/, "");
  return `${left}${lineEnding}${lineEnding}${right}`;
}

function assertSafePath(rawPath: string, label: string): string {
  const checked = validateAndNormalizeNotePath(rawPath, label);
  if (!checked.ok) {
    throw new Error(checked.error);
  }
  return checked.path;
}

async function executeMoveNote(
  api: VaultApiLike,
  op: MoveNoteOp
): Promise<ExecutedOperationRecord> {
  const fromPath = assertSafePath(op.fromPath, "move_note.fromPath");
  const toPath = assertSafePath(op.toPath, "move_note.toPath");

  const source = api.getFileByPath(fromPath);
  if (!source) {
    throw new Error(`Source note not found: "${fromPath}".`);
  }

  if (fromPath !== toPath && api.getFileByPath(toPath)) {
    throw new Error(`Destination note already exists: "${toPath}".`);
  }

  const content = await api.read(source);
  await ensureParentFolders(api, toPath);
  await api.renameFile(source, toPath);

  return {
    operation: op,
    status: "applied",
    affectedPath: toPath,
    created: false,
    secondaryPath: fromPath,
    beforeContent: content,
    afterContent: content,
  };
}

async function executeCreateNote(
  api: VaultApiLike,
  op: CreateNoteOp
): Promise<ExecutedOperationRecord> {
  const path = assertSafePath(op.path, "create_note.path");

  if (api.getFileByPath(path)) {
    throw new Error(`Cannot create note "${path}": file already exists.`);
  }

  await ensureParentFolders(api, path);
  await api.create(path, op.content);

  return {
    operation: op,
    status: "applied",
    affectedPath: path,
    created: true,
    beforeContent: "",
    afterContent: op.content,
  };
}

async function executeExtractSection(
  api: VaultApiLike,
  op: ExtractSectionOp
): Promise<ExecutedOperationRecord> {
  const sourcePath = assertSafePath(op.sourcePath, "extract_section.sourcePath");
  const targetPath = assertSafePath(op.targetPath, "extract_section.targetPath");

  if (sourcePath === targetPath) {
    throw new Error(`Source and target paths must differ: "${sourcePath}".`);
  }

  const sourceFile = api.getFileByPath(sourcePath);
  if (!sourceFile) {
    throw new Error(`Source note not found: "${sourcePath}".`);
  }

  const sourceBefore = await api.read(sourceFile);
  const sourceEol = detectLineEnding(sourceBefore);
  const range = findExcerptRange(sourceBefore, op.sectionExcerpt);
  if (!range) {
    throw new Error(`Section excerpt not found in source note "${sourcePath}".`);
  }

  const targetBasename = getNoteBasename(targetPath);
  const replacement = op.replaceWithLink ? `[[${targetBasename}]]` : "";
  const sourceAfter = normalizeLineEndings(
    spliceExtractedSection(sourceBefore, range.start, range.end, replacement),
    sourceEol
  );

  await ensureParentFolders(api, targetPath);

  const existingTarget = api.getFileByPath(targetPath);
  let targetBefore: string;
  let targetAfter: string;

  if (existingTarget) {
    targetBefore = await api.read(existingTarget);
    const targetEol = detectLineEnding(targetBefore);
    targetAfter = normalizeLineEndings(
      insertContentAtHeadingOrEnd(targetBefore, op.newTargetContent, op.targetHeading),
      targetEol
    );
    await api.modify(existingTarget, targetAfter);
  } else {
    targetBefore = "";
    if (
      op.targetHeading &&
      op.targetHeading.trim().length > 0 &&
      !contentStartsWithHeading(op.newTargetContent, op.targetHeading)
    ) {
      targetAfter = `${formatHeadingLine(op.targetHeading)}\n\n${op.newTargetContent}`;
    } else {
      targetAfter = op.newTargetContent;
    }
    await api.create(targetPath, targetAfter);
  }

  await api.modify(sourceFile, sourceAfter);

  return {
    operation: op,
    status: "applied",
    affectedPath: sourcePath,
    created: false,
    beforeContent: sourceBefore,
    afterContent: sourceAfter,
    secondaryPath: targetPath,
    secondaryCreated: !existingTarget,
    secondaryBeforeContent: targetBefore,
    secondaryAfterContent: targetAfter,
  };
}

async function executeAppendToNote(
  api: VaultApiLike,
  op: AppendToNoteOp
): Promise<ExecutedOperationRecord> {
  const targetPath = assertSafePath(op.targetPath, "append_to_note.targetPath");
  await ensureParentFolders(api, targetPath);

  const existing = api.getFileByPath(targetPath);
  let beforeContent: string;
  let afterContent: string;

  if (existing) {
    beforeContent = await api.read(existing);
    const eol = detectLineEnding(beforeContent);
    afterContent = normalizeLineEndings(
      insertContentAtHeadingOrEnd(beforeContent, op.content, op.heading),
      eol
    );
    await api.modify(existing, afterContent);
  } else {
    beforeContent = "";
    if (
      op.heading &&
      op.heading.trim().length > 0 &&
      !contentStartsWithHeading(op.content, op.heading)
    ) {
      afterContent = `${formatHeadingLine(op.heading)}\n\n${op.content}`;
    } else {
      afterContent = op.content;
    }
    await api.create(targetPath, afterContent);
  }

  return {
    operation: op,
    status: "applied",
    affectedPath: targetPath,
    created: !existing,
    beforeContent,
    afterContent,
  };
}

async function executeUpdateFrontmatter(
  api: VaultApiLike,
  op: UpdateFrontmatterOp
): Promise<ExecutedOperationRecord> {
  const path = assertSafePath(op.path, "update_frontmatter.path");
  const file = api.getFileByPath(path);
  if (!file) {
    throw new Error(`Note not found: "${path}".`);
  }

  const beforeContent = await api.read(file);

  await api.processFrontMatter(file, (fm) => {
    if (op.set) {
      for (const [key, value] of Object.entries(op.set)) {
        fm[key] = value;
      }
    }
    if (op.remove) {
      for (const key of op.remove) {
        delete fm[key];
      }
    }
  });

  const afterContent = await api.read(file);

  return {
    operation: op,
    status: "applied",
    affectedPath: path,
    created: false,
    beforeContent,
    afterContent,
  };
}

async function executeEditNote(
  api: VaultApiLike,
  op: EditNoteOp
): Promise<ExecutedOperationRecord> {
  const path = assertSafePath(op.path, "edit_note.path");
  const file = api.getFileByPath(path);
  if (!file) {
    throw new Error(`Note not found: "${path}".`);
  }

  const beforeContent = await api.read(file);
  const eol = detectLineEnding(beforeContent);
  const afterContent = normalizeLineEndings(op.updatedContent, eol);
  await api.modify(file, afterContent);

  return {
    operation: op,
    status: "applied",
    affectedPath: path,
    created: false,
    beforeContent,
    afterContent,
  };
}

function getPrimaryPathForOp(op: VaultOperation): string {
  switch (op.type) {
    case "move_note":
      return op.toPath;
    case "create_note":
    case "update_frontmatter":
    case "edit_note":
      return op.path;
    case "extract_section":
      return op.sourcePath;
    case "append_to_note":
      return op.targetPath;
  }
}

/**
 * Executes an ordered list of `VaultOperation`s against `VaultApiLike`,
 * recording before/after contents for Track Changes and safely reporting
 * any individual failures without crashing the remaining operations.
 */
export async function executeVaultActionPlan(
  api: VaultApiLike,
  operations: VaultOperation[]
): Promise<PlanExecutionResult> {
  const records: ExecutedOperationRecord[] = [];
  let succeeded = 0;
  let failed = 0;

  for (const op of operations) {
    try {
      let record: ExecutedOperationRecord;
      switch (op.type) {
        case "move_note":
          record = await executeMoveNote(api, op);
          break;
        case "create_note":
          record = await executeCreateNote(api, op);
          break;
        case "extract_section":
          record = await executeExtractSection(api, op);
          break;
        case "append_to_note":
          record = await executeAppendToNote(api, op);
          break;
        case "update_frontmatter":
          record = await executeUpdateFrontmatter(api, op);
          break;
        case "edit_note":
          record = await executeEditNote(api, op);
          break;
      }
      records.push(record);
      succeeded++;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      records.push({
        operation: op,
        status: "failed",
        error: message,
        affectedPath: getPrimaryPathForOp(op),
      });
      failed++;
    }
  }

  return { records, succeeded, failed };
}
