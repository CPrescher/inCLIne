import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as os from "node:os";
import type { CliRunResult, CliStreamEvent, ProviderConfig } from "../types";
import { NdjsonParser } from "./ndjson-parser";
import { parseExtraArgs, resolveBinaryPath } from "./path-resolver";
import { buildSpawnEnv, CliExecutionError } from "./provider";

export const MAX_INLINE_WORKER_TURNS = 1;
const READY_TIMEOUT_MS = 20_000;
const STDERR_BUFFER_LIMIT = 8192;
const SUCCESS_RESULT_STATUSES = new Set(["success", "ok", "completed", "done"]);

export function formatAgyStreamInputMessage(content: string): string {
  return JSON.stringify({ event: "user", message: { content } }) + "\n";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  return undefined;
}

function extractTextFromValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (isRecord(item) && typeof item.text === "string") {
        parts.push(item.text);
      }
    }
    return parts.length > 0 ? parts.join("") : undefined;
  }
  if (isRecord(value)) {
    if (typeof value.text === "string") {
      return value.text;
    }
    return JSON.stringify(value);
  }
  return undefined;
}

export interface AgyStreamSnapshot {
  sessionId?: string;
  streamedText: string;
  assistantFallbackText: string;
  resultText?: string;
  errorMessage?: string;
  isError: boolean;
  sawResultEvent: boolean;
}

export function createAgyStreamAccumulator(
  initialSessionId: string | undefined,
  onEvent: (ev: CliStreamEvent) => void,
): {
  handleObject: (data: unknown) => void;
  getState: () => AgyStreamSnapshot;
} {
  let sessionId: string | undefined = initialSessionId;
  let streamedText = "";
  let assistantFallbackText = "";
  let resultText: string | undefined;
  let errorMessage: string | undefined;
  let isError = false;
  let sawResultEvent = false;

  const handleObject = (data: unknown): void => {
    if (!isRecord(data)) {
      return;
    }

    const eventType = asNonEmptyString(data.event) ?? asNonEmptyString(data.type) ?? "";
    const nestedInit = isRecord(data.init) ? data.init : undefined;
    const nestedStep = isRecord(data.step_update) ? data.step_update : undefined;
    const nestedResult = isRecord(data.result) ? data.result : undefined;

    const extractedSession =
      asNonEmptyString(data.conversation_id) ??
      asNonEmptyString(data.session_id) ??
      asNonEmptyString(data.sessionId) ??
      (nestedInit ? asNonEmptyString(nestedInit.conversation_id) : undefined) ??
      (nestedStep ? asNonEmptyString(nestedStep.conversation_id) : undefined) ??
      (nestedResult ? asNonEmptyString(nestedResult.conversation_id) : undefined);

    if (extractedSession) {
      sessionId = extractedSession;
    }

    if (eventType === "init" || eventType === "system" || eventType === "start") {
      onEvent({
        type: "init",
        sessionId,
        raw: data,
      });
      return;
    }

    if (eventType === "step_update" || eventType === "step") {
      const payload = nestedStep ?? data;
      const stepType =
        asNonEmptyString(payload.step_type) ?? asNonEmptyString(payload.stepType);
      const deltaText =
        typeof payload.text_delta === "string"
          ? payload.text_delta
          : typeof payload.delta === "string"
            ? payload.delta
            : undefined;

      if (deltaText && deltaText.length > 0 && (!stepType || stepType === "agent_response")) {
        streamedText += deltaText;
        onEvent({
          type: "delta",
          text: deltaText,
          sessionId,
          raw: data,
        });
        return;
      }

      const toolName =
        asNonEmptyString(payload.tool_name) ?? asNonEmptyString(payload.tool);
      if (toolName) {
        onEvent({
          type: "tool_use",
          toolName,
          sessionId,
          raw: data,
        });
        return;
      }

      const title = asNonEmptyString(payload.title);
      const message =
        asNonEmptyString(payload.message) ?? asNonEmptyString(payload.status);

      if (stepType === "user_input" || stepType === "agent_response") {
        return;
      }

      const stepName =
        title && stepType && title !== stepType
          ? `${stepType}: ${title}`
          : title ?? stepType ?? message ?? "Working...";
      onEvent({
        type: "step",
        stepName,
        sessionId,
        raw: data,
      });
      return;
    }

    if (eventType === "tool_use" || eventType === "tool_call") {
      const toolName =
        asNonEmptyString(data.tool_name) ??
        asNonEmptyString(data.name) ??
        asNonEmptyString(data.tool) ??
        "tool";
      onEvent({
        type: "tool_use",
        toolName,
        sessionId,
        raw: data,
      });
      return;
    }

    if (
      eventType === "delta" ||
      eventType === "text" ||
      eventType === "content" ||
      eventType === "assistant_delta" ||
      eventType === "content_block_delta"
    ) {
      let deltaText: string | undefined;
      if (typeof data.text_delta === "string") {
        deltaText = data.text_delta;
      } else if (typeof data.text === "string") {
        deltaText = data.text;
      } else if (typeof data.delta === "string") {
        deltaText = data.delta;
      } else if (isRecord(data.delta) && typeof data.delta.text === "string") {
        deltaText = data.delta.text;
      } else if (typeof data.content === "string") {
        deltaText = data.content;
      }

      if (deltaText && deltaText.length > 0) {
        streamedText += deltaText;
        onEvent({
          type: "delta",
          text: deltaText,
          sessionId,
          raw: data,
        });
      }
      return;
    }

    if (eventType === "assistant" || eventType === "message") {
      const msgText =
        extractTextFromValue(data.text) ??
        extractTextFromValue(data.content) ??
        (isRecord(data.message) ? extractTextFromValue(data.message.content) : undefined);
      if (msgText) {
        assistantFallbackText = msgText;
      }
      return;
    }

    if (eventType === "result" || eventType === "final" || eventType === "done") {
      sawResultEvent = true;
      const payload = nestedResult ?? data;

      const statusStr =
        typeof payload.status === "string"
          ? payload.status.trim().toLowerCase()
          : typeof data.status === "string"
            ? data.status.trim().toLowerCase()
            : "";
      const isErrorStatus = statusStr.length > 0 && !SUCCESS_RESULT_STATUSES.has(statusStr);

      if (payload.is_error === true || data.is_error === true || isErrorStatus) {
        isError = true;
        errorMessage =
          asNonEmptyString(payload.error) ??
          (isRecord(payload.error) ? asNonEmptyString(payload.error.message) : undefined) ??
          asNonEmptyString(payload.message) ??
          asNonEmptyString(payload.response) ??
          asNonEmptyString(data.error) ??
          asNonEmptyString(data.message) ??
          (isErrorStatus
            ? `Antigravity CLI returned status "${statusStr}".`
            : "Antigravity CLI returned an error.");
        onEvent({
          type: "error",
          text: errorMessage,
          sessionId,
          raw: data,
        });
        return;
      }

      let extracted: string | undefined;
      if (payload.structured_output !== undefined && payload.structured_output !== null) {
        extracted =
          typeof payload.structured_output === "string"
            ? payload.structured_output
            : JSON.stringify(payload.structured_output);
      } else if (payload.response !== undefined && payload.response !== null) {
        extracted = extractTextFromValue(payload.response);
      } else if (!nestedResult && data.result !== undefined && data.result !== null) {
        extracted = extractTextFromValue(data.result);
      } else if (payload.text !== undefined && payload.text !== null) {
        extracted = extractTextFromValue(payload.text);
      } else if (payload.output !== undefined && payload.output !== null) {
        extracted = extractTextFromValue(payload.output);
      }

      if (extracted !== undefined && extracted.length > 0) {
        resultText = extracted;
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
        asNonEmptyString(data.error) ??
        (isRecord(data.error) ? asNonEmptyString(data.error.message) : undefined) ??
        "Antigravity CLI reported an error.";
      onEvent({
        type: "error",
        text: errorMessage,
        sessionId,
        raw: data,
      });
    }
  };

  return {
    handleObject,
    getState: () => ({
      sessionId,
      streamedText,
      assistantFallbackText,
      resultText,
      errorMessage,
      isError,
      sawResultEvent,
    }),
  };
}

interface ActiveTurnHandlers {
  onObject: (data: unknown) => void;
  onStderr: (chunk: string) => void;
  onExit: (code: number | null, reason?: string) => void;
}

export interface AgyWorkerTurnOptions {
  prompt: string;
  config: ProviderConfig;
  onEvent: (ev: CliStreamEvent) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
  prewarmAfterRecycle?: boolean;
}

export class AgyInlineWorker {
  private child: ChildProcessWithoutNullStreams | null = null;
  private configKey = "";
  private turnCount = 0;
  private stderrBuffer = "";
  private ready = false;
  private readyPromise: Promise<void> | null = null;
  private resolveReady: (() => void) | null = null;
  private rejectReady: ((err: Error) => void) | null = null;
  private activeTurn: ActiveTurnHandlers | null = null;
  private turnChain: Promise<void> = Promise.resolve();
  private parser = new NdjsonParser();
  private prewarmInFlight: Promise<void> | null = null;
  private pendingPrewarmConfig: ProviderConfig | null = null;
  private generation = 0;
  private disposed = false;
  private canPrewarm: () => boolean = () => true;

  setCanPrewarm(fn: () => boolean): void {
    this.canPrewarm = fn;
  }

  stopWarming(): void {
    this.pendingPrewarmConfig = null;
    if (this.activeTurn === null) {
      this.terminateWorker("Antigravity CLI worker prewarming was disabled.");
    }
  }

  private buildConfigKey(binaryPath: string, config: ProviderConfig): string {
    const effectiveModel = config.inlineModel?.trim() || config.model.trim();
    return JSON.stringify({
      binaryPath,
      model: effectiveModel,
      effort: config.effort?.trim() ?? "",
      extraArgs: config.extraArgs.trim(),
    });
  }

  private buildWorkerArgs(config: ProviderConfig): string[] {
    const args: string[] = [
      "-p",
      "",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
    ];

    const model = config.inlineModel?.trim() || config.model.trim();
    if (model) {
      args.push("--model", model);
    }

    const effort = config.effort?.trim();
    if (effort) {
      args.push("--effort", effort);
    }

    const extra = parseExtraArgs(config.extraArgs);
    if (extra.length > 0) {
      args.push(...extra);
    }

    return args;
  }

  private isAlive(): boolean {
    return (
      this.child !== null &&
      !this.child.killed &&
      this.child.exitCode === null &&
      this.child.signalCode === null &&
      this.child.stdin.writable
    );
  }

  private extractStartupError(obj: Record<string, unknown>): string | undefined {
    const ev = asNonEmptyString(obj.event) ?? asNonEmptyString(obj.type);
    if (ev === "error") {
      return (
        asNonEmptyString(obj.message) ??
        asNonEmptyString(obj.error) ??
        (isRecord(obj.error) ? asNonEmptyString(obj.error.message) : undefined) ??
        "Antigravity CLI reported an error during startup."
      );
    }
    if (ev === "result" || ev === "final" || ev === "done") {
      const nestedResult = isRecord(obj.result) ? obj.result : undefined;
      const payload = nestedResult ?? obj;
      const statusStr =
        typeof payload.status === "string"
          ? payload.status.trim().toLowerCase()
          : typeof obj.status === "string"
            ? obj.status.trim().toLowerCase()
            : "";
      const isErrStatus = statusStr.length > 0 && !SUCCESS_RESULT_STATUSES.has(statusStr);
      if (payload.is_error === true || obj.is_error === true || isErrStatus) {
        return (
          asNonEmptyString(payload.error) ??
          (isRecord(payload.error) ? asNonEmptyString(payload.error.message) : undefined) ??
          asNonEmptyString(payload.message) ??
          asNonEmptyString(payload.response) ??
          asNonEmptyString(obj.error) ??
          asNonEmptyString(obj.message) ??
          (isErrStatus
            ? `Antigravity CLI returned status "${statusStr}" during startup.`
            : "Antigravity CLI returned an error during startup.")
        );
      }
    }
    return undefined;
  }

  private spawnWorker(binaryPath: string, config: ProviderConfig): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new Error("Antigravity CLI worker was disposed."));
    }

    this.terminateWorker("Antigravity CLI worker restarted.");

    const key = this.buildConfigKey(binaryPath, config);
    const args = this.buildWorkerArgs(config);

    const child = spawn(binaryPath, args, {
      cwd: os.tmpdir(),
      env: buildSpawnEnv(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    this.child = child;
    this.configKey = key;
    this.turnCount = 0;
    this.stderrBuffer = "";
    this.ready = false;
    this.parser = new NdjsonParser();
    const startupNonJsonLines: string[] = [];

    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    // Prevent unhandled rejection if prewarm fails before any turn awaits readyPromise
    this.readyPromise.catch(() => {});

    const startupTimer = setTimeout(() => {
      if (!this.ready && this.child === child) {
        const msg = "Timed out waiting for background agy worker to initialize.";
        const rejectReady = this.rejectReady;
        this.rejectReady = null;
        this.resolveReady = null;
        rejectReady?.(new Error(msg));
        this.terminateWorker(msg);
      }
    }, READY_TIMEOUT_MS);
    if (typeof startupTimer.unref === "function") {
      startupTimer.unref();
    }

    child.stdin.on("error", () => {
      // Ignore EPIPE / stream errors when child closes stdin early
    });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (this.child !== child) {
        return;
      }
      const items = this.parser.push(chunk);
      for (const item of items) {
        if (!item.ok) {
          if (!this.ready && item.line.trim()) {
            startupNonJsonLines.push(item.line.trim());
          }
          continue;
        }
        const obj = item.data;
        if (!this.ready && isRecord(obj)) {
          const ev = asNonEmptyString(obj.event) ?? asNonEmptyString(obj.type);
          if (ev === "init" || ev === "system" || ev === "start") {
            this.ready = true;
            clearTimeout(startupTimer);
            this.resolveReady?.();
          } else {
            const startupErr = this.extractStartupError(obj);
            if (startupErr) {
              clearTimeout(startupTimer);
              const rejectReady = this.rejectReady;
              this.rejectReady = null;
              this.resolveReady = null;
              rejectReady?.(new Error(startupErr));
              this.terminateWorker(startupErr);
              return;
            }
          }
        }
        this.activeTurn?.onObject(obj);
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (this.child !== child) {
        return;
      }
      this.stderrBuffer = (this.stderrBuffer + chunk).slice(-STDERR_BUFFER_LIMIT);
      this.activeTurn?.onStderr(chunk);
    });

    child.on("error", (err) => {
      clearTimeout(startupTimer);
      if (this.child !== child) {
        return;
      }
      const wrapped = err instanceof Error ? err : new Error(String(err));
      if (!this.ready) {
        this.rejectReady?.(wrapped);
      }
      const turn = this.activeTurn;
      this.activeTurn = null;
      this.child = null;
      this.ready = false;
      this.readyPromise = null;
      this.resolveReady = null;
      this.rejectReady = null;
      turn?.onExit(-1, wrapped.message);
    });

    child.on("close", (code) => {
      clearTimeout(startupTimer);
      if (this.child !== child) {
        return;
      }
      // Flush any trailing parsed item
      const trailing = this.parser.flush();
      for (const item of trailing) {
        if (item.ok) {
          if (!this.ready && isRecord(item.data)) {
            const startupErr = this.extractStartupError(item.data);
            if (startupErr) {
              this.rejectReady?.(new Error(startupErr));
              this.rejectReady = null;
              this.resolveReady = null;
            }
          }
          this.activeTurn?.onObject(item.data);
        } else if (!this.ready && item.line.trim()) {
          startupNonJsonLines.push(item.line.trim());
        }
      }
      if (!this.ready && this.rejectReady) {
        const msg =
          this.stderrBuffer.trim() ||
          startupNonJsonLines.join("\n").trim() ||
          `Background agy worker exited during startup (code ${code ?? -1}).`;
        this.rejectReady(new Error(msg));
      }
      const turn = this.activeTurn;
      this.activeTurn = null;
      this.child = null;
      this.ready = false;
      this.readyPromise = null;
      this.resolveReady = null;
      this.rejectReady = null;
      turn?.onExit(code);
    });

    return this.readyPromise;
  }

  private async ensureWorker(
    config: ProviderConfig,
    signal?: AbortSignal,
    isPrewarm = false,
  ): Promise<void> {
    if (this.disposed) {
      if (isPrewarm) return;
      throw new Error("Antigravity CLI worker was disposed.");
    }
    if (signal?.aborted) {
      throw new CliExecutionError("Antigravity CLI request was cancelled.", {
        exitCode: -1,
        stderr: "",
        durationMs: 0,
        aborted: true,
      });
    }
    if (isPrewarm && (!this.canPrewarm() || this.activeTurn !== null)) {
      return;
    }

    const startGeneration = this.generation;
    const binaryPath = await resolveBinaryPath("agy", config.binaryPath);

    if (this.disposed || this.generation !== startGeneration) {
      if (isPrewarm) return;
      throw new Error("Antigravity CLI worker was disposed.");
    }
    if (signal?.aborted) {
      throw new CliExecutionError("Antigravity CLI request was cancelled.", {
        exitCode: -1,
        stderr: "",
        durationMs: 0,
        aborted: true,
      });
    }
    if (isPrewarm && (!this.canPrewarm() || this.activeTurn !== null)) {
      return;
    }

    if (!binaryPath) {
      throw new Error(
        "Antigravity CLI ('agy') was not found. Configure its path in plugin settings.",
      );
    }

    const desiredKey = this.buildConfigKey(binaryPath, config);
    if (
      this.isAlive() &&
      this.configKey === desiredKey &&
      this.turnCount < MAX_INLINE_WORKER_TURNS &&
      this.readyPromise
    ) {
      return this.readyPromise;
    }

    return this.spawnWorker(binaryPath, config);
  }

  prewarm(config: ProviderConfig): void {
    if (this.disposed || !this.canPrewarm()) {
      this.pendingPrewarmConfig = null;
      return;
    }
    if (this.activeTurn !== null || this.prewarmInFlight) {
      this.pendingPrewarmConfig = config;
      return;
    }

    const runPrewarm = (targetConfig: ProviderConfig): void => {
      if (this.disposed || !this.canPrewarm() || this.activeTurn !== null) {
        return;
      }
      this.prewarmInFlight = (async () => {
        try {
          await this.ensureWorker(targetConfig, undefined, true);
        } catch {
          // Silent best-effort prewarm; actual runTurn surfaces errors if invoked
        } finally {
          this.prewarmInFlight = null;
          const nextConfig = this.pendingPrewarmConfig;
          this.pendingPrewarmConfig = null;
          if (nextConfig && !this.disposed && this.canPrewarm() && this.activeTurn === null) {
            runPrewarm(nextConfig);
          }
        }
      })();
    };

    runPrewarm(config);
  }

  async runTurn(options: AgyWorkerTurnOptions): Promise<CliRunResult> {
    const { prompt, config, onEvent, signal, timeoutMs, prewarmAfterRecycle } = options;

    if (signal?.aborted) {
      throw new CliExecutionError("Antigravity CLI request was cancelled.", {
        exitCode: -1,
        stderr: "",
        durationMs: 0,
        aborted: true,
      });
    }

    const execute = async (): Promise<CliRunResult> => {
      if (signal?.aborted) {
        throw new CliExecutionError("Antigravity CLI request was cancelled.", {
          exitCode: -1,
          stderr: "",
          durationMs: 0,
          aborted: true,
        });
      }

      const startTime = Date.now();
      const prepareWorker = async (): Promise<void> => {
        if (this.prewarmInFlight) {
          await this.prewarmInFlight.catch(() => {});
        }
        await this.ensureWorker(config, signal);
      };
      await this.awaitWithSignalAndTimeout(prepareWorker(), signal, timeoutMs, startTime, onEvent);

      const remainingMs =
        timeoutMs && timeoutMs > 0
          ? Math.max(1, timeoutMs - (Date.now() - startTime))
          : undefined;

      const child = this.child;
      if (!child || !this.isAlive()) {
        throw new CliExecutionError("Antigravity CLI worker is not running.", {
          exitCode: -1,
          stderr: this.stderrBuffer,
          durationMs: Date.now() - startTime,
        });
      }

      const accumulator = createAgyStreamAccumulator(undefined, onEvent);
      let turnStderr = "";

      return await new Promise<CliRunResult>((resolve, reject) => {
        let settled = false;
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

        const cleanup = (): void => {
          if (timeoutTimer) {
            clearTimeout(timeoutTimer);
            timeoutTimer = undefined;
          }
          if (signal) {
            signal.removeEventListener("abort", onAbort);
          }
          if (this.activeTurn === turnHandlers) {
            this.activeTurn = null;
          }
        };

        const drainPrewarm = (forcePrewarm: boolean): void => {
          const nextPrewarm =
            this.pendingPrewarmConfig ?? (forcePrewarm && prewarmAfterRecycle ? config : null);
          this.pendingPrewarmConfig = null;
          if (nextPrewarm) {
            this.prewarm(nextPrewarm);
          }
        };

        const finishSuccess = (): void => {
          if (settled) return;
          settled = true;
          cleanup();

          const snapshot = accumulator.getState();
          const finalText =
            snapshot.resultText ??
            (snapshot.streamedText.length > 0
              ? snapshot.streamedText
              : snapshot.assistantFallbackText);

          this.turnCount += 1;
          const recycled = this.turnCount >= MAX_INLINE_WORKER_TURNS;
          if (recycled) {
            this.terminateWorker("Antigravity CLI worker recycled.");
          }
          drainPrewarm(recycled);

          resolve({
            text: finalText,
            sessionId: snapshot.sessionId,
            stderr: turnStderr,
            exitCode: 0,
            durationMs: Date.now() - startTime,
          });
        };

        const finishError = (err: Error, recycle = false): void => {
          if (settled) return;
          settled = true;
          cleanup();
          if (recycle) {
            this.terminateWorker("Antigravity CLI worker recycled after error.");
          }
          drainPrewarm(recycle);
          reject(err);
        };

        const onAbort = (): void => {
          finishError(
            new CliExecutionError("Antigravity CLI request was cancelled.", {
              exitCode: -1,
              stderr: turnStderr,
              durationMs: Date.now() - startTime,
              aborted: true,
            }),
            true,
          );
        };

        if (signal) {
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
        }

        if (remainingMs && remainingMs > 0) {
          timeoutTimer = setTimeout(() => {
            const seconds = Math.round((timeoutMs ?? remainingMs) / 1000);
            const msg = `Antigravity CLI timed out after ${seconds}s.`;
            onEvent({ type: "error", text: msg });
            finishError(
              new CliExecutionError(msg, {
                exitCode: -1,
                stderr: turnStderr,
                durationMs: Date.now() - startTime,
                timedOut: true,
              }),
              true,
            );
          }, remainingMs);
          if (typeof timeoutTimer.unref === "function") {
            timeoutTimer.unref();
          }
        }

        const turnHandlers: ActiveTurnHandlers = {
          onObject: (data) => {
            accumulator.handleObject(data);
            const snapshot = accumulator.getState();
            if (snapshot.isError) {
              const msg = snapshot.errorMessage ?? "Antigravity CLI returned an error.";
              finishError(
                new CliExecutionError(msg, {
                  exitCode: 1,
                  stderr: turnStderr,
                  durationMs: Date.now() - startTime,
                }),
                true,
              );
              return;
            }
            if (snapshot.sawResultEvent) {
              finishSuccess();
            }
          },
          onStderr: (chunk) => {
            turnStderr = (turnStderr + chunk).slice(-STDERR_BUFFER_LIMIT);
          },
          onExit: (code, reason) => {
            const snapshot = accumulator.getState();
            if (snapshot.sawResultEvent && !snapshot.isError) {
              finishSuccess();
              return;
            }
            const trimmedStderr = turnStderr.trim();
            const msg =
              snapshot.errorMessage ??
              (reason ||
                trimmedStderr ||
                `Antigravity CLI exited unexpectedly (code ${code ?? -1}).`);
            onEvent({ type: "error", text: msg });
            finishError(
              new CliExecutionError(msg, {
                exitCode: code ?? -1,
                stderr: trimmedStderr,
                durationMs: Date.now() - startTime,
              }),
              false,
            );
          },
        };

        this.activeTurn = turnHandlers;

        try {
          child.stdin.write(formatAgyStreamInputMessage(prompt), "utf8", (err) => {
            if (err) {
              finishError(
                new CliExecutionError(
                  err.message || "Failed to write prompt to agy worker.",
                  {
                    exitCode: -1,
                    stderr: turnStderr,
                    durationMs: Date.now() - startTime,
                  },
                ),
                true,
              );
            }
          });
        } catch (err) {
          finishError(
            new CliExecutionError(
              err instanceof Error ? err.message : "Failed to write prompt to agy worker.",
              {
                exitCode: -1,
                stderr: turnStderr,
                durationMs: Date.now() - startTime,
              },
            ),
            true,
          );
        }
      });
    };

    const runPromise = this.turnChain.then(execute, execute);
    this.turnChain = runPromise.then(
      () => undefined,
      () => undefined,
    );
    return runPromise;
  }

  private awaitWithSignalAndTimeout(
    promise: Promise<void>,
    signal: AbortSignal | undefined,
    timeoutMs: number | undefined,
    startTime: number,
    onEvent?: (ev: CliStreamEvent) => void,
  ): Promise<void> {
    if (!signal && (!timeoutMs || timeoutMs <= 0)) {
      return promise;
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = (): void => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
      };

      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        this.terminateWorker("Antigravity CLI request was cancelled.");
        reject(
          new CliExecutionError("Antigravity CLI request was cancelled.", {
            exitCode: -1,
            stderr: "",
            durationMs: Date.now() - startTime,
            aborted: true,
          }),
        );
      };

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          this.terminateWorker("Antigravity CLI startup timed out.");
          const seconds = Math.round(timeoutMs / 1000);
          const msg = `Antigravity CLI timed out after ${seconds}s.`;
          onEvent?.({ type: "error", text: msg });
          reject(
            new CliExecutionError(msg, {
              exitCode: -1,
              stderr: this.stderrBuffer,
              durationMs: Date.now() - startTime,
              timedOut: true,
            }),
          );
        }, timeoutMs);
        if (typeof timer.unref === "function") {
          timer.unref();
        }
      }

      promise.then(
        () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
      );
    });
  }

  private terminateWorker(reason?: string): void {
    this.generation += 1;
    const child = this.child;
    const turn = this.activeTurn;
    const rejectReady = this.rejectReady;

    this.child = null;
    this.activeTurn = null;
    this.ready = false;
    this.readyPromise = null;
    this.configKey = "";
    this.turnCount = 0;
    this.rejectReady = null;
    this.resolveReady = null;

    if (rejectReady) {
      rejectReady(new Error(reason ?? "Antigravity CLI worker was disposed."));
    }

    if (turn) {
      turn.onExit(-1, reason);
    }

    if (!child) {
      return;
    }

    try {
      child.stdin.end();
    } catch {
      // Ignore
    }

    if (child.exitCode === null && child.signalCode === null && !child.killed) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore
      }
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore
          }
        }
      }, 1500);
      if (typeof killTimer.unref === "function") {
        killTimer.unref();
      }
      child.once("exit", () => {
        clearTimeout(killTimer);
      });
    }
  }

  dispose(): void {
    this.disposed = true;
    this.pendingPrewarmConfig = null;
    this.terminateWorker("Antigravity CLI worker was disposed.");
  }
}
