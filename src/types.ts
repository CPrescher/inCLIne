export type ProviderId = "agy" | "claude" | "codex";

export type ExecutionMode = "inline" | "chat" | "plan" | "agent";

export type AgyEffort = "" | "low" | "medium" | "high" | "xhigh";

export type CommandScope = "selection" | "cursor" | "note" | "vault-plan";

export interface ModelOption {
  id: string;
  label: string;
}

export interface ProviderConfig {
  binaryPath: string;
  model: string;
  inlineModel?: string;
  cachedModels?: ModelOption[];
  extraArgs: string;
  effort?: AgyEffort;
  autoApproveAgent?: boolean;
}

export interface CustomCommand {
  id: string;
  name: string;
  description: string;
  promptTemplate: string;
  scope: CommandScope;
  providerOverride?: ProviderId | "";
  builtIn?: boolean;
}

export interface LocalCliSettings {
  defaultProvider: ProviderId;
  providers: Record<ProviderId, ProviderConfig>;
  showTrackChanges: boolean;
  trackAgentChanges: boolean;
  keepAgyWarm: boolean;
  includeVaultInstructions: boolean;
  maxContextChars: number;
  timeoutSeconds: number;
  customCommands: CustomCommand[];
}

export interface CliDetectionResult {
  providerId: ProviderId;
  displayName: string;
  found: boolean;
  binaryPath?: string;
  version?: string;
  error?: string;
}

export interface CliRunRequest {
  prompt: string;
  mode: ExecutionMode;
  cwd: string;
  sessionId?: string;
  jsonSchema?: Record<string, unknown>;
  systemPrompt?: string;
  timeoutMs?: number;
}

export interface CliStreamEvent {
  type: "init" | "delta" | "step" | "tool_use" | "result" | "error";
  text?: string;
  sessionId?: string;
  stepName?: string;
  toolName?: string;
  raw?: unknown;
}

export interface CliRunResult {
  text: string;
  sessionId?: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
}

export type HunkMode = "preview" | "applied";

export interface DiffHunk {
  id: string;
  filePath: string;
  mode: HunkMode;
  from: number;
  to: number;
  originalText: string;
  newText: string;
  label?: string;
  createdAt: number;
}

export interface WordDiffSpan {
  type: "equal" | "add" | "del";
  value: string;
}

export interface FileChangeSummary {
  filePath: string;
  kind: "modified" | "created" | "deleted" | "moved";
  oldPath?: string;
  beforeContent?: string;
  afterContent?: string;
  hunks: DiffHunk[];
  timestamp: number;
}

export interface MoveNoteOp {
  type: "move_note";
  fromPath: string;
  toPath: string;
  reason: string;
}

export interface CreateNoteOp {
  type: "create_note";
  path: string;
  content: string;
  reason: string;
}

export interface ExtractSectionOp {
  type: "extract_section";
  sourcePath: string;
  sectionExcerpt: string;
  targetPath: string;
  targetHeading?: string;
  replaceWithLink: boolean;
  newTargetContent: string;
  reason: string;
}

export interface AppendToNoteOp {
  type: "append_to_note";
  targetPath: string;
  heading?: string;
  content: string;
  reason: string;
}

export interface UpdateFrontmatterOp {
  type: "update_frontmatter";
  path: string;
  set?: Record<string, unknown>;
  remove?: string[];
  reason: string;
}

export interface EditNoteOp {
  type: "edit_note";
  path: string;
  updatedContent: string;
  reason: string;
}

export type VaultOperation =
  | MoveNoteOp
  | CreateNoteOp
  | ExtractSectionOp
  | AppendToNoteOp
  | UpdateFrontmatterOp
  | EditNoteOp;

export interface VaultActionPlan {
  summary: string;
  operations: VaultOperation[];
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  provider?: ProviderId;
  mode?: ExecutionMode;
  attachments?: string[];
  steps?: string[];
  plan?: VaultActionPlan;
  timestamp: number;
  isStreaming?: boolean;
  error?: string;
}

export interface NoteContextSnapshot {
  filePath: string;
  title: string;
  content: string;
  selection: string;
  selectionFrom: number;
  selectionTo: number;
  cursorOffset: number;
  beforeCursor: string;
  afterCursor: string;
  currentHeading?: string;
  headings: string[];
  frontmatter?: Record<string, unknown>;
}
