import * as os from "node:os";
import type {
  CliDetectionResult,
  CliRunRequest,
  CliRunResult,
  CliStreamEvent,
  ModelOption,
  ProviderConfig,
} from "../types";
import { AgyInlineWorker, createAgyStreamAccumulator, type AgyStreamSnapshot } from "./agy-worker";
import { NdjsonParser } from "./ndjson-parser";
import { parseExtraArgs, probeBinaryVersion, resolveBinaryPath } from "./path-resolver";
import {
  CliExecutionError,
  combineSystemAndPrompt,
  spawnCliProcess,
  type CliProvider,
} from "./provider";

export { createAgyStreamAccumulator, type AgyStreamSnapshot };

const INLINE_PRINT_MAX_BYTES = 128 * 1024;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export const DEFAULT_AGY_MODELS: ModelOption[] = [
  { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
  { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)" },
  { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)" },
  { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)" },
  { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)" },
  { id: "gemini-4-carbon-medium", label: "Gemini 4 Carbon (Medium)" },
  { id: "gemini-4-carbon-low", label: "Gemini 4 Carbon (Low)" },
  { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)" },
  { id: "gemini-4-hydrogen-xhigh", label: "Gemini 4 Hydrogen (XHigh)" },
  { id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen (Medium)" },
  { id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (Low)" },
  { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
  { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)" },
  { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" },
  { id: "claude-opus-5-5-medium", label: "Claude Opus 5.5 (Medium)" },
  { id: "claude-opus-5-5-low", label: "Claude Opus 5.5 (Low)" },
  { id: "claude-sonnet-5-5-high", label: "Claude Sonnet 5.5 (High)" },
  { id: "claude-sonnet-5-5-medium", label: "Claude Sonnet 5.5 (Medium)" },
  { id: "claude-sonnet-5-5-low", label: "Claude Sonnet 5.5 (Low)" },
];

export function parseAgyModelsOutput(raw: string): ModelOption[] {
  const cleaned = raw.replace(ANSI_ESCAPE_RE, "").replace(/\r\n/g, "\n");
  const lines = cleaned.split("\n");
  const seen = new Set<string>();
  const models: ModelOption[] = [];

  for (const rawLine of lines) {
    // Handle carriage-return spinner frames like "\r⠋ Fetching...\rgemini-4-neon-high  Gemini 4 Neon (High)"
    const crSegments = rawLine
      .split("\r")
      .map((s) => s.trim())
      .filter(Boolean);
    if (crSegments.length === 0) {
      continue;
    }

    const line = crSegments[crSegments.length - 1];
    if (!line || line.includes("Fetching available models")) {
      continue;
    }

    const match = /^([a-z0-9][a-z0-9._:-]+)\s{2,}(.+)$/i.exec(line);
    if (!match) {
      continue;
    }

    const id = match[1].trim();
    const label = match[2].trim();
    if (!id || !label || seen.has(id)) {
      continue;
    }

    seen.add(id);
    models.push({ id, label });
  }

  return models;
}

function shouldPassPromptInFlag(effectivePrompt: string): boolean {
  if (!effectivePrompt) {
    return false;
  }
  return Buffer.byteLength(effectivePrompt, "utf8") <= INLINE_PRINT_MAX_BYTES;
}

export class AgyProvider implements CliProvider {
  readonly id = "agy" as const;
  readonly displayName = "Antigravity CLI";
  private readonly inlineWorker = new AgyInlineWorker();
  private keepWarm = true;

  constructor() {
    this.inlineWorker.setCanPrewarm(() => this.keepWarm);
  }

  setKeepWarm(enabled: boolean, config?: ProviderConfig): void {
    this.keepWarm = enabled;
    if (!enabled) {
      this.inlineWorker.stopWarming();
    } else if (config) {
      this.inlineWorker.prewarm(config);
    }
  }

  prewarmInlineWorker(config: ProviderConfig): void {
    if (!this.keepWarm) {
      return;
    }
    this.inlineWorker.prewarm(config);
  }

  dispose(): void {
    this.inlineWorker.dispose();
  }

  async detect(config: ProviderConfig): Promise<CliDetectionResult> {
    try {
      const binaryPath = await resolveBinaryPath("agy", config.binaryPath);
      if (!binaryPath) {
        return {
          providerId: this.id,
          displayName: this.displayName,
          found: false,
          error: config.binaryPath.trim()
            ? `Binary not found at "${config.binaryPath.trim()}".`
            : "Could not find 'agy' on PATH.",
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

  async listModels(config: ProviderConfig): Promise<ModelOption[]> {
    const binaryPath = await resolveBinaryPath("agy", config.binaryPath);
    if (!binaryPath) {
      throw new Error(
        `Antigravity CLI ('agy') was not found. Configure its path in plugin settings.`,
      );
    }

    const spawnResult = await spawnCliProcess({
      binaryPath,
      args: ["models"],
      cwd: os.tmpdir(),
      timeoutMs: 15_000,
    });

    if (spawnResult.timedOut) {
      throw new Error("Timed out waiting for 'agy models'.");
    }

    if (spawnResult.exitCode !== 0) {
      const errDetail = spawnResult.stderr.trim() || spawnResult.stdout.trim();
      throw new Error(errDetail || `'agy models' exited with code ${spawnResult.exitCode}.`);
    }

    return parseAgyModelsOutput(spawnResult.stdout);
  }

  buildArgs(req: CliRunRequest, config: ProviderConfig, _schemaFilePath?: string): string[] {
    const args: string[] = ["--output-format", "stream-json"];

    const model =
      req.mode === "inline" && config.inlineModel?.trim()
        ? config.inlineModel.trim()
        : config.model.trim();
    if (model) {
      args.push("--model", model);
    }

    const effort = config.effort?.trim();
    if (effort) {
      args.push("--effort", effort);
    }

    if (req.sessionId) {
      args.push("--resume", req.sessionId);
    }

    if (req.jsonSchema) {
      args.push("--json-schema", JSON.stringify(req.jsonSchema));
    }

    if (req.mode === "inline") {
      args.push("--disable-slash-commands");
    } else if (req.mode === "plan" || req.mode === "chat") {
      args.push("--mode", "plan");
    } else if (req.mode === "agent") {
      if (config.autoApproveAgent === true) {
        args.push("--mode", "accept-edits", "--dangerously-skip-permissions");
      }
    }

    const extra = parseExtraArgs(config.extraArgs);
    if (extra.length > 0) {
      args.push(...extra);
    }

    const effectivePrompt = combineSystemAndPrompt(req.prompt, req.systemPrompt);
    if (shouldPassPromptInFlag(effectivePrompt)) {
      args.push(`--print=${effectivePrompt}`);
    } else {
      args.push("--print=");
    }

    return args;
  }

  async run(
    req: CliRunRequest,
    config: ProviderConfig,
    onEvent: (ev: CliStreamEvent) => void,
    signal?: AbortSignal,
  ): Promise<CliRunResult> {
    const effectivePrompt = combineSystemAndPrompt(req.prompt, req.systemPrompt);

    if (this.keepWarm && req.mode === "inline" && !req.sessionId && !req.jsonSchema) {
      return this.inlineWorker.runTurn({
        prompt: effectivePrompt,
        config,
        onEvent,
        signal,
        timeoutMs: req.timeoutMs,
        prewarmAfterRecycle: true,
      });
    }

    const binaryPath = await resolveBinaryPath("agy", config.binaryPath);
    if (!binaryPath) {
      throw new Error(
        `Antigravity CLI ('agy') was not found. Configure its path in plugin settings.`,
      );
    }

    const useInlinePrintFlag = shouldPassPromptInFlag(effectivePrompt);
    const args = this.buildArgs(req, config);

    const parser = new NdjsonParser();
    const rawNonJsonLines: string[] = [];

    const streamState = createAgyStreamAccumulator(req.sessionId, onEvent);

    const processItems = (
      items: Array<{ ok: true; data: unknown } | { ok: false; line: string }>,
    ): void => {
      for (const item of items) {
        if (item.ok) {
          streamState.handleObject(item.data);
        } else {
          rawNonJsonLines.push(item.line);
        }
      }
    };

    const spawnResult = await spawnCliProcess({
      binaryPath,
      args,
      cwd: req.cwd,
      stdinText: useInlinePrintFlag ? undefined : effectivePrompt,
      signal,
      timeoutMs: req.timeoutMs,
      onStdoutChunk: (chunk) => {
        processItems(parser.push(chunk));
      },
    });

    processItems(parser.flush());

    const snapshot = streamState.getState();

    if (spawnResult.aborted) {
      throw new CliExecutionError("Antigravity CLI request was cancelled.", {
        exitCode: spawnResult.exitCode,
        stderr: spawnResult.stderr,
        durationMs: spawnResult.durationMs,
        aborted: true,
      });
    }

    if (spawnResult.timedOut) {
      const seconds = req.timeoutMs ? Math.round(req.timeoutMs / 1000) : 0;
      const msg = seconds
        ? `Antigravity CLI timed out after ${seconds}s.`
        : "Antigravity CLI request timed out.";
      onEvent({ type: "error", text: msg, sessionId: snapshot.sessionId });
      throw new CliExecutionError(msg, {
        exitCode: spawnResult.exitCode,
        stderr: spawnResult.stderr,
        durationMs: spawnResult.durationMs,
        timedOut: true,
      });
    }

    const hasStructuredOutput =
      snapshot.sawResultEvent ||
      snapshot.streamedText.length > 0 ||
      snapshot.assistantFallbackText.length > 0;

    const fallbackText =
      snapshot.resultText ??
      (snapshot.streamedText.length > 0
        ? snapshot.streamedText
        : snapshot.assistantFallbackText.length > 0
          ? snapshot.assistantFallbackText
          : rawNonJsonLines.join("\n").trim());

    if (snapshot.isError || spawnResult.exitCode !== 0) {
      const finalError =
        snapshot.errorMessage ??
        (spawnResult.stderr.trim() ||
          fallbackText ||
          `Antigravity CLI exited with code ${spawnResult.exitCode}.`);
      if (!snapshot.isError) {
        onEvent({ type: "error", text: finalError, sessionId: snapshot.sessionId });
      }
      throw new CliExecutionError(finalError, {
        exitCode: spawnResult.exitCode,
        stderr: spawnResult.stderr,
        durationMs: spawnResult.durationMs,
      });
    }

    if (
      (req.mode === "inline" || req.mode === "plan" || req.mode === "chat") &&
      !hasStructuredOutput &&
      spawnResult.stderr.trim().length > 0
    ) {
      const errMsg = spawnResult.stderr.trim();
      onEvent({ type: "error", text: errMsg, sessionId: snapshot.sessionId });
      throw new CliExecutionError(errMsg, {
        exitCode: spawnResult.exitCode,
        stderr: spawnResult.stderr,
        durationMs: spawnResult.durationMs,
      });
    }

    if (!snapshot.sawResultEvent) {
      onEvent({
        type: "result",
        text: fallbackText,
        sessionId: snapshot.sessionId,
      });
    }

    return {
      text: fallbackText,
      sessionId: snapshot.sessionId,
      stderr: spawnResult.stderr,
      exitCode: spawnResult.exitCode,
      durationMs: spawnResult.durationMs,
    };
  }
}
