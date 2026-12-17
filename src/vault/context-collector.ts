import { App, MarkdownView, TAbstractFile, TFile, TFolder, normalizePath } from "obsidian";
import { NoteContextSnapshot } from "../types";

const IGNORED_SEGMENTS = new Set([".obsidian", ".trash", ".git"]);
const DEFAULT_MAX_TREE_ENTRIES = 250;
const DEFAULT_MAX_CHARS_PER_NOTE = 12_000;
const INSTRUCTION_CANDIDATES = ["AGENTS.md", "CLAUDE.md"];

function isTFile(file: TAbstractFile | null | undefined): file is TFile {
  if (!file) return false;
  if (file instanceof TFile) return true;
  const candidate = file as unknown as Record<string, unknown>;
  return (
    typeof candidate.path === "string" &&
    typeof candidate.basename === "string" &&
    typeof candidate.extension === "string"
  );
}

function isTFolder(file: TAbstractFile | null | undefined): file is TFolder {
  if (!file) return false;
  if (file instanceof TFolder) return true;
  const candidate = file as unknown as Record<string, unknown>;
  return typeof candidate.path === "string" && Array.isArray(candidate.children);
}

function isObsidianPosObject(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  if (!obj.start || !obj.end || typeof obj.start !== "object" || typeof obj.end !== "object") {
    return false;
  }
  const start = obj.start as Record<string, unknown>;
  const end = obj.end as Record<string, unknown>;
  return (
    typeof start.line === "number" &&
    typeof start.col === "number" &&
    typeof start.offset === "number" &&
    typeof end.line === "number" &&
    typeof end.col === "number" &&
    typeof end.offset === "number"
  );
}

function sanitizeFrontmatter(
  raw: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const result: Record<string, unknown> = {};
  let hasKeys = false;
  for (const [key, value] of Object.entries(raw)) {
    if (key === "position" && isObsidianPosObject(value)) {
      continue;
    }
    result[key] = value;
    hasKeys = true;
  }
  return hasKeys ? result : undefined;
}

/**
 * Collects a snapshot of the active Markdown note, cursor/selection offsets,
 * heading hierarchy from metadataCache, nearest preceding heading, and frontmatter.
 */
export function collectActiveNoteContext(
  app: App,
  view: MarkdownView
): NoteContextSnapshot | null {
  const file = view.file;
  const editor = view.editor;
  if (!file || !editor) {
    return null;
  }

  const content = editor.getValue();
  const selection = editor.getSelection();

  const fromPos = editor.getCursor("from");
  const toPos = editor.getCursor("to");
  const headPos = editor.getCursor("head");

  const rawFrom = editor.posToOffset(fromPos);
  const rawTo = editor.posToOffset(toPos);
  const selectionFrom = Math.min(rawFrom, rawTo);
  const selectionTo = Math.max(rawFrom, rawTo);
  const cursorOffset = editor.posToOffset(headPos);

  const beforeCursor = content.slice(0, cursorOffset);
  const afterCursor = content.slice(cursorOffset);

  const cache = app.metadataCache.getFileCache(file);
  const cachedHeadings = cache?.headings ?? [];

  const headings: string[] = [];
  let currentHeading: string | undefined;

  for (const h of cachedHeadings) {
    const level = Math.max(1, Math.min(6, h.level));
    const formatted = `${"#".repeat(level)} ${h.heading}`;
    headings.push(formatted);
    if (h.position && h.position.start.offset <= cursorOffset) {
      currentHeading = formatted;
    }
  }

  const frontmatter = sanitizeFrontmatter(
    cache?.frontmatter as Record<string, unknown> | undefined
  );

  return {
    filePath: file.path,
    title: file.basename,
    content,
    selection,
    selectionFrom,
    selectionTo,
    cursorOffset,
    beforeCursor,
    afterCursor,
    currentHeading,
    headings,
    frontmatter,
  };
}

function isIgnoredVaultPath(path: string, configDir?: string): boolean {
  if (!path || path === "/") return true;
  const segments = path.split("/").filter(Boolean);
  if (segments.length === 0) return true;
  const normalizedConfig = configDir ? configDir.replace(/^\/+|\/+$/g, "") : undefined;
  for (const seg of segments) {
    if (IGNORED_SEGMENTS.has(seg)) return true;
    if (normalizedConfig && seg === normalizedConfig) return true;
  }
  return false;
}

/**
 * Builds a concise newline-separated listing of folders and `.md` notes in the vault,
 * excluding `.obsidian`, `.trash`, and `.git`, capped to `maxFiles` entries.
 */
export function buildVaultTreeSummary(
  app: App,
  maxFiles: number = DEFAULT_MAX_TREE_ENTRIES
): string {
  const limit = Math.max(1, Math.floor(maxFiles));
  const configDir = app.vault.configDir;
  const allLoaded =
    typeof app.vault.getAllLoadedFiles === "function"
      ? app.vault.getAllLoadedFiles()
      : app.vault.getMarkdownFiles();

  const entries: string[] = [];

  for (const item of allLoaded) {
    if (isIgnoredVaultPath(item.path, configDir)) {
      continue;
    }
    if (isTFolder(item)) {
      entries.push(`${item.path.replace(/\/+$/, "")}/`);
    } else if (isTFile(item) && item.extension.toLowerCase() === "md") {
      entries.push(item.path);
    }
  }

  entries.sort((a, b) => a.localeCompare(b));

  if (entries.length === 0) {
    return "(vault has no markdown notes)";
  }

  if (entries.length <= limit) {
    return entries.join("\n");
  }

  const visible = entries.slice(0, limit);
  const remaining = entries.length - limit;
  return `${visible.join("\n")}\n... (${remaining} more entries omitted; capped at ${limit})`;
}

/**
 * Reads `AGENTS.md` or `CLAUDE.md` from the vault root if present.
 */
export async function readVaultInstructions(app: App): Promise<string | undefined> {
  for (const filename of INSTRUCTION_CANDIDATES) {
    const file = app.vault.getAbstractFileByPath(filename);
    if (!isTFile(file)) {
      continue;
    }
    try {
      const content =
        typeof app.vault.cachedRead === "function"
          ? await app.vault.cachedRead(file)
          : await app.vault.read(file);
      if (content.trim().length > 0) {
        return content;
      }
    } catch {
      // Skip unreadable file and try next candidate.
    }
  }
  return undefined;
}

function stripWikilinkSyntax(raw: string): { target: string; isWikilink: boolean } {
  const trimmed = raw.trim();
  const wikiMatch = /^\[\[([\s\S]+?)\]\]$/.exec(trimmed);
  const inner = wikiMatch ? wikiMatch[1].trim() : trimmed;
  // Strip alias (`|Alias`) and heading/block reference (`#Heading` or `#^block`)
  const withoutAlias = inner.split("|")[0].trim();
  const withoutSubpath = withoutAlias.split("#")[0].trim();
  return {
    target: withoutSubpath,
    isWikilink: Boolean(wikiMatch),
  };
}

function resolveSingleFile(app: App, rawRef: string, sourcePath = ""): TFile | null {
  const { target, isWikilink } = stripWikilinkSyntax(rawRef);
  if (!target) return null;

  if (!isWikilink) {
    const normalized = normalizePath(target);
    const exact = app.vault.getAbstractFileByPath(normalized);
    if (isTFile(exact)) {
      return exact;
    }
    if (!normalized.toLowerCase().endsWith(".md")) {
      const withExt = app.vault.getAbstractFileByPath(`${normalized}.md`);
      if (isTFile(withExt)) {
        return withExt;
      }
    }
  }

  const resolved = app.metadataCache.getFirstLinkpathDest(target, sourcePath);
  if (isTFile(resolved)) {
    return resolved;
  }

  if (isWikilink) {
    const normalized = normalizePath(target);
    const exact = app.vault.getAbstractFileByPath(normalized);
    if (isTFile(exact)) {
      return exact;
    }
    if (!normalized.toLowerCase().endsWith(".md")) {
      const withExt = app.vault.getAbstractFileByPath(`${normalized}.md`);
      if (isTFile(withExt)) {
        return withExt;
      }
    }
  }

  return null;
}

/**
 * Resolves vault paths or `[[wikilink]]` references to TFiles and reads their
 * contents safely, deduplicating by resolved path and capping per-note length.
 */
export async function resolveNoteAttachments(
  app: App,
  pathsOrLinks: string[],
  maxCharsPerNote: number = DEFAULT_MAX_CHARS_PER_NOTE,
  sourcePath: string = ""
): Promise<Array<{ path: string; content: string }>> {
  const seen = new Set<string>();
  const results: Array<{ path: string; content: string }> = [];

  for (const ref of pathsOrLinks) {
    const file = resolveSingleFile(app, ref, sourcePath);
    if (!file || seen.has(file.path)) {
      continue;
    }
    seen.add(file.path);

    try {
      let content =
        typeof app.vault.cachedRead === "function"
          ? await app.vault.cachedRead(file)
          : await app.vault.read(file);

      if (maxCharsPerNote > 0 && content.length > maxCharsPerNote) {
        content = `${content.slice(0, maxCharsPerNote)}\n...[truncated]`;
      }

      results.push({ path: file.path, content });
    } catch {
      // Ignore unreadable attachments so remaining ones still resolve.
    }
  }

  return results;
}

/**
 * Extracts `@[[Note Name]]` and `@path/to/note.md` references from a user message,
 * preserving first-seen order without duplicates and ignoring email addresses.
 */
export function extractMentionedNotes(text: string): string[] {
  const results: string[] = [];
  const seen = new Set<string>();

  // Match either `@[[...]]` or `@path/to/note.md` (optionally double-quoted),
  // requiring `@` not to be preceded by an identifier/email character and
  // requiring a boundary after `.md` so `@foo.mdx` or `@bar.mdbackup` don't match.
  const pattern =
    /(?:^|(?<![A-Za-z0-9._%+-]))@(?:(\[\[[^\]]+\]\])|"([^"\n]+\.md)"|([^\s"'()[\]{},;:<>]+\.md)(?=$|[\s,.;:!?)\]}]))/gi;

  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    let ref: string;
    if (match[1]) {
      // Keep the wikilink form (`[[Note Name]]`) or strip alias cleanly.
      const inner = match[1].slice(2, -2).split("|")[0].trim();
      if (!inner) continue;
      ref = `[[${inner}]]`;
    } else if (match[2]) {
      ref = match[2].trim();
    } else if (match[3]) {
      ref = match[3].trim();
    } else {
      continue;
    }

    if (!seen.has(ref)) {
      seen.add(ref);
      results.push(ref);
    }
  }

  return results;
}
