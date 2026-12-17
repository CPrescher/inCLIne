import { spawn } from "node:child_process";
import type {
  CliDetectionResult,
  CliRunRequest,
  CliRunResult,
  CliStreamEvent,
  LocalCliSettings,
  ProviderConfig,
  ProviderId,
} from "../types";
import { buildEnrichedPath } from "./path-resolver";
import { AgyProvider } from "./agy-provider";
import { ClaudeProvider } from "./claude-provider";
import { CodexProvider } from "./codex-provider";

export interface CliProvider {
  readonly id: ProviderId;
  readonly displayName: string;
  detect(config: ProviderConfig): Promise<CliDetectionResult>;
  buildArgs(req: CliRunRequest, config: ProviderConfig, schemaFilePath?: string): string[];
  run(
    req: CliRunRequest,
    config: ProviderConfig,
    onEvent: (ev: CliStreamEvent) => void,
    signal?: AbortSignal,
  ): Promise<CliRunResult>;
  dispose?: () => void;
}

export interface SpawnCliOptions {
  binaryPath: string;
  args: string[];
  cwd: string;
  stdinText?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  onStdoutChunk?: (chunk: string) => void;
  onStderrChunk?: (chunk: string) => void;
}

export interface SpawnCliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  aborted: boolean;
  timedOut: boolean;
}

export class CliExecutionError extends Error {
  readonly exitCode: number;
  readonly stderr: string;
  readonly durationMs: number;
  readonly aborted: boolean;
  readonly timedOut: boolean;

  constructor(
    message: string,
    details: {
      exitCode: number;
      stderr: string;
      durationMs: number;
      aborted?: boolean;
      timedOut?: boolean;
    },
  ) {
    super(message);
    this.name = details.aborted ? "AbortError" : "CliExecutionError";
    this.exitCode = details.exitCode;
    this.stderr = details.stderr;
    this.durationMs = details.durationMs;
    this.aborted = Boolean(details.aborted);
    this.timedOut = Boolean(details.timedOut);
  }
}

export function combineSystemAndPrompt(prompt: string, systemPrompt?: string): string {
  const sys = systemPrompt?.trim();
  if (!sys) {
    return prompt;
  }
  return `${sys}\n\n${prompt}`;
}

export function buildSpawnEnv(customEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = {
    ...process.env,
    ...customEnv,
  };
  const enrichedPath = buildEnrichedPath(merged.PATH ?? merged.Path);
  merged.PATH = enrichedPath;
  if (process.platform === "win32" && "Path" in merged) {
    merged.Path = enrichedPath;
  }
  return merged;
}

/**
 * Spawns a local CLI process with an enriched PATH, piped stdio, optional stdin payload,
 * AbortSignal cancellation (SIGTERM -> SIGKILL after 2s), and timeout handling.
 */
export function spawnCliProcess(options: SpawnCliOptions): Promise<SpawnCliResult> {
  const {
    binaryPath,
    args,
    cwd,
    stdinText,
    env,
    signal,
    timeoutMs,
    onStdoutChunk,
    onStderrChunk,
  } = options;

  if (signal?.aborted) {
    return Promise.resolve({
      stdout: "",
      stderr: "Aborted before process start",
      exitCode: -1,
      durationMs: 0,
      aborted: true,
      timedOut: false,
    });
  }

  return new Promise<SpawnCliResult>((resolve, reject) => {
    const startTime = Date.now();
    const spawnEnv = buildSpawnEnv(env);

    const child = spawn(binaryPath, args, {
      cwd,
      env: spawnEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let aborted = false;
    let timedOut = false;
    let settled = false;
    let killEscalationTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    const terminateChild = (): void => {
      if (child.killed || child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // Process may already have exited
      }

      if (!killEscalationTimer) {
        killEscalationTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {
              // Ignore if already exited
            }
          }
        }, 2000);
        if (typeof killEscalationTimer.unref === "function") {
          killEscalationTimer.unref();
        }
        child.once("exit", () => {
          if (killEscalationTimer) {
            clearTimeout(killEscalationTimer);
            killEscalationTimer = undefined;
          }
        });
      }
    };

    const onAbort = (): void => {
      aborted = true;
      terminateChild();
    };

    const cleanup = (): void => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (killEscalationTimer) {
        clearTimeout(killEscalationTimer);
        killEscalationTimer = undefined;
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (typeof timeoutMs === "number" && timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminateChild();
      }, timeoutMs);
      if (typeof timeoutTimer.unref === "function") {
        timeoutTimer.unref();
      }
    }

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      onStdoutChunk?.(chunk);
    });

    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      onStderrChunk?.(chunk);
    });

    child.stdin.on("error", () => {
      // Ignore EPIPE when the child exits before reading all of stdin
    });

    if (stdinText !== undefined) {
      child.stdin.write(stdinText, "utf8");
    }
    child.stdin.end();

    child.on("error", (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on("close", (code: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        stdout,
        stderr,
        exitCode: code ?? (aborted || timedOut ? -1 : 1),
        durationMs: Date.now() - startTime,
        aborted,
        timedOut,
      });
    });
  });
}

export class ProviderRegistry {
  private readonly providers: Map<ProviderId, CliProvider>;

  constructor() {
    const list: CliProvider[] = [
      new AgyProvider(),
      new ClaudeProvider(),
      new CodexProvider(),
    ];
    this.providers = new Map(list.map((provider) => [provider.id, provider]));
  }

  get(id: ProviderId): CliProvider {
    const provider = this.providers.get(id);
    if (!provider) {
      throw new Error(`Unknown CLI provider: ${String(id)}`);
    }
    return provider;
  }

  list(): CliProvider[] {
    return Array.from(this.providers.values());
  }

  async detectAll(settings: LocalCliSettings): Promise<CliDetectionResult[]> {
    const providers = this.list();
    return Promise.all(
      providers.map((provider) => provider.detect(settings.providers[provider.id])),
    );
  }

  disposeAll(): void {
    for (const provider of this.providers.values()) {
      provider.dispose?.();
    }
  }
}
