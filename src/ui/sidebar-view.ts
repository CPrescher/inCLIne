import {
  App,
  Component,
  FuzzySuggestModal,
  ItemView,
  MarkdownRenderer,
  MarkdownView,
  Notice,
  TFile,
  WorkspaceLeaf,
  setIcon,
} from "obsidian";
import type {
  ChatMessage,
  CliStreamEvent,
  FileChangeSummary,
  LocalCliSettings,
  ProviderId,
  VaultActionPlan,
} from "../types";
import { CliExecutionError, ProviderRegistry } from "../cli/provider";
import { buildChatPrompt } from "../cli/prompt-builder";
import {
  buildVaultTreeSummary,
  collectActiveNoteContext,
  extractMentionedNotes,
  readVaultInstructions,
  resolveNoteAttachments,
} from "../vault/context-collector";
import { parseVaultActionPlan } from "../vault/action-plan-schema";
import { summarizeHunkStats } from "../editor/diff-engine";
import { ChangeTracker } from "../editor/change-tracker";
import { InlineActionRunner } from "../editor/inline-actions";

export const LOCAL_CLI_VIEW_TYPE = "incline-sidebar";

export type SidebarTab = "chat" | "changes";
type ChatMode = "chat" | "agent";

export interface SidebarHostPlugin {
  app: App;
  settings: LocalCliSettings;
  registry: ProviderRegistry;
  changeTracker: ChangeTracker;
  runner: InlineActionRunner;
  openPlanReview(plan: VaultActionPlan): void;
  acceptFileChanges(filePath: string): Promise<boolean>;
  revertFileChanges(filePath: string): Promise<boolean>;
  acceptAllChanges(): Promise<void>;
  revertAllChanges(): Promise<void>;
  openFileInLivePreview(filePath: string): Promise<void>;
}

class NoteAttachSuggestModal extends FuzzySuggestModal<TFile> {
  private readonly onSelect: (file: TFile) => void;

  constructor(app: App, onSelect: (file: TFile) => void) {
    super(app);
    this.onSelect = onSelect;
    this.setPlaceholder("Attach a Markdown note to chat context…");
  }

  getItems(): TFile[] {
    return this.app.vault.getMarkdownFiles();
  }

  getItemText(item: TFile): string {
    return item.path;
  }

  onChooseItem(item: TFile): void {
    this.onSelect(item);
  }
}

function isAbortError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof CliExecutionError && err.aborted) return true;
  if (err instanceof Error && err.name === "AbortError") return true;
  return false;
}

interface ExtendedChatMessage extends ChatMessage {
  changedFileCount?: number;
}

export class LocalCliSidebarView extends ItemView {
  private readonly plugin: SidebarHostPlugin;

  private activeTab: SidebarTab = "chat";
  private selectedProvider: ProviderId;
  private chatMode: ChatMode = "chat";

  private includeActiveNote = true;
  private includeSelection = true;
  private attachedPaths: string[] = [];

  private messages: ExtendedChatMessage[] = [];
  private readonly sessionIds = new Map<string, string>();
  private conversationGeneration = 0;
  private activeAbortController: AbortController | null = null;
  private isStreaming = false;
  private unsubscribeTracker: (() => void) | null = null;
  private messagesRenderComponent: Component | null = null;
  private activeStreamingBodyEl: HTMLElement | null = null;
  private activeStreamingStepsEl: HTMLElement | null = null;
  private activeStreamingComponent: Component | null = null;

  // DOM references
  private chatTabBtn!: HTMLButtonElement;
  private changesTabBtn!: HTMLButtonElement;
  private chatPaneEl!: HTMLElement;
  private changesPaneEl!: HTMLElement;
  private contextBarEl!: HTMLElement;
  private messagesEl!: HTMLElement;
  private composerInput!: HTMLTextAreaElement;
  private sendBtn!: HTMLButtonElement;
  private planBtn!: HTMLButtonElement;
  private modeHintEl!: HTMLElement;
  private lastMarkdownView: MarkdownView | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: SidebarHostPlugin) {
    super(leaf);
    this.plugin = plugin;
    this.selectedProvider = plugin.settings.defaultProvider;
  }

  getViewType(): string {
    return LOCAL_CLI_VIEW_TYPE;
  }

  getDisplayText(): string {
    return "inCLIne";
  }

  getIcon(): string {
    return "sparkles";
  }

  switchTab(tab: SidebarTab): void {
    this.activeTab = tab;
    this.updateTabVisibility();
    if (tab === "changes") {
      this.renderChangesTab();
    }
  }

  async onOpen(): Promise<void> {
    const container = this.containerEl.children[1] as HTMLElement | undefined;
    const root = container ?? this.containerEl;
    root.empty();
    root.addClass("cli-ai-sidebar");

    this.captureLastMarkdownView();
    this.buildLayout(root);

    if (this.unsubscribeTracker) {
      this.unsubscribeTracker();
      this.unsubscribeTracker = null;
    }
    this.unsubscribeTracker = this.plugin.changeTracker.subscribe(() => {
      this.updateChangesBadge();
      if (this.activeTab === "changes") {
        this.renderChangesTab();
      }
    });

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => {
        this.captureLastMarkdownView();
        this.renderContextPills();
      })
    );
    this.registerEvent(
      this.app.workspace.on("file-open", () => {
        this.captureLastMarkdownView();
        this.renderContextPills();
      })
    );
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (this.attachedPaths.includes(oldPath)) {
          this.attachedPaths = this.attachedPaths.map((p) =>
            p === oldPath ? file.path : p
          );
          this.renderContextPills();
        }
      })
    );
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (this.attachedPaths.includes(file.path)) {
          this.attachedPaths = this.attachedPaths.filter((p) => p !== file.path);
          this.renderContextPills();
        }
      })
    );

    this.updateChangesBadge();
    this.renderContextPills();
    this.renderMessages();
    this.renderChangesTab();
    this.updateTabVisibility();
  }

  async onClose(): Promise<void> {
    this.conversationGeneration += 1;
    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }
    if (this.unsubscribeTracker) {
      this.unsubscribeTracker();
      this.unsubscribeTracker = null;
    }
    if (this.messagesRenderComponent) {
      this.removeChild(this.messagesRenderComponent);
      this.messagesRenderComponent = null;
    }
    if (this.activeStreamingComponent) {
      this.removeChild(this.activeStreamingComponent);
      this.activeStreamingComponent = null;
    }
  }

  private captureLastMarkdownView(): void {
    const active = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (active) {
      this.lastMarkdownView = active;
      return;
    }
    // Keep lastMarkdownView if it is still open in workspace
    if (this.lastMarkdownView) {
      const stillOpen = this.app.workspace
        .getLeavesOfType("markdown")
        .some((leaf) => leaf.view === this.lastMarkdownView);
      if (!stillOpen) {
        this.lastMarkdownView = null;
      }
    }
    if (!this.lastMarkdownView) {
      const firstMd = this.app.workspace.getLeavesOfType("markdown")[0];
      if (firstMd?.view instanceof MarkdownView) {
        this.lastMarkdownView = firstMd.view;
      }
    }
  }

  private getTargetMarkdownView(): MarkdownView | null {
    this.captureLastMarkdownView();
    return this.lastMarkdownView;
  }

  private buildLayout(root: HTMLElement): void {
    // Top Tabs
    const tabBar = root.createDiv({ cls: "cli-ai-tabs" });

    this.chatTabBtn = tabBar.createEl("button", {
      cls: "cli-ai-tab-btn",
      text: "Chat",
      attr: { type: "button" },
    });
    this.chatTabBtn.addEventListener("click", () => this.switchTab("chat"));

    this.changesTabBtn = tabBar.createEl("button", {
      cls: "cli-ai-tab-btn",
      text: "Changes",
      attr: { type: "button" },
    });
    this.changesTabBtn.addEventListener("click", () => this.switchTab("changes"));

    // Chat Pane
    this.chatPaneEl = root.createDiv({ cls: "cli-ai-chat-pane" });
    this.buildChatPane(this.chatPaneEl);

    // Changes Pane
    this.changesPaneEl = root.createDiv({ cls: "cli-ai-changes-pane" });
  }

  private buildChatPane(pane: HTMLElement): void {
    // Header controls
    const header = pane.createDiv({ cls: "cli-ai-chat-header" });

    const providerSelect = header.createEl("select", {
      cls: "dropdown cli-ai-compact-select",
      attr: { "aria-label": "CLI Provider" },
    });
    const providers: Array<{ id: ProviderId; label: string }> = [
      { id: "agy", label: "agy" },
      { id: "claude", label: "claude" },
      { id: "codex", label: "codex" },
    ];
    for (const p of providers) {
      const opt = providerSelect.createEl("option", { value: p.id, text: p.label });
      if (p.id === this.selectedProvider) opt.selected = true;
    }
    providerSelect.addEventListener("change", () => {
      const next = providerSelect.value as ProviderId;
      if (next !== this.selectedProvider) {
        this.selectedProvider = next;
      }
    });

    const modeSelect = header.createEl("select", {
      cls: "dropdown cli-ai-compact-select",
      attr: { "aria-label": "Chat Mode" },
    });
    const chatOpt = modeSelect.createEl("option", {
      value: "chat",
      text: "Chat & Plan",
    });
    const agentOpt = modeSelect.createEl("option", {
      value: "agent",
      text: "Full Agent",
    });
    if (this.chatMode === "agent") {
      agentOpt.selected = true;
    } else {
      chatOpt.selected = true;
    }
    modeSelect.addEventListener("change", () => {
      this.chatMode = modeSelect.value as ChatMode;
      this.updateComposerHints();
    });

    const newChatBtn = header.createEl("button", {
      cls: "cli-ai-btn-subtle cli-ai-new-chat-btn",
      text: "New Chat",
      attr: { type: "button", title: "Start a fresh conversation" },
    });
    newChatBtn.addEventListener("click", () => {
      this.conversationGeneration += 1;
      if (this.activeAbortController) {
        this.activeAbortController.abort();
      }
      this.messages = [];
      this.sessionIds.delete(`${this.selectedProvider}:${this.chatMode}`);
      this.renderMessages();
    });

    // Context pills bar
    this.contextBarEl = pane.createDiv({ cls: "cli-ai-context-bar" });

    // Message feed
    this.messagesEl = pane.createDiv({ cls: "cli-ai-messages" });

    // Composer
    const composer = pane.createDiv({ cls: "cli-ai-composer" });

    this.composerInput = composer.createEl("textarea", {
      cls: "cli-ai-composer-input",
      attr: {
        rows: "3",
        placeholder:
          "Ask about your vault, reference @[[Note]], or describe changes…",
      },
    });
    this.composerInput.addEventListener("focus", () => {
      this.renderContextPills();
    });
    this.composerInput.addEventListener("keydown", (evt) => {
      if (evt.isComposing) {
        return;
      }
      if (evt.key === "Enter" && (!evt.shiftKey || evt.metaKey || evt.ctrlKey)) {
        evt.preventDefault();
        if (!this.isStreaming) {
          void this.handleSend(false);
        }
      }
    });

    const composerFooter = composer.createDiv({ cls: "cli-ai-composer-footer" });
    this.modeHintEl = composerFooter.createSpan({ cls: "cli-ai-muted cli-ai-mode-hint" });

    const actions = composerFooter.createDiv({ cls: "cli-ai-composer-actions" });

    this.planBtn = actions.createEl("button", {
      cls: "cli-ai-btn-subtle",
      text: "Plan",
      attr: {
        type: "button",
        title: "Generate a reviewable Vault Action Plan (move, split, frontmatter, edits)",
      },
    });
    this.planBtn.addEventListener("click", () => {
      if (!this.isStreaming) {
        void this.handleSend(true);
      }
    });

    this.sendBtn = actions.createEl("button", {
      cls: "mod-cta cli-ai-send-btn",
      text: "Send",
      attr: { type: "button" },
    });
    this.sendBtn.addEventListener("click", () => {
      if (this.isStreaming) {
        this.activeAbortController?.abort();
      } else {
        void this.handleSend(false);
      }
    });

    this.updateComposerHints();
  }

  private updateComposerHints(): void {
    if (this.chatMode === "agent") {
      this.modeHintEl.setText(
        this.plugin.settings.trackAgentChanges
          ? "Full Agent · edits tracked"
          : "Full Agent · direct edits"
      );
      this.planBtn.style.display = "none";
    } else {
      this.modeHintEl.setText("Read-only chat · Enter to send");
      this.planBtn.style.display = "";
    }
  }

  private updateTabVisibility(): void {
    if (this.activeTab === "chat") {
      this.chatTabBtn.addClass("is-active");
      this.changesTabBtn.removeClass("is-active");
      this.chatPaneEl.style.display = "";
      this.changesPaneEl.style.display = "none";
    } else {
      this.chatTabBtn.removeClass("is-active");
      this.changesTabBtn.addClass("is-active");
      this.chatPaneEl.style.display = "none";
      this.changesPaneEl.style.display = "";
    }
  }

  private getTotalPendingCount(): number {
    const summaries = this.plugin.changeTracker.getAllFileSummaries();
    let total = 0;
    for (const s of summaries) {
      total += Math.max(1, s.hunks.length);
    }
    return total;
  }

  private updateChangesBadge(): void {
    const count = this.getTotalPendingCount();
    this.changesTabBtn.setText(count > 0 ? `Changes (${count})` : "Changes");
  }

  private renderContextPills(): void {
    this.contextBarEl.empty();

    const mdView = this.getTargetMarkdownView();
    const noteCtx = mdView ? collectActiveNoteContext(this.app, mdView) : null;

    // Active note toggle pill
    const activePill = this.contextBarEl.createEl("button", {
      cls: `cli-ai-pill ${this.includeActiveNote && noteCtx ? "is-active" : ""}`,
      text: noteCtx ? `Active: ${noteCtx.title}` : "No active note",
      attr: {
        type: "button",
        title: noteCtx
          ? `Toggle including ${noteCtx.filePath} in chat context`
          : "Open a Markdown note to attach it automatically",
      },
    });
    if (!noteCtx) {
      activePill.disabled = true;
    }
    activePill.addEventListener("click", () => {
      this.includeActiveNote = !this.includeActiveNote;
      this.renderContextPills();
    });

    // Selection toggle pill (when selection exists)
    if (noteCtx && noteCtx.selection.length > 0) {
      const selPill = this.contextBarEl.createEl("button", {
        cls: `cli-ai-pill ${this.includeSelection ? "is-active" : ""}`,
        text: `Selection (${noteCtx.selection.length}c)`,
        attr: { type: "button", title: "Toggle including selected text" },
      });
      selPill.addEventListener("click", () => {
        this.includeSelection = !this.includeSelection;
        this.renderContextPills();
      });
    }

    // Manually attached notes
    for (const filePath of this.attachedPaths) {
      const name = filePath.split("/").pop()?.replace(/\.md$/i, "") ?? filePath;
      const chip = this.contextBarEl.createSpan({
        cls: "cli-ai-pill is-active cli-ai-pill-attachment",
        attr: { title: filePath },
      });
      chip.createSpan({ text: name });
      const removeBtn = chip.createEl("button", {
        cls: "cli-ai-pill-remove",
        text: "×",
        attr: { type: "button", "aria-label": `Remove ${filePath}` },
      });
      removeBtn.addEventListener("click", () => {
        this.attachedPaths = this.attachedPaths.filter((p) => p !== filePath);
        this.renderContextPills();
      });
    }

    // + Attach note button
    const attachBtn = this.contextBarEl.createEl("button", {
      cls: "cli-ai-pill cli-ai-pill-add",
      text: "+ Attach note",
      attr: { type: "button" },
    });
    attachBtn.addEventListener("click", () => {
      new NoteAttachSuggestModal(this.app, (file) => {
        if (!this.attachedPaths.includes(file.path)) {
          this.attachedPaths.push(file.path);
          this.renderContextPills();
        }
      }).open();
    });
  }

  private renderMessages(): void {
    if (this.messagesRenderComponent) {
      this.removeChild(this.messagesRenderComponent);
      this.messagesRenderComponent = null;
    }
    if (this.activeStreamingComponent) {
      this.removeChild(this.activeStreamingComponent);
      this.activeStreamingComponent = null;
    }
    this.activeStreamingBodyEl = null;
    this.activeStreamingStepsEl = null;

    this.messagesEl.empty();

    if (this.messages.length === 0) {
      const empty = this.messagesEl.createDiv({ cls: "cli-ai-chat-empty" });
      empty.createEl("h4", { text: "inCLIne" });
      empty.createEl("p", {
        cls: "cli-ai-muted",
        text: "Chat with your local agy, claude, or codex CLI using your active note, @[[Note]] mentions, or Full Agent Mode with Track Changes.",
      });

      const starters = [
        { label: "Summarize active note", prompt: "Summarize the key points and open questions in this note." },
        { label: "Suggest improvements", prompt: "Review this note and suggest concrete structural and writing improvements." },
        { label: "Organize into vault plan", prompt: "Analyze this note against my vault and propose a plan to organize, tag, or split out distinct topics.", asPlan: true },
      ];
      const starterList = empty.createDiv({ cls: "cli-ai-starter-list" });
      for (const s of starters) {
        const btn = starterList.createEl("button", {
          cls: "cli-ai-starter-btn",
          text: s.label,
          attr: { type: "button" },
        });
        btn.addEventListener("click", () => {
          if (this.isStreaming) {
            return;
          }
          this.composerInput.value = s.prompt;
          void this.handleSend(Boolean(s.asPlan));
        });
      }
      return;
    }

    const renderComp = new Component();
    this.addChild(renderComp);
    this.messagesRenderComponent = renderComp;

    const activePath = this.getTargetMarkdownView()?.file?.path ?? "";

    for (const msg of this.messages) {
      const bubble = this.messagesEl.createDiv({
        cls: `cli-ai-msg cli-ai-msg-${msg.role}`,
      });

      const meta = bubble.createDiv({ cls: "cli-ai-msg-meta" });
      meta.createSpan({
        cls: "cli-ai-msg-role",
        text:
          msg.role === "user"
            ? "You"
            : `${msg.provider ?? this.selectedProvider}${msg.mode === "agent" ? " · Agent" : msg.mode === "plan" ? " · Plan" : ""}`,
      });

      if (msg.attachments && msg.attachments.length > 0) {
        meta.createSpan({
          cls: "cli-ai-msg-attachments",
          text: ` · ${msg.attachments.length} attached`,
        });
      }

      const stepsWrap = bubble.createDiv({ cls: "cli-ai-msg-steps-wrap" });
      if (msg.isStreaming) {
        this.activeStreamingStepsEl = stepsWrap;
      }
      this.renderStepsInto(stepsWrap, msg);

      const bodyEl = bubble.createDiv({ cls: "cli-ai-msg-body" });
      if (msg.isStreaming) {
        this.activeStreamingBodyEl = bodyEl;
      }

      if (msg.role === "assistant") {
        if (msg.isStreaming) {
          this.renderStreamingBody(msg);
        } else if (msg.content.trim().length > 0) {
          void MarkdownRenderer.render(
            this.app,
            msg.content,
            bodyEl,
            activePath,
            renderComp
          );
        }
      } else {
        bodyEl.setText(msg.content);
      }

      if (msg.error) {
        bubble.createDiv({
          cls: "cli-ai-msg-error",
          text: msg.error,
        });
      }

      if (msg.role === "assistant" && !msg.isStreaming && (msg.content || msg.plan)) {
        const actions = bubble.createDiv({ cls: "cli-ai-msg-actions" });

        if (msg.plan) {
          const reviewBtn = actions.createEl("button", {
            cls: "mod-cta cli-ai-msg-action-btn",
            text: `Review & Apply Plan (${msg.plan.operations.length})`,
            attr: { type: "button" },
          });
          reviewBtn.addEventListener("click", () => {
            if (msg.plan) {
              this.plugin.openPlanReview(msg.plan);
            }
          });
        }

        if (msg.changedFileCount && msg.changedFileCount > 0) {
          const viewChangesBtn = actions.createEl("button", {
            cls: "mod-cta cli-ai-msg-action-btn",
            text: `Review ${msg.changedFileCount} Changed ${msg.changedFileCount === 1 ? "File" : "Files"} →`,
            attr: { type: "button" },
          });
          viewChangesBtn.addEventListener("click", () => {
            this.switchTab("changes");
          });
        }

        if (msg.content.trim().length > 0) {
          const insertBtn = actions.createEl("button", {
            cls: "cli-ai-msg-action-btn",
            text: "Insert at Cursor",
            attr: { type: "button" },
          });
          insertBtn.addEventListener("click", () => {
            const view = this.getTargetMarkdownView();
            if (!view) {
              new Notice("No active Markdown note to insert into.");
              return;
            }
            view.editor.replaceRange(msg.content, view.editor.getCursor("to"));
            new Notice("Inserted response at cursor.");
          });

          const copyBtn = actions.createEl("button", {
            cls: "cli-ai-msg-action-btn",
            text: "Copy",
            attr: { type: "button" },
          });
          copyBtn.addEventListener("click", async () => {
            try {
              await navigator.clipboard.writeText(msg.content);
              new Notice("Copied to clipboard.");
            } catch {
              new Notice("Could not copy to clipboard.");
            }
          });

          const createNoteBtn = actions.createEl("button", {
            cls: "cli-ai-msg-action-btn",
            text: "Create Note",
            attr: { type: "button" },
          });
          createNoteBtn.addEventListener("click", async () => {
            await this.createNoteFromMessage(msg.content);
          });
        }
      }
    }

    this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
  }

  private renderStepsInto(container: HTMLElement, msg: ExtendedChatMessage): void {
    container.empty();
    if (!msg.steps || msg.steps.length === 0) {
      return;
    }
    const stepsDetails = container.createEl("details", {
      cls: "cli-ai-msg-steps",
    });
    if (msg.isStreaming) {
      stepsDetails.open = true;
    }
    stepsDetails.createEl("summary", {
      text: msg.isStreaming
        ? `Working… (${msg.steps.length} steps)`
        : `Activity (${msg.steps.length} steps)`,
    });
    const list = stepsDetails.createEl("ul", { cls: "cli-ai-steps-list" });
    for (const step of msg.steps) {
      list.createEl("li", { text: step });
    }
  }

  private renderStreamingBody(msg: ExtendedChatMessage): void {
    if (this.activeStreamingStepsEl) {
      this.renderStepsInto(this.activeStreamingStepsEl, msg);
    }
    const bodyEl = this.activeStreamingBodyEl;
    if (!bodyEl) {
      return;
    }
    if (this.activeStreamingComponent) {
      this.removeChild(this.activeStreamingComponent);
      this.activeStreamingComponent = null;
    }
    bodyEl.empty();
    if (msg.content.trim().length > 0) {
      const comp = new Component();
      this.addChild(comp);
      this.activeStreamingComponent = comp;
      const activePath = this.getTargetMarkdownView()?.file?.path ?? "";
      void MarkdownRenderer.render(this.app, msg.content, bodyEl, activePath, comp);
    } else {
      bodyEl.createSpan({
        cls: "cli-ai-muted cli-ai-thinking-label",
        text: "Thinking…",
      });
    }
    this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
  }

  private async createNoteFromMessage(content: string): Promise<void> {
    const firstHeading = /^#\s+(.+)$/m.exec(content)?.[1]?.trim();
    const rawTitle = firstHeading || `AI Note ${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}`;
    const safeTitle =
      rawTitle
        .replace(/[\\/:*?"<>|#^[\]]/g, "-")
        .replace(/^\.+/, "")
        .slice(0, 80)
        .trim() || "AI Note";

    let targetPath = `${safeTitle}.md`;
    let suffix = 2;
    while (this.app.vault.getAbstractFileByPath(targetPath)) {
      targetPath = `${safeTitle} (${suffix}).md`;
      suffix += 1;
    }

    const created = await this.app.vault.create(targetPath, content);
    const leaf = this.app.workspace.getLeaf(false);
    await leaf.openFile(created);
    new Notice(`Created ${created.path}`);
  }

  private setStreamingUI(streaming: boolean): void {
    this.isStreaming = streaming;
    this.sendBtn.setText(streaming ? "Stop" : "Send");
    if (streaming) {
      this.sendBtn.removeClass("mod-cta");
      this.sendBtn.addClass("mod-warning");
    } else {
      this.sendBtn.removeClass("mod-warning");
      this.sendBtn.addClass("mod-cta");
    }
    this.planBtn.disabled = streaming;
  }

  private async handleSend(forceVaultPlan: boolean): Promise<void> {
    if (this.isStreaming) {
      return;
    }

    const userText = this.composerInput.value.trim();
    if (!userText) {
      return;
    }

    this.composerInput.value = "";
    const providerId = this.selectedProvider;
    const chatModeSnapshot: ChatMode = this.chatMode;
    const includeActiveSnapshot = this.includeActiveNote;
    const includeSelectionSnapshot = this.includeSelection;
    const generation = this.conversationGeneration;
    const controller = new AbortController();
    this.activeAbortController = controller;
    this.setStreamingUI(true);

    const settings = this.plugin.settings;
    const mdView = this.getTargetMarkdownView();
    const rawNoteCtx = mdView ? collectActiveNoteContext(this.app, mdView) : null;

    let activeNote = includeActiveSnapshot && rawNoteCtx ? rawNoteCtx : undefined;
    if (activeNote && !includeSelectionSnapshot) {
      activeNote = {
        ...activeNote,
        selection: "",
        selectionFrom: activeNote.cursorOffset,
        selectionTo: activeNote.cursorOffset,
        beforeCursor: "",
        afterCursor: "",
      };
    }

    const mentioned = extractMentionedNotes(userText);
    const combinedRefs = [...this.attachedPaths, ...mentioned];
    const resolvedAttachments = await resolveNoteAttachments(
      this.app,
      combinedRefs,
      settings.maxContextChars,
      rawNoteCtx?.filePath ?? ""
    );

    if (controller.signal.aborted || this.conversationGeneration !== generation) {
      if (this.activeAbortController === controller) {
        this.activeAbortController = null;
        this.setStreamingUI(false);
      }
      return;
    }

    const attachedNotes = activeNote
      ? resolvedAttachments.filter((a) => a.path !== activeNote.filePath)
      : resolvedAttachments;

    const userMsg: ExtendedChatMessage = {
      id: `user-${Date.now().toString(36)}`,
      role: "user",
      content: userText,
      attachments: attachedNotes.map((a) => a.path),
      timestamp: Date.now(),
    };
    this.messages.push(userMsg);

    const assistantMsg: ExtendedChatMessage = {
      id: `asst-${Date.now().toString(36)}`,
      role: "assistant",
      content: "",
      provider: providerId,
      mode: forceVaultPlan ? "plan" : chatModeSnapshot === "agent" ? "agent" : "chat",
      steps: [],
      timestamp: Date.now(),
      isStreaming: true,
    };
    this.messages.push(assistantMsg);
    this.renderMessages();

    let lastRenderAt = 0;
    const throttledRender = (force = false): void => {
      const now = Date.now();
      if (!force && now - lastRenderAt < 100) return;
      lastRenderAt = now;
      this.renderStreamingBody(assistantMsg);
    };

    const sessionKey = `${providerId}:${chatModeSnapshot}`;

    try {
      if (forceVaultPlan) {
        const plan = await this.plugin.runner.runVaultPlan({
          view: includeActiveSnapshot ? mdView : null,
          instruction: userText,
          providerId,
          extraAttachments: combinedRefs,
          signal: controller.signal,
        });
        assistantMsg.isStreaming = false;
        if (plan) {
          assistantMsg.plan = plan;
          assistantMsg.content = `**Proposed Plan:** ${plan.summary}\n\n- ${plan.operations.length} operation(s) ready to review.`;
        } else {
          assistantMsg.content = "Could not generate a valid vault action plan.";
        }
        return;
      }

      const vaultTreeSummary = buildVaultTreeSummary(this.app);
      const vaultInstructions = settings.includeVaultInstructions
        ? await readVaultInstructions(this.app)
        : undefined;

      if (controller.signal.aborted || this.conversationGeneration !== generation) {
        return;
      }

      const { prompt, systemPrompt } = buildChatPrompt({
        userMessage: userText,
        activeNote,
        attachedNotes,
        vaultTreeSummary,
        vaultInstructions,
        isAgentMode: chatModeSnapshot === "agent",
      });

      const onEvent = (ev: CliStreamEvent): void => {
        if (controller.signal.aborted || this.conversationGeneration !== generation) {
          return;
        }
        if (ev.sessionId) {
          this.sessionIds.set(sessionKey, ev.sessionId);
        }
        if (ev.type === "delta" && ev.text) {
          assistantMsg.content += ev.text;
          throttledRender(false);
        } else if (ev.type === "step" && ev.stepName) {
          assistantMsg.steps = [...(assistantMsg.steps ?? []), ev.stepName];
          throttledRender(false);
        } else if (ev.type === "tool_use" && ev.toolName) {
          assistantMsg.steps = [
            ...(assistantMsg.steps ?? []),
            `Tool: ${ev.toolName}`,
          ];
          throttledRender(false);
        }
      };

      const existingSessionId = this.sessionIds.get(sessionKey);

      if (chatModeSnapshot === "agent") {
        const { result, changedFiles } = await this.plugin.runner.runFullAgentTask({
          prompt,
          systemPrompt,
          providerId,
          sessionId: existingSessionId,
          onEvent,
          signal: controller.signal,
          label: "Sidebar Full Agent",
        });

        if (
          result.sessionId &&
          !controller.signal.aborted &&
          this.conversationGeneration === generation
        ) {
          this.sessionIds.set(sessionKey, result.sessionId);
        }
        if (result.text.trim().length > 0) {
          assistantMsg.content = result.text;
        }
        assistantMsg.changedFileCount = changedFiles.length;
      } else {
        const provider = this.plugin.registry.get(providerId);
        const config = settings.providers[providerId];
        const result = await provider.run(
          {
            prompt,
            systemPrompt,
            mode: "chat",
            cwd: this.plugin.runner.getVaultBasePath(),
            sessionId: existingSessionId,
            timeoutMs: settings.timeoutSeconds * 1000,
          },
          config,
          onEvent,
          controller.signal
        );

        if (
          result.sessionId &&
          !controller.signal.aborted &&
          this.conversationGeneration === generation
        ) {
          this.sessionIds.set(sessionKey, result.sessionId);
        }
        if (result.text.trim().length > 0) {
          assistantMsg.content = result.text;
        }

        // Automatically attach a review button if the model output a valid VaultActionPlan
        const maybePlan = parseVaultActionPlan(assistantMsg.content);
        if (maybePlan.ok && maybePlan.plan.operations.length > 0) {
          assistantMsg.plan = maybePlan.plan;
        }
      }
    } catch (err) {
      if (controller.signal.aborted || isAbortError(err)) {
        assistantMsg.error = "Generation stopped.";
      } else {
        assistantMsg.error = err instanceof Error ? err.message : String(err);
      }
    } finally {
      assistantMsg.isStreaming = false;
      if (this.activeAbortController === controller) {
        this.activeAbortController = null;
        this.setStreamingUI(false);
      }
      if (this.conversationGeneration === generation) {
        this.renderMessages();
      }
    }
  }

  private renderChangesTab(): void {
    this.changesPaneEl.empty();

    const summaries = this.plugin.changeTracker.getAllFileSummaries();
    const totalPending = this.getTotalPendingCount();

    // Top bar
    const header = this.changesPaneEl.createDiv({ cls: "cli-ai-changes-header" });
    header.createSpan({
      cls: "cli-ai-changes-count",
      text:
        summaries.length === 0
          ? "No pending changes"
          : `${totalPending} pending ${totalPending === 1 ? "change" : "changes"} · ${summaries.length} ${summaries.length === 1 ? "file" : "files"}`,
    });

    if (summaries.length > 0) {
      const globalBtns = header.createDiv({ cls: "cli-ai-changes-global-actions" });

      const acceptAllBtn = globalBtns.createEl("button", {
        cls: "mod-cta cli-ai-btn-sm",
        text: "Accept All",
        attr: { type: "button" },
      });
      acceptAllBtn.addEventListener("click", async () => {
        acceptAllBtn.disabled = true;
        try {
          await this.plugin.acceptAllChanges();
        } finally {
          if (acceptAllBtn.isConnected) {
            acceptAllBtn.disabled = false;
          }
        }
      });

      const revertAllBtn = globalBtns.createEl("button", {
        cls: "mod-warning cli-ai-btn-sm",
        text: "Revert All",
        attr: { type: "button" },
      });
      revertAllBtn.addEventListener("click", async () => {
        revertAllBtn.disabled = true;
        try {
          await this.plugin.revertAllChanges();
        } finally {
          if (revertAllBtn.isConnected) {
            revertAllBtn.disabled = false;
          }
        }
      });
    }

    if (summaries.length === 0) {
      const empty = this.changesPaneEl.createDiv({ cls: "cli-ai-changes-empty" });
      const iconEl = empty.createDiv({ cls: "cli-ai-changes-empty-icon" });
      setIcon(iconEl, "file-diff");
      empty.createEl("h4", { text: "Track Changes Hub" });
      empty.createEl("p", {
        cls: "cli-ai-muted",
        text: "AI edits from inline commands, vault plans, and Full Agent Mode appear here so you can review, accept, or revert them hunk-by-hunk or across your entire vault.",
      });
      return;
    }

    const listEl = this.changesPaneEl.createDiv({ cls: "cli-ai-changes-list" });
    for (const summary of summaries) {
      this.renderFileChangeCard(listEl, summary);
    }
  }

  private renderFileChangeCard(
    container: HTMLElement,
    summary: FileChangeSummary
  ): void {
    const card = container.createDiv({ cls: "cli-ai-change-card" });

    const topRow = card.createDiv({ cls: "cli-ai-change-card-top" });
    const kindLabel =
      summary.kind.charAt(0).toUpperCase() + summary.kind.slice(1);
    topRow.createSpan({
      cls: `cli-ai-kind-badge cli-ai-kind-${summary.kind}`,
      text: kindLabel,
    });

    if (summary.kind === "deleted") {
      topRow.createSpan({
        cls: "cli-ai-change-path cli-ai-muted",
        text: summary.filePath,
      });
    } else {
      const pathBtn = topRow.createEl("button", {
        cls: "cli-ai-change-path",
        text: summary.filePath,
        attr: {
          type: "button",
          title: `Open ${summary.filePath} in Live Preview`,
        },
      });
      pathBtn.addEventListener("click", () => {
        void this.plugin.openFileInLivePreview(summary.filePath);
      });
    }

    if (summary.kind === "moved" && summary.oldPath) {
      card.createDiv({
        cls: "cli-ai-change-subpath cli-ai-muted",
        text: `Moved from: ${summary.oldPath}`,
      });
    }

    const stats = summarizeHunkStats(summary.hunks);
    const metaRow = card.createDiv({ cls: "cli-ai-change-card-meta" });

    const statsWrap = metaRow.createSpan({ cls: "cli-ai-change-stats" });
    if (stats.addedLines > 0) {
      statsWrap.createSpan({
        cls: "cli-ai-stat-add",
        text: `+${stats.addedLines}`,
      });
    }
    if (stats.removedLines > 0) {
      statsWrap.createSpan({
        cls: "cli-ai-stat-del",
        text: `-${stats.removedLines}`,
      });
    }
    if (stats.count > 0) {
      statsWrap.createSpan({
        cls: "cli-ai-muted",
        text: `${stats.count} ${stats.count === 1 ? "hunk" : "hunks"}`,
      });
    } else if (summary.kind !== "modified") {
      statsWrap.createSpan({
        cls: "cli-ai-muted",
        text: "File operation",
      });
    }

    const actions = metaRow.createDiv({ cls: "cli-ai-change-card-actions" });
    const acceptBtn = actions.createEl("button", {
      cls: "cli-ai-btn-sm cli-ai-btn-accept-soft",
      text: "Accept All",
      attr: { type: "button" },
    });
    acceptBtn.addEventListener("click", async () => {
      acceptBtn.disabled = true;
      try {
        await this.plugin.acceptFileChanges(summary.filePath);
      } finally {
        if (acceptBtn.isConnected) {
          acceptBtn.disabled = false;
        }
      }
    });

    const revertBtn = actions.createEl("button", {
      cls: "cli-ai-btn-sm cli-ai-btn-revert-soft",
      text: "Revert",
      attr: { type: "button" },
    });
    revertBtn.addEventListener("click", async () => {
      revertBtn.disabled = true;
      try {
        await this.plugin.revertFileChanges(summary.filePath);
      } finally {
        if (revertBtn.isConnected) {
          revertBtn.disabled = false;
        }
      }
    });
  }
}
