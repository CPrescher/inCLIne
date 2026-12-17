import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  CliDetectionResult,
  CliRunRequest,
  CliRunResult,
  CliStreamEvent,
  ProviderConfig,
} from "../types";
import { NdjsonParser } from "./ndjson-parser";
import { parseExtraArgs, probeBinaryVersion, resolveBinaryPath } from "./path-resolver";
import {
  CliExecutionError,
  combineSystemAndPrompt,
  spawnCliProcess,
  type CliProvider,
} from "./provider";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  return undefined;
}

function extractAgentMessageText(item: Record<string, unknown>): string {
  if (typeof item.text === "string") {
    return item.text;
  }
  if (typeof item.content === "string") {
    return item.content;
  }
  if (Array.isArray(item.content)) {
    const parts: string[] = [];
    for (const block of item.content) {
      if (typeof block === "string") {
        parts.push(block);
      } else if (isRecord(block) && typeof block.text === "string") {
        parts.push(block.text);
      }
    }
    return parts.join("");
  }
  return "";
}

export class CodexProvider implements CliProvider {
  readonly id = "codex" as const;
  readonly displayName = "Codex CLI";

  async detect(config: ProviderConfig): Promise<CliDetectionResult> {
    try {
      const binaryPath = await resolveBinaryPath("codex", config.binaryPath);
      if (!binaryPath) {
        return {
          providerId: this.id,
          displayName: this.displayName,
          found: false,
          error: config.binaryPath.trim()
            ? `Binary not found at "${config.binaryPath.trim()}".`
            : "Could not find 'codex' on PATH.",
        };
      }
      const version = await probeBinaryVersion(binaryPath);
      return {
        providerId: this.id,
        displayName: this.displayName,
        found: true,
        binaryPath,
        version,
      };
    } catch (err) {
      return {
        providerId: this.id,
        displayName: this.displayName,
        found: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  buildArgs(req: CliRunRequest, config: ProviderConfig, schemaFilePath?: string): string[] {
    const args: string[] = [
      "exec",
      "--json",
      "--skip-git-repo-check",
      "-C",
      req.cwd,
    ];

    const model = config.model.trim();
    if (model) {
      args.push("-m", model);
    }

    if (req.mode === "inline" || req.mode === "plan" || req.mode === "chat") {
      args.push("-s", "read-only");
    } else if (req.mode === "agent") {
      args.push("-s", "workspace-write");
      if (config.autoApproveAgent === true) {
        args.push("--approve-for-me");
      }
    }

    if (req.jsonSchema && schemaFilePath) {
      args.push("--output-schema", schemaFilePath);
    }

    const extra = parseExtraArgs(config.extraArgs);
    if (extra.length > 0) {
      args.push(...extra);
    }

    if (req.sessionId) {
      args.push("resume", req.sessionId);
    }

    // Read prompt from stdin cleanly
    args.push("-");

    return args;
  }

  async run(
    req: CliRunRequest,
    config: ProviderConfig,
    onEvent: (ev: CliStreamEvent) => void,
    signal?: AbortSignal,
  ): Promise<CliRunResult> {
    const binaryPath = await resolveBinaryPath("codex", config.binaryPath);
    if (!binaryPath) {
      throw new Error(
        `Codex CLI ('codex') was not found. Configure its path in plugin settings.`,
      );
    }

    let tempSchemaPath: string | undefined;
    if (req.jsonSchema) {
      const uniqueSuffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      tempSchemaPath = path.join(os.tmpdir(), `incline-schema-${uniqueSuffix}.json`);
      await fs.promises.writeFile(tempSchemaPath, JSON.stringify(req.jsonSchema, null, 2), "utf8");
    }

    try {
      const args = this.buildArgs(req, config, tempSchemaPath);
      const effectivePrompt = combineSystemAndPrompt(req.prompt, req.systemPrompt);

      const parser = new NdjsonParser();
      const rawNonJsonLines: string[] = [];
      const emittedItemText = new Map<string, string>();
      const emittedToolIds = new Set<string>();
      const activeFallbackIds = new Map<string, string>();
      let fallbackIdCounter = 0;

      let sessionId: string | undefined = req.sessionId;
      let streamedText = "";
      let lastCompletedMessage = "";
      let isError = false;
      let errorMessage: string | undefined;
      let sawResultEvent = false;

      const handleParsedObject = (data: unknown): void => {
        if (!isRecord(data)) {
          return;
        }

        const eventType = typeof data.type === "string" ? data.type : "";

        if (eventType === "thread.started") {
          const threadId =
            asNonEmptyString(data.thread_id) ??
            asNonEmptyString(data.threadId) ??
            asNonEmptyString(data.session_id);
          if (threadId) {
            sessionId = threadId;
          }
          onEvent({
            type: "init",
            sessionId,
            raw: data,
          });
          return;
        }

        if (
          eventType === "item.started" ||
          eventType === "item.updated" ||
          eventType === "item.completed"
        ) {
          const item = isRecord(data.item) ? data.item : undefined;
          if (!item) {
            return;
          }

          const itemType = typeof item.type === "string" ? item.type : "";
          let itemId = asNonEmptyString(item.id);
          if (!itemId) {
            itemId = activeFallbackIds.get(itemType);
            if (!itemId) {
              itemId = `${itemType || "item"}-${fallbackIdCounter++}`;
              if (eventType !== "item.completed") {
                activeFallbackIds.set(itemType, itemId);
              }
            } else if (eventType === "item.completed") {
              activeFallbackIds.delete(itemType);
            }
          }

          if (itemType === "agent_message" || itemType === "message") {
            const fullText = extractAgentMessageText(item);
            const isNewItem = !emittedItemText.has(itemId);
            const prevText = emittedItemText.get(itemId) ?? "";

            if (fullText.length > 0) {
              let delta = "";
              if (fullText.startsWith(prevText)) {
                delta = fullText.slice(prevText.length);
              } else if (fullText !== prevText) {
                delta = fullText;
              }

              if (delta.length > 0) {
                const separator =
                  isNewItem && streamedText.length > 0
                    ? streamedText.endsWith("\n\n")
                      ? ""
                      : streamedText.endsWith("\n")
                        ? "\n"
                        : "\n\n"
                    : "";
                const emittedDelta = separator + delta;
                streamedText += emittedDelta;
                emittedItemText.set(itemId, fullText);
                onEvent({
                  type: "delta",
                  text: emittedDelta,
                  raw: data,
                });
              }

              if (eventType === "item.completed") {
                lastCompletedMessage = fullText;
              }
            }
            return;
          }

          if (
            itemType === "command_execution" ||
            itemType === "mcp_tool_call" ||
            itemType === "tool_call" ||
            itemType === "file_change" ||
            itemType === "web_search"
          ) {
            const command = asNonEmptyString(item.command);
            const toolName =
              asNonEmptyString(item.tool) ??
              asNonEmptyString(item.name) ??
              itemType;
            const stepName = command ? `Run: ${command}` : toolName;

            if (!emittedToolIds.has(itemId)) {
              emittedToolIds.add(itemId);
              onEvent({
                type: "tool_use",
                toolName,
                stepName,
                raw: data,
              });
            } else if (eventType === "item.completed") {
              onEvent({
                type: "step",
                stepName: command ? `Completed: ${command}` : `Completed: ${toolName}`,
                raw: data,
              });
            }
            return;
          }

          if (itemType === "reasoning") {
            const reasoningText = asNonEmptyString(item.text) ?? "Reasoning";
            onEvent({
              type: "step",
              stepName: reasoningText,
              raw: data,
            });
            return;
          }

          return;
        }

        if (eventType === "turn.completed") {
          isError = false;
          errorMessage = undefined;
          sawResultEvent = true;
          const text = lastCompletedMessage || streamedText;
          onEvent({
            type: "result",
            text,
            sessionId,
            raw: data,
          });
          return;
        }

        if (eventType === "error" || eventType === "turn.failed") {
          isError = true;
          errorMessage =
            asNonEmptyString(data.message) ??
            (isRecord(data.error) ? asNonEmptyString(data.error.message) : undefined) ??
            asNonEmptyString(data.error) ??
            "Codex CLI reported an error.";
          onEvent({
            type: "error",
            text: errorMessage,
            sessionId,
            raw: data,
          });
        }
      };

      const processItems = (
        items: Array<{ ok: true; data: unknown } | { ok: false; line: string }>,
      ): void => {
        for (const item of items) {
          if (item.ok) {
            handleParsedObject(item.data);
          } else {
            rawNonJsonLines.push(item.line);
          }
        }
      };

      const spawnResult = await spawnCliProcess({
        binaryPath,
        args,
        cwd: req.cwd,
        stdinText: effectivePrompt,
        signal,
        timeoutMs: req.timeoutMs,
        onStdoutChunk: (chunk) => {
          processItems(parser.push(chunk));
        },
      });

      processItems(parser.flush());

      if (spawnResult.aborted) {
        throw new CliExecutionError("Codex CLI request was cancelled.", {
          exitCode: spawnResult.exitCode,
          stderr: spawnResult.stderr,
          durationMs: spawnResult.durationMs,
          aborted: true,
        });
      }

      if (spawnResult.timedOut) {
        const seconds = req.timeoutMs ? Math.round(req.timeoutMs / 1000) : 0;
        const msg = seconds
          ? `Codex CLI timed out after ${seconds}s.`
          : "Codex CLI request timed out.";
        onEvent({ type: "error", text: msg, sessionId });
        throw new CliExecutionError(msg, {
          exitCode: spawnResult.exitCode,
          stderr: spawnResult.stderr,
          durationMs: spawnResult.durationMs,
          timedOut: true,
        });
      }

      const finalText =
        lastCompletedMessage ||
        streamedText ||
        rawNonJsonLines.join("\n").trim();

      if (isError || spawnResult.exitCode !== 0) {
        const finalError =
          errorMessage ??
          (spawnResult.stderr.trim() ||
            finalText ||
            `Codex CLI exited with code ${spawnResult.exitCode}.`);
        if (!isError) {
          onEvent({ type: "error", text: finalError, sessionId });
        }
        throw new CliExecutionError(finalError, {
          exitCode: spawnResult.exitCode,
          stderr: spawnResult.stderr,
          durationMs: spawnResult.durationMs,
        });
      }

      if (!sawResultEvent) {
        onEvent({
          type: "result",
          text: finalText,
          sessionId,
        });
      }

      return {
        text: finalText,
        sessionId,
        stderr: spawnResult.stderr,
        exitCode: spawnResult.exitCode,
        durationMs: spawnResult.durationMs,
      };
    } finally {
      if (tempSchemaPath) {
        await fs.promises.unlink(tempSchemaPath).catch(() => {
          // Ignore cleanup errors
        });
      }
    }
  }
}
