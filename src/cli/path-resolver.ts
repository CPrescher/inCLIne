import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFile } from "node:child_process";

const shellLookupCache = new Map<string, string>();

function expandHome(inputPath: string): string {
  if (inputPath === "~") {
    return os.homedir();
  }
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

function parseSemverParts(dirName: string): [number, number, number] {
  const cleaned = dirName.replace(/^v/i, "");
  const parts = cleaned.split(".").map((part) => {
    const parsed = Number.parseInt(part, 10);
    return Number.isNaN(parsed) ? 0 : parsed;
  });
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

function resolveNvmDefaultAlias(homeDir: string): string | null {
  let current = "default";
  for (let depth = 0; depth < 4; depth++) {
    const aliasPath = path.join(homeDir, ".nvm", "alias", current);
    try {
      const value = fs.readFileSync(aliasPath, "utf8").trim();
      if (!value) {
        return null;
      }
      if (/^v?\d+(\.\d+){0,2}$/.test(value) || value === "node") {
        return value;
      }
      current = value;
    } catch {
      return null;
    }
  }
  return null;
}

function findNvmNodeBins(homeDir: string): string[] {
  const bins: string[] = [];
  const seenBins = new Set<string>();
  const addBin = (dirPath: string): void => {
    if (seenBins.has(dirPath)) {
      return;
    }
    try {
      if (fs.statSync(dirPath).isDirectory()) {
        seenBins.add(dirPath);
        bins.push(dirPath);
      }
    } catch {
      // Ignore missing bin subdir
    }
  };

  const nvmBinEnv = process.env.NVM_BIN;
  if (nvmBinEnv && nvmBinEnv.trim()) {
    const trimmed = nvmBinEnv.trim();
    seenBins.add(trimmed);
    bins.push(trimmed);
  }

  const versionsDir = path.join(homeDir, ".nvm", "versions", "node");
  try {
    const entries = fs.readdirSync(versionsDir, { withFileTypes: true });
    const versionDirs = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => {
        const [aMaj, aMin, aPat] = parseSemverParts(a);
        const [bMaj, bMin, bPat] = parseSemverParts(b);
        if (bMaj !== aMaj) return bMaj - aMaj;
        if (bMin !== aMin) return bMin - aMin;
        return bPat - aPat;
      });

    const defaultAlias = resolveNvmDefaultAlias(homeDir);
    if (defaultAlias && defaultAlias !== "node") {
      const normalizedAlias = defaultAlias.replace(/^v/i, "");
      const matchedDefault = versionDirs.find((version) => {
        const clean = version.replace(/^v/i, "");
        return clean === normalizedAlias || clean.startsWith(`${normalizedAlias}.`);
      });
      if (matchedDefault) {
        addBin(path.join(versionsDir, matchedDefault, "bin"));
      }
    }

    for (const version of versionDirs) {
      addBin(path.join(versionsDir, version, "bin"));
    }
  } catch {
    // ~/.nvm/versions/node does not exist
  }

  return bins;
}

/**
 * Builds an enriched PATH string including common macOS, Linux, and Windows
 * user/homebrew/nvm/bun/cargo/local binary directories so desktop GUI apps
 * (such as Electron/Obsidian) can locate locally installed CLIs and runtimes.
 */
export function buildEnrichedPath(baseEnvPath?: string): string {
  const isWindows = process.platform === "win32";
  const delimiter = path.delimiter;
  const homeDir = os.homedir();
  const basePath = baseEnvPath ?? process.env.PATH ?? process.env.Path ?? "";

  const baseSegments = basePath
    .split(delimiter)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);

  const extraSegments: string[] = [];

  if (isWindows) {
    const appData = process.env.APPDATA;
    const localAppData = process.env.LOCALAPPDATA;
    const nvmSymlink = process.env.NVM_SYMLINK;

    if (appData) {
      extraSegments.push(path.join(appData, "npm"));
    }
    if (localAppData) {
      extraSegments.push(path.join(localAppData, "Programs"));
      extraSegments.push(path.join(localAppData, "Microsoft", "WindowsApps"));
    }
    if (nvmSymlink) {
      extraSegments.push(nvmSymlink);
    }

    extraSegments.push(
      path.join(homeDir, ".local", "bin"),
      path.join(homeDir, ".bun", "bin"),
      path.join(homeDir, ".npm-global", "bin"),
      path.join(homeDir, ".cargo", "bin"),
      path.join(homeDir, ".volta", "bin"),
    );
  } else {
    extraSegments.push(
      path.join(homeDir, ".local", "bin"),
      "/opt/homebrew/bin",
      "/opt/homebrew/sbin",
      "/usr/local/bin",
      "/usr/local/sbin",
      path.join(homeDir, ".bun", "bin"),
      path.join(homeDir, ".npm-global", "bin"),
      path.join(homeDir, ".cargo", "bin"),
      path.join(homeDir, ".volta", "bin"),
      path.join(homeDir, ".asdf", "shims"),
      path.join(homeDir, ".fnm", "current", "bin"),
      path.join(homeDir, "Library", "Application Support", "fnm", "aliases", "default", "bin"),
      ...findNvmNodeBins(homeDir),
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    );
  }

  const seen = new Set<string>();
  const combined: string[] = [];

  for (const segment of [...baseSegments, ...extraSegments]) {
    const key = isWindows ? segment.toLowerCase() : segment;
    if (!seen.has(key)) {
      seen.add(key);
      combined.push(segment);
    }
  }

  return combined.join(delimiter);
}

async function isExecutableFile(candidatePath: string): Promise<boolean> {
  try {
    const stats = await fs.promises.stat(candidatePath);
    if (!stats.isFile()) {
      return false;
    }
    if (process.platform === "win32") {
      await fs.promises.access(candidatePath, fs.constants.F_OK);
    } else {
      await fs.promises.access(candidatePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function getWindowsExtensions(): string[] {
  const raw = process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD;.PS1";
  return raw
    .split(";")
    .map((ext) => ext.trim())
    .filter((ext) => ext.length > 0);
}

async function findInDirectory(dir: string, commandName: string): Promise<string | null> {
  const directCandidate = path.join(dir, commandName);
  if (await isExecutableFile(directCandidate)) {
    return directCandidate;
  }

  if (process.platform === "win32" && !path.extname(commandName)) {
    for (const ext of getWindowsExtensions()) {
      const withExt = `${directCandidate}${ext.toLowerCase()}`;
      if (await isExecutableFile(withExt)) {
        return withExt;
      }
      const withUpperExt = `${directCandidate}${ext.toUpperCase()}`;
      if (withUpperExt !== withExt && (await isExecutableFile(withUpperExt))) {
        return withUpperExt;
      }
    }
  }

  return null;
}

function execFileText(
  file: string,
  args: string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        timeout: timeoutMs,
        env,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(err);
          return;
        }
        resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });
}

async function lookupViaShellCommand(
  shell: string,
  shellArgs: string[],
  enrichedEnv: NodeJS.ProcessEnv,
): Promise<string | null> {
  const { stdout } = await execFileText(shell, shellArgs, 4000, enrichedEnv);
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  for (let i = lines.length - 1; i >= 0; i--) {
    const candidate = lines[i];
    if (candidate && path.isAbsolute(candidate) && (await isExecutableFile(candidate))) {
      return candidate;
    }
  }
  return null;
}

async function lookupViaLoginShell(commandName: string): Promise<string | null> {
  const cacheKey = `${process.platform}:${commandName}`;
  const cached = shellLookupCache.get(cacheKey);
  if (cached) {
    if (await isExecutableFile(cached)) {
      return cached;
    }
    shellLookupCache.delete(cacheKey);
  }

  const enrichedEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: buildEnrichedPath(),
  };

  let resolved: string | null = null;

  try {
    if (process.platform === "win32") {
      const { stdout } = await execFileText("where", [commandName], 4000, enrichedEnv);
      const firstLine = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      if (firstLine && (await isExecutableFile(firstLine))) {
        resolved = firstLine;
      }
    } else {
      const shell = process.env.SHELL || "/bin/sh";
      const shellBase = path.basename(shell).toLowerCase();
      if (shellBase === "fish") {
        try {
          resolved = await lookupViaShellCommand(
            shell,
            ["-l", "-c", "command -v -- $argv[1]", commandName],
            enrichedEnv,
          );
        } catch {
          resolved = null;
        }
        if (!resolved) {
          const fallbackShell = process.platform === "darwin" ? "/bin/zsh" : "/bin/sh";
          resolved = await lookupViaShellCommand(
            fallbackShell,
            ["-lc", 'command -v -- "$1"', "_", commandName],
            enrichedEnv,
          );
        }
      } else {
        resolved = await lookupViaShellCommand(
          shell,
          ["-lc", 'command -v -- "$1"', "_", commandName],
          enrichedEnv,
        );
      }
    }
  } catch {
    resolved = null;
  }

  if (resolved) {
    shellLookupCache.set(cacheKey, resolved);
  }
  return resolved;
}

/**
 * Clears the cached login-shell lookup table (useful for re-detection or tests).
 */
export function clearBinaryLookupCache(): void {
  shellLookupCache.clear();
}

/**
 * Resolves a CLI binary path by checking an optional override path (with ~ expansion),
 * searching the enriched PATH, and finally falling back to a cached login-shell lookup.
 */
export async function resolveBinaryPath(
  commandName: string,
  overridePath?: string,
): Promise<string | null> {
  const trimmedOverride = overridePath?.trim() ?? "";

  if (trimmedOverride.length > 0) {
    const expanded = expandHome(trimmedOverride);
    const hasPathSeparator =
      expanded.includes("/") || expanded.includes("\\") || expanded.startsWith(".");

    if (hasPathSeparator) {
      const resolvedOverride = path.resolve(expanded);
      if (await isExecutableFile(resolvedOverride)) {
        return resolvedOverride;
      }
      return null;
    }

    // Bare command name provided as override: search it in PATH / shell instead of default name
    return resolveBinaryPath(expanded);
  }

  const trimmedCommand = commandName.trim();
  if (!trimmedCommand) {
    return null;
  }

  const enrichedPath = buildEnrichedPath();
  const dirs = enrichedPath
    .split(path.delimiter)
    .map((dir) => dir.trim())
    .filter((dir) => dir.length > 0);

  for (const dir of dirs) {
    const found = await findInDirectory(dir, trimmedCommand);
    if (found) {
      return found;
    }
  }

  return lookupViaLoginShell(trimmedCommand);
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

/**
 * Probes a CLI binary's version by executing `<binaryPath> --version` with a 4s timeout.
 */
export async function probeBinaryVersion(binaryPath: string): Promise<string | undefined> {
  const enrichedEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: buildEnrichedPath(),
  };

  try {
    const { stdout, stderr } = await execFileText(binaryPath, ["--version"], 4000, enrichedEnv);
    const raw = stdout.trim() || stderr.trim();
    if (!raw) {
      return undefined;
    }
    const firstLine = stripAnsi(raw)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    return firstLine || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Splits a shell-like extra arguments string safely, respecting single quotes,
 * double quotes, and backslash escapes.
 */
export function parseExtraArgs(raw: string): string[] {
  const input = raw.trim();
  if (!input) {
    return [];
  }

  const args: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];

    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      continue;
    }

    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      } else if (ch === "\\" && i + 1 < input.length) {
        const next = input[i + 1];
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          i++;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      hasToken = true;
    } else if (ch === '"') {
      inDouble = true;
      hasToken = true;
    } else if (ch === "\\" && i + 1 < input.length) {
      current += input[i + 1];
      hasToken = true;
      i++;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = "";
        hasToken = false;
      }
    } else {
      current += ch;
      hasToken = true;
    }
  }

  if (hasToken) {
    args.push(current);
  }

  return args;
}
