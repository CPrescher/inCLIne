import {
  AppendToNoteOp,
  CreateNoteOp,
  EditNoteOp,
  ExtractSectionOp,
  MoveNoteOp,
  UpdateFrontmatterOp,
  VaultActionPlan,
  VaultOperation,
} from "../types";

/**
 * Strict JSON Schema describing `VaultActionPlan` for CLI structured-output
 * flags (`--json-schema` / `--output-schema`).
 */
export const VAULT_ACTION_PLAN_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "operations"],
  properties: {
    summary: {
      type: "string",
      description: "Concise high-level summary of the proposed vault organization changes.",
    },
    operations: {
      type: "array",
      description: "Ordered list of vault operations to apply.",
      items: {
        anyOf: [
          {
            type: "object",
            additionalProperties: false,
            required: ["type", "fromPath", "toPath", "reason"],
            properties: {
              type: { type: "string", enum: ["move_note"] },
              fromPath: {
                type: "string",
                description: "Existing vault-relative path of the note to move (e.g. Inbox/Idea.md).",
              },
              toPath: {
                type: "string",
                description: "Destination vault-relative path for the note (e.g. Projects/Idea.md).",
              },
              reason: { type: "string", description: "Why this note should be moved." },
            },
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["type", "path", "content", "reason"],
            properties: {
              type: { type: "string", enum: ["create_note"] },
              path: {
                type: "string",
                description: "Vault-relative path for the new markdown note.",
              },
              content: { type: "string", description: "Full markdown content for the new note." },
              reason: { type: "string", description: "Why this note should be created." },
            },
          },
          {
            type: "object",
            additionalProperties: false,
            required: [
              "type",
              "sourcePath",
              "sectionExcerpt",
              "targetPath",
              "replaceWithLink",
              "newTargetContent",
              "reason",
            ],
            properties: {
              type: { type: "string", enum: ["extract_section"] },
              sourcePath: {
                type: "string",
                description: "Vault-relative path of the source note containing the section.",
              },
              sectionExcerpt: {
                type: "string",
                description: "Exact text excerpt in sourcePath to remove/extract.",
              },
              targetPath: {
                type: "string",
                description: "Vault-relative path of the destination note.",
              },
              targetHeading: {
                type: "string",
                description: "Optional heading in targetPath under which to insert the extracted content.",
              },
              replaceWithLink: {
                type: "boolean",
                description: "Whether to replace the removed section in sourcePath with a [[wikilink]].",
              },
              newTargetContent: {
                type: "string",
                description: "Formatted markdown content to place in targetPath.",
              },
              reason: { type: "string", description: "Why this section should be extracted." },
            },
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["type", "targetPath", "content", "reason"],
            properties: {
              type: { type: "string", enum: ["append_to_note"] },
              targetPath: {
                type: "string",
                description: "Vault-relative path of the note to append to (created if missing).",
              },
              heading: {
                type: "string",
                description: "Optional heading under which to insert content if present.",
              },
              content: { type: "string", description: "Markdown content to append." },
              reason: { type: "string", description: "Why this content should be appended." },
            },
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["type", "path", "reason"],
            properties: {
              type: { type: "string", enum: ["update_frontmatter"] },
              path: {
                type: "string",
                description: "Vault-relative path of the note whose frontmatter will be updated.",
              },
              set: {
                type: "object",
                additionalProperties: true,
                description: "Frontmatter key-value pairs to set or overwrite.",
              },
              remove: {
                type: "array",
                items: { type: "string" },
                description: "Frontmatter property keys to remove.",
              },
              reason: { type: "string", description: "Why frontmatter should be updated." },
            },
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["type", "path", "updatedContent", "reason"],
            properties: {
              type: { type: "string", enum: ["edit_note"] },
              path: {
                type: "string",
                description: "Vault-relative path of the note to replace with updatedContent.",
              },
              updatedContent: {
                type: "string",
                description: "Complete updated markdown content of the note.",
              },
              reason: { type: "string", description: "Why this note should be edited." },
            },
          },
        ],
      },
    },
  },
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates that a vault note path is strictly vault-relative (no path traversal,
 * no absolute paths) and normalizes its `.md` extension.
 */
export function validateAndNormalizeNotePath(
  rawValue: unknown,
  label: string
): { ok: true; path: string } | { ok: false; error: string } {
  if (typeof rawValue !== "string") {
    return { ok: false, error: `${label} must be a non-empty string.` };
  }

  const trimmed = rawValue.trim();
  if (!trimmed) {
    return { ok: false, error: `${label} must not be empty.` };
  }

  if (trimmed.includes("\0")) {
    return { ok: false, error: `${label} contains an invalid null byte.` };
  }

  // Reject absolute paths (POSIX `/...`, Windows `\...` or `C:\...`, UNC, or home `~/...`)
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[a-zA-Z]:/.test(trimmed) ||
    trimmed === "~" ||
    trimmed.startsWith("~/") ||
    trimmed.startsWith("~\\")
  ) {
    return {
      ok: false,
      error: `${label} must be a vault-relative path, not an absolute path: "${trimmed}".`,
    };
  }

  const slashNormalized = trimmed.replace(/\\/g, "/");

  if (slashNormalized.endsWith("/")) {
    return {
      ok: false,
      error: `${label} must point to a note file, not a directory: "${trimmed}".`,
    };
  }

  const rawSegments = slashNormalized.split("/");
  const cleanSegments: string[] = [];

  for (const rawSegment of rawSegments) {
    const segment = rawSegment.trim();
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      return {
        ok: false,
        error: `${label} contains forbidden path traversal (".."): "${trimmed}".`,
      };
    }
    if (segment.toLowerCase() === ".md") {
      return {
        ok: false,
        error: `${label} must include a non-empty note name before ".md": "${trimmed}".`,
      };
    }
    if (segment.startsWith(".")) {
      return {
        ok: false,
        error: `${label} contains a forbidden hidden or protected segment ("${segment}"): "${trimmed}".`,
      };
    }
    cleanSegments.push(segment);
  }

  if (cleanSegments.length === 0) {
    return { ok: false, error: `${label} resolved to an empty path.` };
  }

  const lastSegment = cleanSegments[cleanSegments.length - 1];
  if (lastSegment.toLowerCase().endsWith(".md") && lastSegment.slice(0, -3).trim().length === 0) {
    return {
      ok: false,
      error: `${label} must include a non-empty note name before ".md": "${trimmed}".`,
    };
  }

  let normalized = cleanSegments.join("/");
  if (normalized.toLowerCase().endsWith(".md")) {
    normalized = `${normalized.slice(0, -3)}.md`;
  } else {
    normalized = `${normalized}.md`;
  }

  return { ok: true, path: normalized };
}

/**
 * Extracts candidate JSON object strings from raw LLM output:
 * 1. Direct JSON text
 * 2. Markdown fenced code blocks (```json ... ``` or ``` ... ```)
 * 3. Balanced `{ ... }` substrings embedded in prose
 */
function extractJsonCandidates(rawText: string): string[] {
  const candidates: string[] = [];
  const trimmed = rawText.trim();
  if (!trimmed) return candidates;

  candidates.push(trimmed);

  // Extract fenced code blocks (preferring ```json blocks, including outer fences
  // that contain nested ``` code blocks inside JSON string values)
  const fencedBlocks: string[] = [];
  const openJsonFence = /```json\s*\n?/i.exec(trimmed);
  if (openJsonFence) {
    const afterOpen = openJsonFence.index + openJsonFence[0].length;
    const lastClose = trimmed.lastIndexOf("```");
    if (lastClose > afterOpen) {
      const outerInner = trimmed.slice(afterOpen, lastClose).trim();
      if (outerInner) {
        fencedBlocks.push(outerInner);
      }
    }
  }

  const fenceRegex = /```(?:json)?\s*\n?([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(trimmed)) !== null) {
    const inner = match[1].trim();
    if (inner) {
      fencedBlocks.push(inner);
    }
  }
  candidates.push(...fencedBlocks);

  // Extract balanced top-level `{ ... }` blocks from prose, respecting string literals
  const balanced: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];

    if (depth > 0) {
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
        continue;
      }
    }

    if (ch === "{") {
      if (depth === 0) {
        start = i;
      }
      depth++;
    } else if (ch === "}") {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start !== -1) {
          balanced.push(trimmed.slice(start, i + 1));
          start = -1;
          inString = false;
          escaped = false;
        }
      }
    }
  }

  // Prefer larger or later candidates containing "operations"
  const prioritizedBalanced = [...balanced].sort((a, b) => {
    const aHasOps = a.includes('"operations"') ? 1 : 0;
    const bHasOps = b.includes('"operations"') ? 1 : 0;
    if (aHasOps !== bHasOps) return bHasOps - aHasOps;
    return b.length - a.length;
  });

  candidates.push(...prioritizedBalanced);
  return candidates;
}

function tryParseJsonObject(rawText: string): { ok: true; value: unknown } | { ok: false; error: string } {
  const candidates = extractJsonCandidates(rawText);
  if (candidates.length === 0) {
    return { ok: false, error: "Empty response; expected a JSON VaultActionPlan." };
  }

  let firstObject: unknown = undefined;
  let hasAnyParsed = false;

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isPlainObject(parsed)) {
        if ("operations" in parsed) {
          return { ok: true, value: parsed };
        }
        if (!hasAnyParsed) {
          firstObject = parsed;
          hasAnyParsed = true;
        }
      }
    } catch {
      // Try next candidate
    }
  }

  if (hasAnyParsed) {
    return { ok: true, value: firstObject };
  }

  return {
    ok: false,
    error: "Could not parse a valid JSON object from the model output.",
  };
}

function validateOperation(
  rawOp: unknown,
  index: number
): { ok: true; op: VaultOperation } | { ok: false; error: string } {
  const prefix = `Operation #${index + 1}`;
  if (!isPlainObject(rawOp)) {
    return { ok: false, error: `${prefix} must be a JSON object.` };
  }

  const type = rawOp.type;
  if (typeof type !== "string") {
    return { ok: false, error: `${prefix} is missing a valid string "type".` };
  }

  if (typeof rawOp.reason !== "string") {
    return { ok: false, error: `${prefix} (${type}) must include a string "reason".` };
  }
  const reason = rawOp.reason.trim();

  switch (type) {
    case "move_note": {
      const fromRes = validateAndNormalizeNotePath(rawOp.fromPath, `${prefix} fromPath`);
      if (!fromRes.ok) return fromRes;
      const toRes = validateAndNormalizeNotePath(rawOp.toPath, `${prefix} toPath`);
      if (!toRes.ok) return toRes;
      if (fromRes.path === toRes.path) {
        return {
          ok: false,
          error: `${prefix} (move_note) fromPath and toPath must differ ("${fromRes.path}").`,
        };
      }

      const op: MoveNoteOp = {
        type: "move_note",
        fromPath: fromRes.path,
        toPath: toRes.path,
        reason,
      };
      return { ok: true, op };
    }

    case "create_note": {
      const pathRes = validateAndNormalizeNotePath(rawOp.path, `${prefix} path`);
      if (!pathRes.ok) return pathRes;
      if (typeof rawOp.content !== "string") {
        return { ok: false, error: `${prefix} (create_note) must include a string "content".` };
      }

      const op: CreateNoteOp = {
        type: "create_note",
        path: pathRes.path,
        content: rawOp.content,
        reason,
      };
      return { ok: true, op };
    }

    case "extract_section": {
      const sourceRes = validateAndNormalizeNotePath(rawOp.sourcePath, `${prefix} sourcePath`);
      if (!sourceRes.ok) return sourceRes;
      const targetRes = validateAndNormalizeNotePath(rawOp.targetPath, `${prefix} targetPath`);
      if (!targetRes.ok) return targetRes;

      if (typeof rawOp.sectionExcerpt !== "string" || rawOp.sectionExcerpt.trim().length === 0) {
        return {
          ok: false,
          error: `${prefix} (extract_section) must include a non-empty string "sectionExcerpt".`,
        };
      }
      if (typeof rawOp.replaceWithLink !== "boolean") {
        return {
          ok: false,
          error: `${prefix} (extract_section) must include a boolean "replaceWithLink".`,
        };
      }
      if (typeof rawOp.newTargetContent !== "string") {
        return {
          ok: false,
          error: `${prefix} (extract_section) must include a string "newTargetContent".`,
        };
      }
      if (rawOp.targetHeading !== undefined && typeof rawOp.targetHeading !== "string") {
        return {
          ok: false,
          error: `${prefix} (extract_section) "targetHeading" must be a string when provided.`,
        };
      }

      const targetHeading =
        typeof rawOp.targetHeading === "string" && rawOp.targetHeading.trim().length > 0
          ? rawOp.targetHeading.trim()
          : undefined;

      const op: ExtractSectionOp = {
        type: "extract_section",
        sourcePath: sourceRes.path,
        sectionExcerpt: rawOp.sectionExcerpt,
        targetPath: targetRes.path,
        ...(targetHeading !== undefined ? { targetHeading } : {}),
        replaceWithLink: rawOp.replaceWithLink,
        newTargetContent: rawOp.newTargetContent,
        reason,
      };
      return { ok: true, op };
    }

    case "append_to_note": {
      const targetRes = validateAndNormalizeNotePath(rawOp.targetPath, `${prefix} targetPath`);
      if (!targetRes.ok) return targetRes;

      if (typeof rawOp.content !== "string") {
        return {
          ok: false,
          error: `${prefix} (append_to_note) must include a string "content".`,
        };
      }
      if (rawOp.heading !== undefined && typeof rawOp.heading !== "string") {
        return {
          ok: false,
          error: `${prefix} (append_to_note) "heading" must be a string when provided.`,
        };
      }

      const heading =
        typeof rawOp.heading === "string" && rawOp.heading.trim().length > 0
          ? rawOp.heading.trim()
          : undefined;

      const op: AppendToNoteOp = {
        type: "append_to_note",
        targetPath: targetRes.path,
        ...(heading !== undefined ? { heading } : {}),
        content: rawOp.content,
        reason,
      };
      return { ok: true, op };
    }

    case "update_frontmatter": {
      const pathRes = validateAndNormalizeNotePath(rawOp.path, `${prefix} path`);
      if (!pathRes.ok) return pathRes;

      let set: Record<string, unknown> | undefined;
      if (rawOp.set !== undefined) {
        if (!isPlainObject(rawOp.set)) {
          return {
            ok: false,
            error: `${prefix} (update_frontmatter) "set" must be an object when provided.`,
          };
        }
        set = rawOp.set;
      }

      let remove: string[] | undefined;
      if (rawOp.remove !== undefined) {
        if (!Array.isArray(rawOp.remove) || !rawOp.remove.every((k) => typeof k === "string" && k.trim().length > 0)) {
          return {
            ok: false,
            error: `${prefix} (update_frontmatter) "remove" must be an array of non-empty strings.`,
          };
        }
        remove = rawOp.remove.map((k) => k.trim());
      }

      const hasSetKeys = set !== undefined && Object.keys(set).length > 0;
      const hasRemoveKeys = remove !== undefined && remove.length > 0;
      if (!hasSetKeys && !hasRemoveKeys) {
        return {
          ok: false,
          error: `${prefix} (update_frontmatter) must provide at least one key in "set" or "remove".`,
        };
      }

      const op: UpdateFrontmatterOp = {
        type: "update_frontmatter",
        path: pathRes.path,
        ...(set !== undefined ? { set } : {}),
        ...(remove !== undefined ? { remove } : {}),
        reason,
      };
      return { ok: true, op };
    }

    case "edit_note": {
      const pathRes = validateAndNormalizeNotePath(rawOp.path, `${prefix} path`);
      if (!pathRes.ok) return pathRes;

      if (typeof rawOp.updatedContent !== "string") {
        return {
          ok: false,
          error: `${prefix} (edit_note) must include a string "updatedContent".`,
        };
      }

      const op: EditNoteOp = {
        type: "edit_note",
        path: pathRes.path,
        updatedContent: rawOp.updatedContent,
        reason,
      };
      return { ok: true, op };
    }

    default:
      return {
        ok: false,
        error: `${prefix} has unsupported operation type "${type}".`,
      };
  }
}

/**
 * Extracts and strictly validates a `VaultActionPlan` from raw CLI/LLM text output.
 */
export function parseVaultActionPlan(
  rawText: string
): { ok: true; plan: VaultActionPlan } | { ok: false; error: string } {
  const parsed = tryParseJsonObject(rawText);
  if (!parsed.ok) {
    return parsed;
  }

  const root = parsed.value;
  if (!isPlainObject(root)) {
    return { ok: false, error: "Vault action plan must be a JSON object." };
  }

  if (typeof root.summary !== "string" || root.summary.trim().length === 0) {
    return {
      ok: false,
      error: 'Vault action plan must include a non-empty string "summary".',
    };
  }

  if (!Array.isArray(root.operations)) {
    return {
      ok: false,
      error: 'Vault action plan must include an "operations" array.',
    };
  }

  const operations: VaultOperation[] = [];
  for (let i = 0; i < root.operations.length; i++) {
    const validated = validateOperation(root.operations[i], i);
    if (!validated.ok) {
      return validated;
    }
    operations.push(validated.op);
  }

  return {
    ok: true,
    plan: {
      summary: root.summary.trim(),
      operations,
    },
  };
}

/**
 * Produces a concise UI representation (Lucide icon name, title, detail string)
 * for any validated `VaultOperation`.
 */
export function formatOperationSummary(op: VaultOperation): {
  icon: string;
  title: string;
  detail: string;
} {
  switch (op.type) {
    case "move_note":
      return {
        icon: "folder-input",
        title: "Move note",
        detail: `${op.fromPath} → ${op.toPath}`,
      };

    case "create_note":
      return {
        icon: "file-plus",
        title: "Create note",
        detail: op.path,
      };

    case "extract_section":
      return {
        icon: "scissors",
        title: "Extract section",
        detail: op.targetHeading
          ? `${op.sourcePath} → ${op.targetPath} (${op.targetHeading})`
          : `${op.sourcePath} → ${op.targetPath}`,
      };

    case "append_to_note":
      return {
        icon: "list-plus",
        title: "Append to note",
        detail: op.heading ? `${op.targetPath} (${op.heading})` : op.targetPath,
      };

    case "update_frontmatter": {
      const parts: string[] = [];
      const setKeys = op.set ? Object.keys(op.set) : [];
      const removeKeys = op.remove ?? [];
      if (setKeys.length > 0) {
        parts.push(`set: ${setKeys.join(", ")}`);
      }
      if (removeKeys.length > 0) {
        parts.push(`remove: ${removeKeys.join(", ")}`);
      }
      const suffix = parts.length > 0 ? ` (${parts.join("; ")})` : "";
      return {
        icon: "tags",
        title: "Update frontmatter",
        detail: `${op.path}${suffix}`,
      };
    }

    case "edit_note":
      return {
        icon: "file-edit",
        title: "Edit note",
        detail: op.path,
      };
  }
}
