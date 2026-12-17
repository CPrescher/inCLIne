import {
  MarkdownView,
  Menu,
  Notice,
  Plugin,
  TFile,
  TFolder,
  normalizePath,
} from "obsidian";
import type { EditorView } from "@codemirror/view";
import type {
  CliDetectionResult,
  CustomCommand,
  DiffHunk,
  LocalCliSettings,
  ModelOption,
  VaultActionPlan,
} from "./types";
import {
  LocalCliSettingTab,
  SettingsHostPlugin,
  mergeSettings,
} from "./settings";
import { AgyProvider } from "./cli/agy-provider";
import { clearBinaryLookupCache } from "./cli/path-resolver";
import { buildChatPrompt } from "./cli/prompt-builder";
import { ProviderRegistry } from "./cli/provider";
import {
  buildVaultTreeSummary,
  collectActiveNoteContext,
  extractMentionedNotes,
  readVaultInstructions,
  resolveNoteAttachments,
} from "./vault/context-collector";
import { ChangeTracker } from "./editor/change-tracker";
import {
  applyAcceptHunkToView,
  applyRejectHunkToView,
  createTrackChangesExtension,
  setTrackChangesEffect,
} from "./editor/track-changes-extension";
import {
  InlineActionRunner,
  getEditorView,
  isCmAttached,
} from "./editor/inline-actions";
import {
  QuickPromptModal,
  QuickPromptResult,
  RetryFeedbackModal,
} from "./ui/prompt-modal";
import { PlanReviewModal } from "./ui/plan-review-modal";
import {
  LOCAL_CLI_VIEW_TYPE,
  LocalCliSidebarView,
  SidebarHostPlugin,
  SidebarTab,
} from "./ui/sidebar-view";
import { StatusBarController } from "./ui/status-bar";

function applyHunksToString(
  content: string,
  hunks: DiffHunk[],
  direction: "accept" | "revert"
): string {
  const hasCrlf = content.includes("\r\n");
  const normalizedContent = content.replace(/\r\n/g, "\n");
  const relevant = hunks
    .filter((h) => (direction === "accept" ? h.mode === "preview" : h.mode === "applied"))
    .sort((a, b) => b.from - a.from || b.to - a.to);

  let next = normalizedContent;
  for (const hunk of relevant) {
    const from = Math.max(0, Math.min(hunk.from, next.length));
    const to = Math.max(from, Math.min(hunk.to, next.length));
    const replacement = (direction === "accept" ? hunk.newText : hunk.originalText).replace(
      /\r\n/g,
      "\n"
    );
    next = `${next.slice(0, from)}${replacement}${next.slice(to)}`;
  }

  return hasCrlf ? next.replace(/\n/g, "\r\n") : next;
}

function buildSafeCmChanges(
  hunks: DiffHunk[],
  docLength: number,
  direction: "accept" | "revert"
): Array<{ from: number; to: number; insert: string }> {
  const sorted = [...hunks].sort((a, b) => a.from - b.from || a.to - b.to);
  const changes: Array<{ from: number; to: number; insert: string }> = [];
  let prevTo = 0;

  for (const h of sorted) {
    const rawFrom = Math.max(0, Math.min(h.from, docLength));
    const rawTo = Math.max(rawFrom, Math.min(h.to, docLength));
    if (rawFrom < prevTo) {
      continue;
    }
    const insert = (direction === "accept" ? h.newText : h.originalText).replace(/\r\n/g, "\n");
    changes.push({ from: rawFrom, to: rawTo, insert });
    prevTo = rawTo;
  }

  return changes;
}

export default class LocalCliPlugin
  extends Plugin
  implements SettingsHostPlugin, SidebarHostPlugin
{
  settings: LocalCliSettings = mergeSettings(null);
  registry!: ProviderRegistry;
  changeTracker!: ChangeTracker;
  runner!: InlineActionRunner;

  private statusBar!: StatusBarController;
  private unsubscribeTracker: (() => void) | null = null;
  private readonly registeredCustomCommandIds = new Set<string>();
  private lastMarkdownView: MarkdownView | null = null;

  async onload(): Promise<void> {
    this.settings = mergeSettings(
      (await this.loadData()) as Partial<LocalCliSettings> | null | undefined
    );

    this.registry = new ProviderRegistry();
    (this.registry.get("agy") as AgyProvider).setKeepWarm(this.settings.keepAgyWarm);
    this.changeTracker = new ChangeTracker();

    const statusBarEl = this.addStatusBarItem();
    this.statusBar = new StatusBarController(statusBarEl, {
      getProvider: () => this.settings.defaultProvider,
      onCancelRun: () => {
        if (this.runner.abortActive()) {
          new Notice("Cancelling active CLI operation…");
        }
      },
      onOpenChanges: () => {
        void this.activateSidebar("changes");
      },
      onOpenQuickPrompt: () => {
        this.openQuickPrompt();
      },
    });

    this.runner = new InlineActionRunner(
      this.app,
      () => this.settings,
      this.registry,
      this.changeTracker,
      (status) => {
        this.statusBar.setRunning(status);
      }
    );

    // CodeMirror 6 Track Changes extension
    this.registerEditorExtension(
      createTrackChangesExtension({
        onAcceptHunk: (cmView, hunk) => this.handleAcceptHunk(cmView, hunk),
        onRejectHunk: (cmView, hunk) => this.handleRejectHunk(cmView, hunk),
        onRetryHunk: (cmView, hunk) => this.handleRetryHunk(cmView, hunk),
        canRetryHunk: (hunk) => Boolean(this.runner.getRetryContext(hunk.id)),
        onHunksMapped: (cmView, mappedHunks, fieldFilePath) =>
          this.handleHunksMapped(cmView, mappedHunks, fieldFilePath),
      })
    );

    // Subscribe to Track Changes store
    this.unsubscribeTracker = this.changeTracker.subscribe(() => {
      this.statusBar.setPendingCount(this.getPendingBadgeCount());
      this.runner.syncOpenMarkdownViews();
      this.updateReadingModeBanners();
    });

    // Sidebar view
    this.registerView(
      LOCAL_CLI_VIEW_TYPE,
      (leaf) => new LocalCliSidebarView(leaf, this)
    );

    // Ribbon icon
    this.addRibbonIcon("sparkles", "inCLIne", () => {
      void this.activateSidebar("chat");
    });

    // Settings tab
    this.addSettingTab(new LocalCliSettingTab(this.app, this));

    // Workspace events: keep open editors, active view fallback, & reading banners synced
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => {
        this.captureLastMarkdownView();
        this.runner.syncOpenMarkdownViews();
        this.updateReadingModeBanners();
      })
    );
    this.registerEvent(
      this.app.workspace.on("file-open", () => {
        this.captureLastMarkdownView();
        this.runner.syncOpenMarkdownViews();
        this.updateReadingModeBanners();
      })
    );
    this.registerEvent(
      this.app.workspace.on("layout-change", () => {
        this.runner.syncOpenMarkdownViews();
        this.updateReadingModeBanners();
      })
    );

    // Vault file lifecycle: keep ChangeTracker & retry contexts consistent on external rename/delete
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        this.changeTracker.relocateFile(oldPath, file.path);
        this.runner.clearRetryContextsForFile(oldPath);
      })
    );
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        this.changeTracker.clearFile(file.path);
        this.runner.clearRetryContextsForFile(file.path);
      })
    );

    // Editor right-click context menu (only on actual MarkdownView editors)
    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu, _editor, info) => {
        if (!(info instanceof MarkdownView)) {
          return;
        }
        this.populateEditorContextMenu(menu, info);
      })
    );

    // Core commands + user/built-in prompt commands
    this.registerCoreCommands();
    this.syncCustomCommands();

    // Sync any views already open on startup
    this.app.workspace.onLayoutReady(() => {
      this.runner.syncOpenMarkdownViews();
      this.updateReadingModeBanners();
      this.statusBar.setPendingCount(this.getPendingBadgeCount());
      if (this.settings.keepAgyWarm) {
        (this.registry.get("agy") as AgyProvider).prewarmInlineWorker(
          this.settings.providers.agy
        );
      }
    });
  }

  onunload(): void {
    this.runner?.abortActive();
    this.registry?.disposeAll();
    if (this.unsubscribeTracker) {
      this.unsubscribeTracker();
      this.unsubscribeTracker = null;
    }
    this.removeAllReadingModeBanners();
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.statusBar?.refresh();
    if (this.registry) {
      const agyProvider = this.registry.get("agy") as AgyProvider;
      agyProvider.setKeepWarm(
        this.settings.keepAgyWarm,
        this.settings.providers.agy
      );
    }
  }

  async detectAllProviders(): Promise<CliDetectionResult[]> {
    clearBinaryLookupCache();
    return this.registry.detectAll(this.settings);
  }

  async fetchAgyModels(): Promise<ModelOption[]> {
    const agyProvider = this.registry.get("agy") as AgyProvider;
    const models = await agyProvider.listModels(this.settings.providers.agy);
    if (models.length > 0) {
      this.settings.providers.agy.cachedModels = models;
      await this.saveSettings();
    }
    return models;
  }

  syncCustomCommands(): void {
    const internalApp = this.app as unknown as {
      commands?: { removeCommand?: (id: string) => void };
    };

    for (const fullId of this.registeredCustomCommandIds) {
      internalApp.commands?.removeCommand?.(fullId);
    }
    this.registeredCustomCommandIds.clear();

    for (const cmd of this.settings.customCommands) {
      const localId = `cmd-${cmd.id}`;
      const fullId = `${this.manifest.id}:${localId}`;
      this.addCommand({
        id: localId,
        name: cmd.name,
        callback: () => {
          void this.executeCustomCommand(cmd);
        },
      });
      this.registeredCustomCommandIds.add(fullId);
    }
  }

  private registerCoreCommands(): void {
    this.addCommand({
      id: "quick-prompt",
      name: "Quick Prompt…",
      callback: () => this.openQuickPrompt(),
    });

    this.addCommand({
      id: "open-sidebar-chat",
      name: "Open Sidebar Chat",
      callback: () => {
        void this.activateSidebar("chat");
      },
    });

    this.addCommand({
      id: "open-track-changes",
      name: "Open Track Changes Hub",
      callback: () => {
        void this.activateSidebar("changes");
      },
    });

    this.addCommand({
      id: "accept-all-active-note",
      name: "Accept All Track Changes in Active Note",
      checkCallback: (checking) => {
        const view = this.getTargetMarkdownView();
        const filePath = view?.file?.path;
        if (!filePath || !this.changeTracker.getFileSummary(filePath)) {
          return false;
        }
        if (!checking) {
          void this.acceptFileChanges(filePath);
        }
        return true;
      },
    });

    this.addCommand({
      id: "revert-all-active-note",
      name: "Reject / Revert All Track Changes in Active Note",
      checkCallback: (checking) => {
        const view = this.getTargetMarkdownView();
        const filePath = view?.file?.path;
        if (!filePath || !this.changeTracker.getFileSummary(filePath)) {
          return false;
        }
        if (!checking) {
          void this.revertFileChanges(filePath);
        }
        return true;
      },
    });

    this.addCommand({
      id: "accept-all-vault",
      name: "Accept All Track Changes Across Vault",
      checkCallback: (checking) => {
        if (this.changeTracker.getAllFileSummaries().length === 0) {
          return false;
        }
        if (!checking) {
          void this.acceptAllChanges();
        }
        return true;
      },
    });

    this.addCommand({
      id: "revert-all-vault",
      name: "Revert All Track Changes Across Vault",
      checkCallback: (checking) => {
        if (this.changeTracker.getAllFileSummaries().length === 0) {
          return false;
        }
        if (!checking) {
          void this.revertAllChanges();
        }
        return true;
      },
    });

    this.addCommand({
      id: "cancel-active-cli",
      name: "Cancel Running CLI Operation",
      callback: () => {
        if (this.runner.abortActive()) {
          new Notice("Cancelled running CLI operation.");
        } else {
          new Notice("No CLI operation is currently running.");
        }
      },
    });
  }

  private populateEditorContextMenu(menu: Menu, mdView: MarkdownView): void {
    const addActions = (targetMenu: Menu, prefix: string): void => {
      targetMenu.addItem((item) =>
        item
          .setTitle(`${prefix}Quick Prompt…`)
          .setIcon("sparkles")
          .onClick(() => this.openQuickPrompt(mdView))
      );

      const quickIds: Array<{ id: string; fallbackTitle: string; icon: string }> = [
        { id: "write-next-section", fallbackTitle: "Write Next Section", icon: "pen-line" },
        { id: "rewrite-selection", fallbackTitle: "Rewrite Selection", icon: "wand-2" },
        { id: "summarize-note", fallbackTitle: "Summarize Note", icon: "list-checks" },
        { id: "organize-thoughts", fallbackTitle: "Organize Thoughts Plan", icon: "folder-tree" },
      ];

      for (const entry of quickIds) {
        const cmd = this.settings.customCommands.find((c) => c.id === entry.id);
        if (!cmd) continue;
        targetMenu.addItem((item) =>
          item
            .setTitle(`${prefix}${cmd.name}`)
            .setIcon(entry.icon)
            .onClick(() => {
              void this.executeCustomCommand(cmd, mdView);
            })
        );
      }
    };

    menu.addSeparator();
    menu.addItem((item) => {
      item.setTitle("inCLIne").setIcon("sparkles");
      const withSubmenu = item as unknown as { setSubmenu?: () => Menu };
      if (typeof withSubmenu.setSubmenu === "function") {
        const submenu = withSubmenu.setSubmenu();
        addActions(submenu, "");
      } else {
        item.onClick(() => this.openQuickPrompt(mdView));
      }
    });
  }

  private captureLastMarkdownView(): void {
    const active = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (active) {
      this.lastMarkdownView = active;
      return;
    }
    if (this.lastMarkdownView) {
      const stillOpen = this.app.workspace
        .getLeavesOfType("markdown")
        .some((leaf) => leaf.view === this.lastMarkdownView);
      if (!stillOpen) {
        this.lastMarkdownView = null;
      }
    }
  }

  private getTargetMarkdownView(explicitView?: MarkdownView | null): MarkdownView | null {
    if (explicitView) {
      return explicitView;
    }
    const active = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (active) {
      this.lastMarkdownView = active;
      return active;
    }
    this.captureLastMarkdownView();
    if (this.lastMarkdownView) {
      return this.lastMarkdownView;
    }
    const firstMd = this.app.workspace.getLeavesOfType("markdown")[0];
    return firstMd?.view instanceof MarkdownView ? firstMd.view : null;
  }

  private async executeCustomCommand(
    cmd: CustomCommand,
    explicitView?: MarkdownView | null
  ): Promise<void> {
    const view = this.getTargetMarkdownView(explicitView);
    const providerId = cmd.providerOverride || this.settings.defaultProvider;

    if (cmd.scope === "vault-plan") {
      const plan = await this.runner.runVaultPlan({
        view,
        instruction: cmd.promptTemplate,
        providerId,
      });
      if (plan) {
        this.openPlanReview(plan);
      }
      return;
    }

    if (!view) {
      new Notice(`Open a Markdown note to run "${cmd.name}".`);
      return;
    }

    await this.runner.runInlineEdit({
      view,
      instruction: cmd.promptTemplate,
      scope: cmd.scope,
      providerId,
      label: cmd.name,
    });
  }

  openQuickPrompt(explicitView?: MarkdownView | null): void {
    const activeView = this.getTargetMarkdownView(explicitView);

    new QuickPromptModal(this.app, {
      activeView,
      settings: this.settings,
      onSubmit: async (res: QuickPromptResult) => {
        if (res.mode === "inline") {
          if (!activeView) {
            new Notice("Open a Markdown note to run an inline edit.");
            return;
          }
          await this.runner.runInlineEdit({
            view: activeView,
            instruction: res.instruction,
            scope: res.editScope,
            providerId: res.providerId,
            label: res.label ?? `Quick Prompt (${res.providerId})`,
          });
          return;
        }

        if (res.mode === "plan") {
          const plan = await this.runner.runVaultPlan({
            view: activeView,
            instruction: res.instruction,
            providerId: res.providerId,
          });
          if (plan) {
            this.openPlanReview(plan);
          }
          return;
        }

        // Full Agent mode: include active note, selection, @[[Note]] attachments, vault tree & instructions
        const notice = new Notice(`Running Full Agent with ${res.providerId}…`, 0);
        try {
          const activeNote = activeView
            ? collectActiveNoteContext(this.app, activeView) ?? undefined
            : undefined;
          const mentioned = extractMentionedNotes(res.instruction);
          const attachedNotes = await resolveNoteAttachments(
            this.app,
            mentioned,
            this.settings.maxContextChars,
            activeNote?.filePath ?? ""
          );
          const vaultTreeSummary = buildVaultTreeSummary(this.app);
          const vaultInstructions = this.settings.includeVaultInstructions
            ? await readVaultInstructions(this.app)
            : undefined;
          const { prompt, systemPrompt } = buildChatPrompt({
            userMessage: res.instruction,
            activeNote,
            attachedNotes: activeNote
              ? attachedNotes.filter((a) => a.path !== activeNote.filePath)
              : attachedNotes,
            vaultTreeSummary,
            vaultInstructions,
            isAgentMode: true,
          });

          const { changedFiles, trackingEnabled } = await this.runner.runFullAgentTask({
            prompt,
            systemPrompt,
            providerId: res.providerId,
            label: res.label ?? `Agent (${res.providerId})`,
          });
          if (!trackingEnabled) {
            new Notice(`Full Agent (${res.providerId}) finished (Track Changes disabled).`);
          } else if (changedFiles.length > 0) {
            new Notice(
              `Full Agent modified ${changedFiles.length} ${changedFiles.length === 1 ? "file" : "files"}. Review in Track Changes.`
            );
            await this.activateSidebar("changes");
          } else {
            new Notice(`Full Agent (${res.providerId}) finished with no file changes.`);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          new Notice(`Full Agent failed: ${msg}`, 8000);
        } finally {
          notice.hide();
        }
      },
    }).open();
  }

  openPlanReview(plan: VaultActionPlan): void {
    new PlanReviewModal(this.app, plan, async (selectedIndices) => {
      const result = await this.runner.applyVaultPlan(plan, selectedIndices);
      if (result.failed > 0) {
        const firstErr = result.records.find((r) => r.status === "failed")?.error;
        new Notice(
          `Applied ${result.succeeded} operation(s); ${result.failed} failed${firstErr ? `: ${firstErr}` : "."}`,
          9000
        );
      } else {
        new Notice(
          `Applied ${result.succeeded} vault ${result.succeeded === 1 ? "operation" : "operations"}. Track Changes recorded.`
        );
      }
      if (result.succeeded > 0) {
        await this.activateSidebar("changes");
      }
    }).open();
  }

  async activateSidebar(tab?: SidebarTab): Promise<void> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(LOCAL_CLI_VIEW_TYPE)[0];

    if (!leaf) {
      const rightLeaf = workspace.getRightLeaf(false);
      if (rightLeaf) {
        await rightLeaf.setViewState({
          type: LOCAL_CLI_VIEW_TYPE,
          active: true,
        });
        leaf = rightLeaf;
      }
    }

    if (leaf) {
      await workspace.revealLeaf(leaf);
      if (tab && leaf.view instanceof LocalCliSidebarView) {
        leaf.view.switchTab(tab);
      }
    }
  }

  async openFileInLivePreview(filePath: string): Promise<void> {
    const abstract = this.app.vault.getAbstractFileByPath(normalizePath(filePath));
    if (!(abstract instanceof TFile)) {
      new Notice(`File not found in vault: ${filePath}`);
      return;
    }

    const leaf = this.app.workspace.getLeaf(false);
    await leaf.openFile(abstract, {
      state: { mode: "source", source: false },
    });

    if (leaf.view instanceof MarkdownView) {
      const state = leaf.view.getState();
      if (state.mode !== "source" || state.source !== false) {
        await leaf.view.setState(
          { ...state, mode: "source", source: false },
          { history: false }
        );
      }
    }

    this.runner.syncOpenMarkdownViews(filePath);
    this.updateReadingModeBanners();
  }

  private findMarkdownViewForCm(cmView: EditorView): MarkdownView | null {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (view instanceof MarkdownView && getEditorView(view) === cmView) {
        return view;
      }
    }
    return null;
  }

  private findOpenMarkdownViewForPath(filePath: string): MarkdownView | null {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (view instanceof MarkdownView && view.file?.path === filePath) {
        return view;
      }
    }
    return null;
  }

  private handleAcceptHunk(cmView: EditorView, hunk: DiffHunk): void {
    const remaining = this.changeTracker
      .getHunksForFile(hunk.filePath)
      .filter((h) => h.id !== hunk.id);

    applyAcceptHunkToView(cmView, hunk, remaining);
    this.runner.deleteRetryContext(hunk.id);
    this.changeTracker.removeHunk(hunk.filePath, hunk.id);
  }

  private handleRejectHunk(cmView: EditorView, hunk: DiffHunk): void {
    const remaining = this.changeTracker
      .getHunksForFile(hunk.filePath)
      .filter((h) => h.id !== hunk.id);

    applyRejectHunkToView(cmView, hunk, remaining);
    this.runner.deleteRetryContext(hunk.id);
    this.changeTracker.removeHunk(hunk.filePath, hunk.id);
  }

  private handleRetryHunk(cmView: EditorView, hunk: DiffHunk): void {
    const mdView =
      this.findMarkdownViewForCm(cmView) ??
      this.findOpenMarkdownViewForPath(hunk.filePath);
    if (!mdView) {
      new Notice("Could not locate active editor for retry.");
      return;
    }

    const retryCtx = this.runner.getRetryContext(hunk.id);
    if (!retryCtx) {
      new Notice("Retry is only available for inline AI edits.");
      return;
    }

    new RetryFeedbackModal(this.app, {
      hunkLabel: retryCtx.label ?? hunk.label,
      onSubmit: async (feedback) => {
        // Re-fetch live hunk in case edits shifted offsets while the modal was open
        const liveHunk =
          this.changeTracker
            .getHunksForFile(hunk.filePath)
            .find((h) => h.id === hunk.id) ?? hunk;

        const docLen = cmView.state.doc.length;
        const from = Math.max(0, Math.min(liveHunk.from, docLen));
        const to = Math.max(from, Math.min(liveHunk.to, docLen));
        const currentLiveDraft =
          liveHunk.mode === "applied"
            ? cmView.state.doc.sliceString(from, to)
            : retryCtx.previousDraft ?? liveHunk.newText;

        // Avoid sending full-note scope for a single sub-hunk of a multi-hunk note rewrite
        const isWholeDocHunk = from === 0 && to === docLen;
        const retryScope =
          retryCtx.scope === "note" && !isWholeDocHunk
            ? liveHunk.originalText.length > 0
              ? "selection"
              : "cursor"
            : retryCtx.scope;

        await this.runner.runInlineEdit({
          view: mdView,
          instruction: retryCtx.instruction,
          scope: retryScope,
          providerId: retryCtx.providerId,
          label: retryCtx.label ?? liveHunk.label ?? "Retry",
          retryFeedback: feedback,
          previousDraft: currentLiveDraft,
          replaceHunk: liveHunk,
        });
      },
    }).open();
  }

  private handleHunksMapped(
    cmView: EditorView,
    mappedHunks: DiffHunk[],
    fieldFilePath: string | null
  ): void {
    const mdView = this.findMarkdownViewForCm(cmView);
    const viewFilePath = mdView?.file?.path;
    if (!fieldFilePath || !viewFilePath || viewFilePath !== fieldFilePath) {
      return;
    }
    if (!this.changeTracker.getFileSummary(fieldFilePath)) {
      return;
    }
    this.changeTracker.updateFileHunks(fieldFilePath, mappedHunks);
  }

  async acceptFileChanges(filePath: string): Promise<boolean> {
    const summary = this.changeTracker.getFileSummary(filePath);
    if (!summary) {
      return true;
    }

    try {
      const previewHunks = summary.hunks.filter((h) => h.mode === "preview");
      if (previewHunks.length > 0) {
        const openView = this.findOpenMarkdownViewForPath(filePath);
        const cm =
          openView && openView.getMode() === "source"
            ? getEditorView(openView)
            : null;

        if (isCmAttached(cm)) {
          const changes = buildSafeCmChanges(
            previewHunks,
            cm.state.doc.length,
            "accept"
          );
          cm.dispatch({
            changes,
            effects: setTrackChangesEffect.of({ filePath, hunks: [] }),
          });
        } else {
          const abstract = this.app.vault.getAbstractFileByPath(normalizePath(filePath));
          if (abstract instanceof TFile) {
            const content = await this.app.vault.read(abstract);
            const updated = applyHunksToString(content, previewHunks, "accept");
            if (updated !== content) {
              await this.app.vault.modify(abstract, updated);
            }
          }
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      new Notice(`Failed to accept changes for ${filePath}: ${msg}`, 8000);
      return false;
    }

    this.runner.clearRetryContextsForFile(filePath);
    this.changeTracker.clearFile(filePath);
    return true;
  }

  async revertFileChanges(filePath: string): Promise<boolean> {
    const summary = this.changeTracker.getFileSummary(filePath);
    if (!summary) {
      return true;
    }

    try {
      if (summary.kind === "created") {
        const abstract = this.app.vault.getAbstractFileByPath(normalizePath(filePath));
        if (abstract instanceof TFile) {
          if (summary.afterContent !== undefined) {
            const current = (await this.app.vault.read(abstract)).replace(/\r\n/g, "\n");
            const expected = summary.afterContent.replace(/\r\n/g, "\n");
            if (current !== expected) {
              new Notice(
                `${filePath} has been edited since AI created it. Delete it manually or click Accept to keep your edits.`,
                8000
              );
              return false;
            }
          }
          await this.app.fileManager.trashFile(abstract);
        } else {
          new Notice(`Could not find ${filePath} to revert creation.`, 6000);
          return false;
        }
      } else if (summary.kind === "deleted") {
        await this.ensureParentFolders(filePath);
        const existing = this.app.vault.getAbstractFileByPath(normalizePath(filePath));
        if (existing) {
          new Notice(
            `Cannot restore deleted ${filePath}: another file already exists at that path.`,
            7000
          );
          return false;
        }
        await this.app.vault.create(
          normalizePath(filePath),
          summary.beforeContent ?? ""
        );
      } else if (summary.kind === "moved") {
        const appliedHunks = summary.hunks.filter((h) => h.mode === "applied");
        if (appliedHunks.length > 0) {
          await this.revertModifiedContent(filePath, appliedHunks);
        }
        const abstract = this.app.vault.getAbstractFileByPath(normalizePath(filePath));
        if (!(abstract instanceof TFile) || !summary.oldPath) {
          new Notice(`Could not find moved file ${filePath} to restore.`, 6000);
          return false;
        }
        const destConflict = this.app.vault.getAbstractFileByPath(normalizePath(summary.oldPath));
        if (destConflict) {
          new Notice(
            `Cannot move ${filePath} back to ${summary.oldPath}: destination already exists.`,
            7000
          );
          return false;
        }
        await this.ensureParentFolders(summary.oldPath);
        await this.app.fileManager.renameFile(abstract, normalizePath(summary.oldPath));
      } else {
        const appliedHunks = summary.hunks.filter((h) => h.mode === "applied");
        if (appliedHunks.length > 0) {
          await this.revertModifiedContent(filePath, appliedHunks);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      new Notice(`Failed to revert ${filePath}: ${msg}`, 8000);
      return false;
    }

    this.runner.clearRetryContextsForFile(filePath);
    this.changeTracker.clearFile(filePath);
    return true;
  }

  private async revertModifiedContent(
    filePath: string,
    appliedHunks: DiffHunk[]
  ): Promise<void> {
    const openView = this.findOpenMarkdownViewForPath(filePath);
    const cm =
      openView && openView.getMode() === "source"
        ? getEditorView(openView)
        : null;

    if (isCmAttached(cm)) {
      const changes = buildSafeCmChanges(
        appliedHunks,
        cm.state.doc.length,
        "revert"
      );
      cm.dispatch({
        changes,
        effects: setTrackChangesEffect.of({ filePath, hunks: [] }),
      });
    } else {
      const abstract = this.app.vault.getAbstractFileByPath(normalizePath(filePath));
      if (abstract instanceof TFile) {
        const content = await this.app.vault.read(abstract);
        const reverted = applyHunksToString(content, appliedHunks, "revert");
        if (reverted !== content) {
          await this.app.vault.modify(abstract, reverted);
        }
      }
    }
  }

  async acceptAllChanges(): Promise<void> {
    const summaries = this.changeTracker.getAllFileSummaries();
    let failed = 0;
    for (const summary of summaries) {
      const ok = await this.acceptFileChanges(summary.filePath);
      if (!ok) failed += 1;
    }
    if (failed > 0) {
      new Notice(`Accepted ${summaries.length - failed} file(s); ${failed} failed.`);
    } else {
      new Notice("Accepted all pending Track Changes.");
    }
  }

  async revertAllChanges(): Promise<void> {
    const summaries = this.changeTracker.getAllFileSummaries();
    let failed = 0;
    for (const summary of summaries) {
      const ok = await this.revertFileChanges(summary.filePath);
      if (!ok) failed += 1;
    }
    if (failed > 0) {
      new Notice(
        `Reverted ${summaries.length - failed} file(s); ${failed} could not be reverted.`,
        7000
      );
    } else {
      new Notice("Reverted all pending Track Changes.");
    }
  }

  private async ensureParentFolders(filePath: string): Promise<void> {
    const parts = normalizePath(filePath).split("/").filter(Boolean);
    if (parts.length <= 1) return;
    for (let i = 0; i < parts.length - 1; i++) {
      const folderPath = parts.slice(0, i + 1).join("/");
      const existing = this.app.vault.getAbstractFileByPath(folderPath);
      if (!existing) {
        await this.app.vault.createFolder(folderPath);
      } else if (!(existing instanceof TFolder)) {
        throw new Error(`Cannot create folder "${folderPath}": file already exists.`);
      }
    }
  }

  private getPendingBadgeCount(): number {
    const summaries = this.changeTracker.getAllFileSummaries();
    let total = 0;
    for (const s of summaries) {
      total += Math.max(1, s.hunks.length);
    }
    return total;
  }

  private updateReadingModeBanners(): void {
    const leaves = this.app.workspace.getLeavesOfType("markdown");
    for (const leaf of leaves) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView)) {
        continue;
      }
      const existingBanner = view.contentEl.querySelector<HTMLElement>(
        ":scope > .cli-ai-reading-banner"
      );

      const filePath = view.file?.path;
      const hunks = filePath ? this.changeTracker.getHunksForFile(filePath) : [];
      const isReadingMode = view.getMode() === "preview";

      if (!isReadingMode || hunks.length === 0) {
        existingBanner?.remove();
        continue;
      }

      const banner =
        existingBanner ?? document.createElement("div");
      banner.className = "cli-ai-reading-banner";
      banner.empty();

      const textSpan = banner.createSpan({
        cls: "cli-ai-reading-banner-text",
        text: `${hunks.length} pending AI Track ${hunks.length === 1 ? "Change" : "Changes"} in this note — switch to Live Preview to review inline.`,
      });
      void textSpan;

      const actions = banner.createDiv({ cls: "cli-ai-reading-banner-actions" });
      const switchBtn = actions.createEl("button", {
        cls: "mod-cta cli-ai-btn-sm",
        text: "Switch to Live Preview",
        attr: { type: "button" },
      });
      switchBtn.addEventListener("click", async () => {
        const state = view.getState();
        await view.setState(
          { ...state, mode: "source", source: false },
          { history: false }
        );
        if (filePath) {
          this.runner.syncOpenMarkdownViews(filePath);
        }
        this.updateReadingModeBanners();
      });

      const hubBtn = actions.createEl("button", {
        cls: "cli-ai-btn-sm",
        text: "Open Changes",
        attr: { type: "button" },
      });
      hubBtn.addEventListener("click", () => {
        void this.activateSidebar("changes");
      });

      if (!existingBanner) {
        view.contentEl.prepend(banner);
      }
    }
  }

  private removeAllReadingModeBanners(): void {
    const leaves = this.app.workspace.getLeavesOfType("markdown");
    for (const leaf of leaves) {
      if (leaf.view instanceof MarkdownView) {
        leaf.view.contentEl
          .querySelectorAll(".cli-ai-reading-banner")
          .forEach((el) => el.remove());
      }
    }
  }
}
