import type {
  CliDetectionResult,
  CliRunRequest,
  CliRunResult,
  CliStreamEvent,
  ProviderConfig,
} from "../types";
import { NdjsonParser } from "./ndjson-parser";
import { parseExtraArgs, probeBinaryVersion, resolveBinaryPath } from "./path-resolver";
import { CliExecutionError, spawnCliProcess, type CliProvider } from "./provider";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  return undefined;
}

export class ClaudeProvider implements CliProvider {
  readonly id = "claude" as const;
  readonly displayName = "Claude Code";

  async detect(config: ProviderConfig): Promise<CliDetectionResult> {
    try {
      const binaryPath = await resolveBinaryPath("claude", config.binaryPath);
      if (!binaryPath) {
        return {
          providerId: this.id,
          displayName: this.displayName,
          found: false,
          error: config.binaryPath.trim()
            ? `Binary not found at "${config.binaryPath.trim()}".`
            : "Could not find 'claude' on PATH.",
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

  buildArgs(req: CliRunRequest, config: ProviderConfig, _schemaFilePath?: string): string[] {
    const args: string[] = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
    ];

    const model = config.model.trim();
    if (model) {
      args.push("--model", model);
    }

    if (req.sessionId) {
      args.push("--resume", req.sessionId);
    }

    const systemPrompt = req.systemPrompt?.trim();
    if (systemPrompt) {
      args.push("--append-system-prompt", systemPrompt);
    }

    if (req.jsonSchema) {
      args.push("--json-schema", JSON.stringify(req.jsonSchema));
    }

    if (req.mode === "inline") {
      args.push("--tools", "");
    } else if (req.mode === "plan" || req.mode === "chat") {
      args.push("--tools", "Read,Glob,Grep");
    } else if (req.mode === "agent") {
      if (config.autoApproveAgent === true) {
        args.push("--permission-mode", "acceptEdits");
      }
    }

    const extra = parseExtraArgs(config.extraArgs);
    if (extra.length > 0) {
      args.push(...extra);
    }

    return args;
  }

  async run(
    req: CliRunRequest,
    config: ProviderConfig,
    onEvent: (ev: CliStreamEvent) => void,
    signal?: AbortSignal,
  ): Promise<CliRunResult> {
    const binaryPath = await resolveBinaryPath("claude", config.binaryPath);
    if (!binaryPath) {
      throw new Error(
        `Claude Code ('claude') was not found. Configure its path in plugin settings.`,
      );
    }

    const args = this.buildArgs(req, config);
    const parser = new NdjsonParser();
    const rawNonJsonLines: string[] = [];
    const emittedToolUseIds = new Set<string>();

    let sessionId: string | undefined = req.sessionId;
    let streamedText = "";
    let assistantFallbackText = "";
    let resultText: string | undefined;
    let isError = false;
    let errorMessage: string | undefined;
    let sawResultEvent = false;

    const handleParsedObject = (data: unknown): void => {
      if (!isRecord(data)) {
        return;
      }

      const eventType = typeof data.type === "string" ? data.type : "";
      const extractedSession = asNonEmptyString(data.session_id);
      if (extractedSession) {
        sessionId = extractedSession;
      }

      if (eventType === "system") {
        const subtype = asNonEmptyString(data.subtype);
        if (!subtype || subtype === "init") {
          onEvent({
            type: "init",
            sessionId,
            raw: data,
          });
        }
        return;
      }

      if (eventType === "stream_event") {
        const inner = isRecord(data.event) ? data.event : undefined;
        if (!inner) {
          return;
        }

        const innerType = typeof inner.type === "string" ? inner.type : "";

        if (innerType === "content_block_start" && isRecord(inner.content_block)) {
          const block = inner.content_block;
          if (block.type === "tool_use") {
            const toolId = asNonEmptyString(block.id);
            if (toolId) {
              emittedToolUseIds.add(toolId);
            }
            onEvent({
              type: "tool_use",
              toolName: asNonEmptyString(block.name) ?? "tool",
              raw: data,
            });
          }
          return;
        }

        if (isRecord(inner.delta) && typeof inner.delta.text === "string") {
          const deltaText = inner.delta.text;
          if (deltaText.length > 0) {
            streamedText += deltaText;
            onEvent({
              type: "delta",
              text: deltaText,
              raw: data,
            });
          }
        }
        return;
      }

      if (eventType === "assistant") {
        const messageObj = isRecord(data.message) ? data.message : data;
        const contentBlocks = Array.isArray(messageObj.content) ? messageObj.content : [];
        const textParts: string[] = [];

        for (const block of contentBlocks) {
          if (!isRecord(block)) continue;
          if (block.type === "tool_use") {
            const toolId = asNonEmptyString(block.id);
            if (!toolId || !emittedToolUseIds.has(toolId)) {
              if (toolId) {
                emittedToolUseIds.add(toolId);
              }
              onEvent({
                type: "tool_use",
                toolName: asNonEmptyString(block.name) ?? "tool",
                raw: block,
              });
            }
          } else if (block.type === "text" && typeof block.text === "string") {
            textParts.push(block.text);
          }
        }

        if (textParts.length > 0) {
          assistantFallbackText = textParts.join("");
        }
        return;
      }

      if (eventType === "result") {
        sawResultEvent = true;

        const subtype = typeof data.subtype === "string" ? data.subtype : "";
        if (data.is_error === true || subtype.startsWith("error")) {
          isError = true;
          const errorsArr = Array.isArray(data.errors)
            ? data.errors.filter((item): item is string => typeof item === "string")
            : [];
          errorMessage =
            asNonEmptyString(data.result) ??
            (errorsArr.length > 0 ? errorsArr.join("; ") : undefined) ??
            asNonEmptyString(data.error) ??
            "Claude Code returned an error.";
          onEvent({
            type: "error",
            text: errorMessage,
            sessionId,
            raw: data,
          });
          return;
        }

        if (data.structured_output !== undefined && data.structured_output !== null) {
          resultText =
            typeof data.structured_output === "string"
              ? data.structured_output
              : JSON.stringify(data.structured_output);
        } else if (typeof data.result === "string" && data.result.length > 0) {
          resultText = data.result;
        }

        onEvent({
          type: "result",
          text: resultText ?? (streamedText || assistantFallbackText),
          sessionId,
          raw: data,
        });
        return;
      }

      if (eventType === "error") {
        isError = true;
        errorMessage =
          asNonEmptyString(data.message) ??
          (isRecord(data.error) ? asNonEmptyString(data.error.message) : undefined) ??
          asNonEmptyString(data.error) ??
          "Claude Code reported an error.";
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
      stdinText: req.prompt,
      signal,
      timeoutMs: req.timeoutMs,
      onStdoutChunk: (chunk) => {
        processItems(parser.push(chunk));
      },
    });

    processItems(parser.flush());

    if (spawnResult.aborted) {
      throw new CliExecutionError("Claude Code request was cancelled.", {
        exitCode: spawnResult.exitCode,
        stderr: spawnResult.stderr,
        durationMs: spawnResult.durationMs,
        aborted: true,
      });
    }

    if (spawnResult.timedOut) {
      const seconds = req.timeoutMs ? Math.round(req.timeoutMs / 1000) : 0;
      const msg = seconds
        ? `Claude Code timed out after ${seconds}s.`
        : "Claude Code request timed out.";
      onEvent({ type: "error", text: msg, sessionId });
      throw new CliExecutionError(msg, {
        exitCode: spawnResult.exitCode,
        stderr: spawnResult.stderr,
        durationMs: spawnResult.durationMs,
        timedOut: true,
      });
    }

    const finalText =
      resultText ??
      (streamedText.length > 0
        ? streamedText
        : assistantFallbackText.length > 0
          ? assistantFallbackText
          : rawNonJsonLines.join("\n").trim());

    if (isError || spawnResult.exitCode !== 0) {
      const finalError =
        errorMessage ??
        (spawnResult.stderr.trim() ||
          finalText ||
          `Claude Code exited with code ${spawnResult.exitCode}.`);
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
  }
}
