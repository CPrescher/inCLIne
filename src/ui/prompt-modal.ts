import { App, KeymapEventHandler, MarkdownView, Modal, Notice } from "obsidian";
import type {
  CustomCommand,
  LocalCliSettings,
  NoteContextSnapshot,
  ProviderId,
} from "../types";
import { collectActiveNoteContext } from "../vault/context-collector";

export type QuickPromptMode = "inline" | "plan" | "agent";

export interface QuickPromptResult {
  instruction: string;
  providerId: ProviderId;
  mode: QuickPromptMode;
  editScope: "selection" | "cursor" | "note";
  label?: string;
}

export interface QuickPromptModalOptions {
  activeView: MarkdownView | null;
  settings: LocalCliSettings;
  defaultMode?: QuickPromptMode;
  onSubmit: (result: QuickPromptResult) => void | Promise<void>;
}

export class QuickPromptModal extends Modal {
  private readonly activeView: MarkdownView | null;
  private readonly settings: LocalCliSettings;
  private readonly onSubmit: (result: QuickPromptResult) => void | Promise<void>;
  private readonly noteContext: NoteContextSnapshot | null;

  private providerId: ProviderId;
  private selectedMode: QuickPromptMode;
  private editScope: "selection" | "cursor" | "note";
  private selectedLabel: string | undefined;
  private instruction = "";
  private focusTimer: number | null = null;
  private modEnterHandler: KeymapEventHandler | null = null;

  constructor(app: App, options: QuickPromptModalOptions) {
    super(app);
    this.activeView = options.activeView;
    this.settings = options.settings;
    this.onSubmit = options.onSubmit;
    this.noteContext = options.activeView
      ? collectActiveNoteContext(app, options.activeView)
      : null;

    this.providerId = options.settings.defaultProvider;

    if (options.defaultMode && (options.defaultMode !== "inline" || this.activeView)) {
      this.selectedMode = options.defaultMode;
    } else if (this.noteContext) {
      this.selectedMode = "inline";
    } else {
      this.selectedMode = "plan";
    }

    if (this.noteContext && this.noteContext.selection.length > 0) {
      this.editScope = "selection";
    } else {
      this.editScope = "cursor";
    }
  }

  onOpen(): void {
    const { contentEl, modalEl } = this;
    contentEl.empty();
    modalEl.addClass("cli-ai-prompt-modal");

    // Header + detected context badge
    const header = contentEl.createDiv({ cls: "cli-ai-modal-header" });
    header.createEl("h2", { text: "inCLIne — Quick Prompt" });

    const badgeText = this.buildContextBadgeText();
    header.createSpan({
      cls: this.noteContext
        ? "cli-ai-context-badge"
        : "cli-ai-context-badge cli-ai-context-badge-muted",
      text: badgeText,
    });

    // Controls row: Provider, Mode, and Target Scope (when inline)
    const controls = contentEl.createDiv({ cls: "cli-ai-prompt-controls" });

    const providerGroup = controls.createDiv({ cls: "cli-ai-control-group" });
    providerGroup.createEl("label", { text: "Provider" });
    const providerSelect = providerGroup.createEl("select", { cls: "dropdown" });
    const providers: Array<{ id: ProviderId; label: string }> = [
      { id: "agy", label: "agy (Antigravity)" },
      { id: "claude", label: "claude (Claude Code)" },
      { id: "codex", label: "codex (Codex CLI)" },
    ];
    for (const p of providers) {
      const opt = providerSelect.createEl("option", { value: p.id, text: p.label });
      if (p.id === this.providerId) opt.selected = true;
    }
    providerSelect.addEventListener("change", () => {
      this.providerId = providerSelect.value as ProviderId;
    });

    const modeGroup = controls.createDiv({ cls: "cli-ai-control-group" });
    modeGroup.createEl("label", { text: "Mode" });
    const modeSelect = modeGroup.createEl("select", { cls: "dropdown" });
    const modes: Array<{ id: QuickPromptMode; label: string }> = [
      { id: "inline", label: "Inline Edit" },
      { id: "plan", label: "Organize Plan" },
      { id: "agent", label: "Full Agent" },
    ];
    for (const m of modes) {
      const opt = modeSelect.createEl("option", { value: m.id, text: m.label });
      if (m.id === "inline" && !this.activeView) {
        opt.disabled = true;
      }
      if (m.id === this.selectedMode) opt.selected = true;
    }

    const scopeGroup = controls.createDiv({ cls: "cli-ai-control-group" });
    scopeGroup.createEl("label", { text: "Target" });
    const scopeSelect = scopeGroup.createEl("select", { cls: "dropdown" });
    const scopes: Array<{ id: "selection" | "cursor" | "note"; label: string }> = [
      { id: "selection", label: "Selection / Paragraph" },
      { id: "cursor", label: "Insert at Cursor" },
      { id: "note", label: "Entire Note" },
    ];
    for (const s of scopes) {
      const opt = scopeSelect.createEl("option", { value: s.id, text: s.label });
      if (s.id === this.editScope) opt.selected = true;
    }
    scopeSelect.addEventListener("change", () => {
      this.editScope = scopeSelect.value as "selection" | "cursor" | "note";
    });

    const syncScopeVisibility = (): void => {
      scopeGroup.style.display = this.selectedMode === "inline" ? "" : "none";
    };
    syncScopeVisibility();

    const chipButtons: HTMLButtonElement[] = [];
    let selectedPresetTemplate: string | undefined;
    const clearActiveChips = (): void => {
      for (const btn of chipButtons) {
        btn.removeClass("is-active");
      }
    };

    modeSelect.addEventListener("change", () => {
      this.selectedMode = modeSelect.value as QuickPromptMode;
      this.selectedLabel = undefined;
      selectedPresetTemplate = undefined;
      clearActiveChips();
      syncScopeVisibility();
    });

    // Preset command chips
    if (this.settings.customCommands.length > 0) {
      const chipsWrap = contentEl.createDiv({ cls: "cli-ai-preset-chips" });

      const applyPreset = (cmd: CustomCommand, chipBtn: HTMLButtonElement): void => {
        clearActiveChips();
        chipBtn.addClass("is-active");

        this.instruction = cmd.promptTemplate;
        this.selectedLabel = cmd.name;
        selectedPresetTemplate = cmd.promptTemplate;
        textarea.value = cmd.promptTemplate;

        if (cmd.scope === "vault-plan") {
          this.selectedMode = "plan";
        } else if (this.activeView) {
          this.selectedMode = "inline";
          this.editScope = cmd.scope;
          scopeSelect.value = cmd.scope;
        } else {
          this.selectedMode = this.selectedMode === "agent" ? "agent" : "plan";
        }
        modeSelect.value = this.selectedMode;
        syncScopeVisibility();

        this.providerId = cmd.providerOverride || this.settings.defaultProvider;
        providerSelect.value = this.providerId;

        textarea.focus();
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
      };

      for (const cmd of this.settings.customCommands) {
        const chip = chipsWrap.createEl("button", {
          cls: "cli-ai-preset-chip",
          text: cmd.name,
          attr: {
            type: "button",
            title: cmd.description || cmd.promptTemplate,
          },
        });
        chipButtons.push(chip);
        chip.addEventListener("click", (evt) => {
          applyPreset(cmd, chip);
          if (evt.shiftKey) {
            this.triggerSubmit();
          }
        });
      }
    }

    // Instruction textarea
    const textarea = contentEl.createEl("textarea", {
      cls: "cli-ai-prompt-textarea",
      attr: {
        rows: "5",
        placeholder:
          "Describe what to write, rewrite, or organize… (⌘/Ctrl + Enter to run)",
      },
    });
    textarea.value = this.instruction;
    textarea.addEventListener("input", () => {
      this.instruction = textarea.value;
      if (this.selectedLabel !== undefined && textarea.value !== selectedPresetTemplate) {
        this.selectedLabel = undefined;
        selectedPresetTemplate = undefined;
        clearActiveChips();
      }
    });

    if (this.modEnterHandler) {
      this.scope.unregister(this.modEnterHandler);
    }
    this.modEnterHandler = this.scope.register(["Mod"], "Enter", (evt) => {
      if (evt.isComposing) {
        return;
      }
      evt.preventDefault();
      this.triggerSubmit();
      return false;
    });

    // Footer buttons
    const footer = contentEl.createDiv({ cls: "cli-ai-modal-footer" });
    footer.createSpan({
      cls: "cli-ai-muted cli-ai-hotkey-hint",
      text: "⌘/Ctrl + Enter to run",
    });

    const btnGroup = footer.createDiv({ cls: "cli-ai-modal-footer-buttons" });
    const cancelBtn = btnGroup.createEl("button", {
      text: "Cancel",
      attr: { type: "button" },
    });
    cancelBtn.addEventListener("click", () => this.close());

    const runBtn = btnGroup.createEl("button", {
      text: "Run",
      cls: "mod-cta",
      attr: { type: "button" },
    });
    runBtn.addEventListener("click", () => this.triggerSubmit());

    if (this.focusTimer !== null) {
      window.clearTimeout(this.focusTimer);
    }
    this.focusTimer = window.setTimeout(() => {
      this.focusTimer = null;
      textarea.focus();
    }, 10);
  }

  private buildContextBadgeText(): string {
    if (!this.noteContext) {
      return "No active note";
    }
    const { title, selection, currentHeading } = this.noteContext;
    let base: string;
    if (selection.length > 0) {
      base = `Selection (${selection.length} chars) · ${title}`;
    } else if (currentHeading) {
      base = `Cursor under ${currentHeading} · ${title}`;
    } else {
      base = `Cursor · ${title}`;
    }
    if (
      this.activeView &&
      typeof this.activeView.getMode === "function" &&
      this.activeView.getMode() === "preview"
    ) {
      return `${base} · Reading View — will switch to Live Preview`;
    }
    return base;
  }

  private triggerSubmit(): void {
    const trimmed = this.instruction.trim();
    if (!trimmed) {
      new Notice("Please enter an instruction or pick a preset.");
      return;
    }
    if (this.selectedMode === "inline" && !this.activeView) {
      new Notice("Inline Edit requires an active Markdown note. Switch mode to Organize Plan or Full Agent.");
      return;
    }

    const payload: QuickPromptResult = {
      instruction: trimmed,
      providerId: this.providerId,
      mode: this.selectedMode,
      editScope: this.editScope,
      label: this.selectedLabel,
    };

    this.close();
    void this.onSubmit(payload);
  }

  onClose(): void {
    if (this.focusTimer !== null) {
      window.clearTimeout(this.focusTimer);
      this.focusTimer = null;
    }
    if (this.modEnterHandler) {
      this.scope.unregister(this.modEnterHandler);
      this.modEnterHandler = null;
    }
    this.contentEl.empty();
  }
}

export interface RetryFeedbackModalOptions {
  hunkLabel?: string;
  onSubmit: (feedback: string) => void | Promise<void>;
}

export class RetryFeedbackModal extends Modal {
  private readonly hunkLabel?: string;
  private readonly onSubmit: (feedback: string) => void | Promise<void>;
  private feedback = "";
  private focusTimer: number | null = null;

  constructor(app: App, options: RetryFeedbackModalOptions) {
    super(app);
    this.hunkLabel = options.hunkLabel;
    this.onSubmit = options.onSubmit;
  }

  onOpen(): void {
    const { contentEl, modalEl } = this;
    contentEl.empty();
    modalEl.addClass("cli-ai-retry-modal");

    contentEl.createEl("h3", {
      text: this.hunkLabel ? `Retry: ${this.hunkLabel}` : "Retry AI Change",
    });

    contentEl.createEl("p", {
      cls: "cli-ai-muted",
      text: "What should change? (e.g. shorter, more casual, keep bullet list)",
    });

    const textarea = contentEl.createEl("textarea", {
      cls: "cli-ai-prompt-textarea",
      attr: {
        rows: "3",
        placeholder: "e.g. Make it half as long and keep the original wikilinks…",
      },
    });
    textarea.addEventListener("input", () => {
      this.feedback = textarea.value;
    });
    textarea.addEventListener("keydown", (evt) => {
      if (evt.isComposing) {
        return;
      }
      if (evt.key === "Enter" && !evt.shiftKey) {
        evt.preventDefault();
        this.submit();
      }
    });

    const footer = contentEl.createDiv({ cls: "cli-ai-modal-footer" });
    footer.createSpan({
      cls: "cli-ai-muted cli-ai-hotkey-hint",
      text: "Enter to regenerate",
    });

    const btnGroup = footer.createDiv({ cls: "cli-ai-modal-footer-buttons" });
    const cancelBtn = btnGroup.createEl("button", {
      text: "Cancel",
      attr: { type: "button" },
    });
    cancelBtn.addEventListener("click", () => this.close());

    const retryBtn = btnGroup.createEl("button", {
      text: "Regenerate",
      cls: "mod-cta",
      attr: { type: "button" },
    });
    retryBtn.addEventListener("click", () => this.submit());

    if (this.focusTimer !== null) {
      window.clearTimeout(this.focusTimer);
    }
    this.focusTimer = window.setTimeout(() => {
      this.focusTimer = null;
      textarea.focus();
    }, 10);
  }

  private submit(): void {
    const trimmed = this.feedback.trim();
    if (!trimmed) {
      new Notice("Please describe what should change.");
      return;
    }
    this.close();
    void this.onSubmit(trimmed);
  }

  onClose(): void {
    if (this.focusTimer !== null) {
      window.clearTimeout(this.focusTimer);
      this.focusTimer = null;
    }
    this.contentEl.empty();
  }
}
