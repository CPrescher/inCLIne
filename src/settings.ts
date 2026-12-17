import { App, Modal, Notice, Plugin, PluginSettingTab, Setting } from "obsidian";
import {
  AgyEffort,
  CliDetectionResult,
  CommandScope,
  CustomCommand,
  LocalCliSettings,
  ModelOption,
  ProviderId,
} from "./types";
import { DEFAULT_AGY_MODELS } from "./cli/agy-provider";

export const BUILT_IN_COMMANDS: CustomCommand[] = [
  {
    id: "write-next-section",
    name: "Write next section",
    description: "Continue writing the next paragraph or section from the cursor.",
    promptTemplate:
      "Continue writing naturally from the cursor position. Match the note's tone, formatting, heading structure, and voice. Write the next coherent section or paragraph.",
    scope: "cursor",
    builtIn: true,
  },
  {
    id: "rewrite-selection",
    name: "Rewrite selection",
    description: "Improve clarity, flow, and readability while preserving meaning.",
    promptTemplate:
      "Rewrite the selected text so it is clearer, sharper, and flows better while preserving all factual details, links, and formatting.",
    scope: "selection",
    builtIn: true,
  },
  {
    id: "make-concise",
    name: "Make concise",
    description: "Tighten the selected text without losing key points.",
    promptTemplate:
      "Make the selected text significantly more concise and direct while keeping every important idea and any Obsidian [[wikilinks]].",
    scope: "selection",
    builtIn: true,
  },
  {
    id: "expand-bullets",
    name: "Expand bullet points into prose",
    description: "Turn rough notes or bullet points into structured Markdown.",
    promptTemplate:
      "Expand these rough bullet points or notes into well-structured, thoughtful prose with clear headings if appropriate.",
    scope: "selection",
    builtIn: true,
  },
  {
    id: "summarize-note",
    name: "Summarize note at cursor",
    description: "Insert a concise TL;DR summary of the current note.",
    promptTemplate:
      "Write a concise TL;DR summary (3-5 bullet points) capturing the key takeaways and open questions from the note.",
    scope: "cursor",
    builtIn: true,
  },
  {
    id: "organize-thoughts",
    name: "Organize thoughts & split/move notes",
    description:
      "Analyze this note against the vault and propose a reviewable plan to clean up, extract sections, link notes, or move files.",
    promptTemplate:
      "Review this note and the vault structure. Organize scattered thoughts cleanly: extract distinct topics into dedicated notes (or append them to existing relevant notes), add appropriate frontmatter/tags, suggest moves if this note belongs in another folder, and leave clean [[wikilinks]] where sections are extracted.",
    scope: "vault-plan",
    builtIn: true,
  },
];

export const DEFAULT_SETTINGS: LocalCliSettings = {
  defaultProvider: "agy",
  providers: {
    agy: {
      binaryPath: "",
      model: "",
      inlineModel: "gemini-4-hydrogen-low",
      extraArgs: "",
      effort: "",
      autoApproveAgent: false,
    },
    claude: {
      binaryPath: "",
      model: "",
      extraArgs: "",
      autoApproveAgent: false,
    },
    codex: {
      binaryPath: "",
      model: "",
      extraArgs: "",
      autoApproveAgent: false,
    },
  },
  showTrackChanges: true,
  trackAgentChanges: true,
  keepAgyWarm: true,
  includeVaultInstructions: true,
  maxContextChars: 12000,
  timeoutSeconds: 180,
  customCommands: BUILT_IN_COMMANDS.map((c) => ({ ...c })),
};

export function mergeSettings(saved: Partial<LocalCliSettings> | null | undefined): LocalCliSettings {
  const s = saved ?? {};
  const mergedCommands = Array.isArray(s.customCommands)
    ? s.customCommands.map((c) => ({ ...c }))
    : BUILT_IN_COMMANDS.map((c) => ({ ...c }));

  const savedAgy = s.providers?.agy;
  return {
    defaultProvider: s.defaultProvider ?? DEFAULT_SETTINGS.defaultProvider,
    providers: {
      agy: {
        ...DEFAULT_SETTINGS.providers.agy,
        ...(savedAgy ?? {}),
        inlineModel:
          savedAgy?.inlineModel !== undefined
            ? savedAgy.inlineModel
            : DEFAULT_SETTINGS.providers.agy.inlineModel,
      },
      claude: { ...DEFAULT_SETTINGS.providers.claude, ...(s.providers?.claude ?? {}) },
      codex: { ...DEFAULT_SETTINGS.providers.codex, ...(s.providers?.codex ?? {}) },
    },
    showTrackChanges: s.showTrackChanges ?? DEFAULT_SETTINGS.showTrackChanges,
    trackAgentChanges: s.trackAgentChanges ?? DEFAULT_SETTINGS.trackAgentChanges,
    keepAgyWarm: s.keepAgyWarm ?? DEFAULT_SETTINGS.keepAgyWarm,
    includeVaultInstructions:
      s.includeVaultInstructions ?? DEFAULT_SETTINGS.includeVaultInstructions,
    maxContextChars: s.maxContextChars ?? DEFAULT_SETTINGS.maxContextChars,
    timeoutSeconds: s.timeoutSeconds ?? DEFAULT_SETTINGS.timeoutSeconds,
    customCommands: mergedCommands,
  };
}

export interface SettingsHostPlugin extends Plugin {
  settings: LocalCliSettings;
  saveSettings(): Promise<void>;
  detectAllProviders(): Promise<CliDetectionResult[]>;
  fetchAgyModels(): Promise<ModelOption[]>;
  syncCustomCommands(): void;
}

export class LocalCliSettingTab extends PluginSettingTab {
  plugin: SettingsHostPlugin;
  private detectionResults: CliDetectionResult[] = [];
  private showCustomAgyModelInput = false;
  private saveDebounceTimer: number | null = null;
  private hasPendingDebouncedSave = false;

  constructor(app: App, plugin: SettingsHostPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  hide(): void {
    this.showCustomAgyModelInput = false;
    this.flushDebouncedSave();
  }

  private scheduleDebouncedSave(delayMs = 450): void {
    this.hasPendingDebouncedSave = true;
    if (this.saveDebounceTimer !== null) {
      window.clearTimeout(this.saveDebounceTimer);
    }
    this.saveDebounceTimer = window.setTimeout(() => {
      this.saveDebounceTimer = null;
      this.hasPendingDebouncedSave = false;
      void this.plugin.saveSettings();
    }, delayMs);
  }

  private flushDebouncedSave(): void {
    if (this.saveDebounceTimer !== null) {
      window.clearTimeout(this.saveDebounceTimer);
      this.saveDebounceTimer = null;
    }
    if (this.hasPendingDebouncedSave) {
      this.hasPendingDebouncedSave = false;
      void this.plugin.saveSettings();
    }
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("cli-ai-settings");

    containerEl.createEl("h2", { text: "inCLIne" });

    // --- Installed CLI Detection ---
    const detectSection = containerEl.createDiv({ cls: "cli-ai-detect-box" });
    const detectHeader = detectSection.createDiv({ cls: "cli-ai-detect-header" });
    detectHeader.createEl("h3", { text: "Local CLI Detection" });

    const detectBtn = detectHeader.createEl("button", {
      text: "Detect Installed CLIs",
      cls: "mod-cta",
    });

    const resultsEl = detectSection.createDiv({ cls: "cli-ai-detect-results" });
    this.renderDetectionResults(resultsEl);

    detectBtn.addEventListener("click", async () => {
      detectBtn.disabled = true;
      detectBtn.setText("Detecting…");
      try {
        this.detectionResults = await this.plugin.detectAllProviders();
        if (!this.containerEl.isConnected) return;
        this.renderDetectionResults(resultsEl);
      } finally {
        if (this.containerEl.isConnected) {
          detectBtn.disabled = false;
          detectBtn.setText("Detect Installed CLIs");
        }
      }
    });

    // --- General Settings ---
    containerEl.createEl("h3", { text: "General" });

    new Setting(containerEl)
      .setName("Default CLI provider")
      .setDesc("Which local coding agent CLI to use by default for commands and chat.")
      .addDropdown((dd) => {
        dd.addOption("agy", "Antigravity CLI (agy)")
          .addOption("claude", "Claude Code (claude)")
          .addOption("codex", "Codex CLI (codex)")
          .setValue(this.plugin.settings.defaultProvider)
          .onChange(async (value) => {
            this.plugin.settings.defaultProvider = value as ProviderId;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("Show inline Track Changes")
      .setDesc(
        "Apply AI edits directly in the editor as Live Editable Track Changes with red/green highlights and Keep / Revert / Retry controls."
      )
      .addToggle((t) =>
        t.setValue(this.plugin.settings.showTrackChanges).onChange(async (val) => {
          this.plugin.settings.showTrackChanges = val;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Track Changes for Full Agent Mode")
      .setDesc(
        "Snapshot vault Markdown files before running Full Agent Mode so every CLI edit can be reviewed and reverted hunk-by-hunk."
      )
      .addToggle((t) =>
        t.setValue(this.plugin.settings.trackAgentChanges).onChange(async (val) => {
          this.plugin.settings.trackAgentChanges = val;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Include vault instructions file")
      .setDesc("Automatically include AGENTS.md or CLAUDE.md from your vault root when present.")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.includeVaultInstructions).onChange(async (val) => {
          this.plugin.settings.includeVaultInstructions = val;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Max surrounding note context (characters)")
      .setDesc("Maximum characters of surrounding note context sent for inline writing commands.")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.maxContextChars))
          .onChange(async (val) => {
            const parsed = Number.parseInt(val, 10);
            if (!Number.isNaN(parsed) && parsed >= 500) {
              this.plugin.settings.maxContextChars = parsed;
              await this.plugin.saveSettings();
            }
          })
      );

    new Setting(containerEl)
      .setName("CLI timeout (seconds)")
      .setDesc("Maximum wait time for a single CLI invocation before aborting.")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.timeoutSeconds))
          .onChange(async (val) => {
            const parsed = Number.parseInt(val, 10);
            if (!Number.isNaN(parsed) && parsed >= 10) {
              this.plugin.settings.timeoutSeconds = parsed;
              await this.plugin.saveSettings();
            }
          })
      );

    // --- Provider-Specific Settings ---
    containerEl.createEl("h3", { text: "CLI Providers" });
    this.renderProviderSection(containerEl, "agy", "Antigravity CLI (agy)");
    this.renderProviderSection(containerEl, "claude", "Claude Code (claude)");
    this.renderProviderSection(containerEl, "codex", "Codex CLI (codex)");

    // --- Custom Commands ---
    containerEl.createEl("h3", { text: "Commands & Prompt Templates" });
    const cmdDesc = containerEl.createEl("p", {
      cls: "setting-item-description",
      text: "Every command below is registered in Obsidian's Command Palette (assignable to hotkeys) and shown in Quick Prompt. Reload or save edits to refresh commands.",
    });
    cmdDesc.style.marginTop = "0";

    const addBtnRow = containerEl.createDiv({ cls: "cli-ai-settings-btn-row" });
    const addCmdBtn = addBtnRow.createEl("button", { text: "+ Add Custom Command", cls: "mod-cta" });
    addCmdBtn.addEventListener("click", () => {
      new CustomCommandModal(this.app, null, async (cmd) => {
        this.plugin.settings.customCommands.push(cmd);
        await this.plugin.saveSettings();
        this.plugin.syncCustomCommands();
        this.display();
      }).open();
    });

    const resetBtn = addBtnRow.createEl("button", { text: "Restore Built-in Defaults" });
    resetBtn.addEventListener("click", async () => {
      const existingIds = new Set(this.plugin.settings.customCommands.map((c) => c.id));
      for (const builtIn of BUILT_IN_COMMANDS) {
        if (!existingIds.has(builtIn.id)) {
          this.plugin.settings.customCommands.push({ ...builtIn });
        }
      }
      await this.plugin.saveSettings();
      this.plugin.syncCustomCommands();
      new Notice("Built-in commands restored.");
      this.display();
    });

    for (const cmd of this.plugin.settings.customCommands) {
      new Setting(containerEl)
        .setName(cmd.name)
        .setDesc(`[${cmd.scope}] ${cmd.description || cmd.promptTemplate.slice(0, 90)}`)
        .addButton((btn) =>
          btn.setButtonText("Edit").onClick(() => {
            new CustomCommandModal(this.app, cmd, async (updated) => {
              const idx = this.plugin.settings.customCommands.findIndex((c) => c.id === cmd.id);
              if (idx >= 0) {
                this.plugin.settings.customCommands[idx] = updated;
                await this.plugin.saveSettings();
                this.plugin.syncCustomCommands();
                this.display();
              }
            }).open();
          })
        )
        .addButton((btn) =>
          btn
            .setButtonText("Delete")
            .setWarning()
            .onClick(async () => {
              this.plugin.settings.customCommands = this.plugin.settings.customCommands.filter(
                (c) => c.id !== cmd.id
              );
              await this.plugin.saveSettings();
              this.plugin.syncCustomCommands();
              this.display();
            })
        );
    }
  }

  private renderDetectionResults(container: HTMLElement): void {
    container.empty();
    if (this.detectionResults.length === 0) {
      container.createEl("div", {
        cls: "cli-ai-muted",
        text: "Click 'Detect Installed CLIs' to verify paths for agy, claude, and codex.",
      });
      return;
    }

    for (const res of this.detectionResults) {
      const row = container.createDiv({ cls: "cli-ai-detect-row" });
      const badge = row.createSpan({
        cls: res.found ? "cli-ai-badge-ok" : "cli-ai-badge-err",
        text: res.found ? "Found" : "Not found",
      });
      badge.style.marginRight = "8px";
      row.createSpan({ cls: "cli-ai-detect-name", text: res.displayName });
      if (res.found) {
        row.createSpan({
          cls: "cli-ai-detect-path",
          text: ` — ${res.binaryPath}${res.version ? ` (${res.version})` : ""}`,
        });
      } else if (res.error) {
        row.createSpan({ cls: "cli-ai-muted", text: ` — ${res.error}` });
      }
    }
  }

  private renderProviderSection(containerEl: HTMLElement, id: ProviderId, title: string): void {
    const cfg = this.plugin.settings.providers[id];
    containerEl.createEl("h4", { text: title });

    new Setting(containerEl)
      .setName("Binary path override")
      .setDesc(`Leave blank to auto-detect '${id}' from your shell PATH.`)
      .addText((text) =>
        text
          .setPlaceholder(`/opt/homebrew/bin/${id} or ~/.local/bin/${id}`)
          .setValue(cfg.binaryPath)
          .onChange((val) => {
            cfg.binaryPath = val.trim();
            this.scheduleDebouncedSave();
          })
      );

    if (id === "agy") {
      const models =
        cfg.cachedModels && cfg.cachedModels.length > 0 ? cfg.cachedModels : DEFAULT_AGY_MODELS;
      const knownIds = new Set(models.map((m) => m.id));
      const isCustom =
        this.showCustomAgyModelInput || (cfg.model.trim().length > 0 && !knownIds.has(cfg.model));

      new Setting(containerEl)
        .setName("Model")
        .setDesc(
          "Choose which Antigravity model to use (e.g. Gemini 4 Neon, Carbon, Hydrogen, Orchestrator). Click Refresh to query 'agy models'."
        )
        .addDropdown((dd) => {
          dd.addOption("", "CLI default");
          for (const m of models) {
            dd.addOption(m.id, `${m.label} (${m.id})`);
          }
          dd.addOption("__custom__", "Custom model ID…");
          dd.setValue(isCustom ? "__custom__" : cfg.model);
          dd.onChange(async (val) => {
            if (val === "__custom__") {
              this.showCustomAgyModelInput = true;
              this.display();
              return;
            }
            this.showCustomAgyModelInput = false;
            cfg.model = val;
            await this.plugin.saveSettings();
            this.display();
          });
        })
        .addButton((btn) =>
          btn.setButtonText("Refresh").onClick(async () => {
            btn.setDisabled(true);
            btn.setButtonText("Refreshing…");
            try {
              const fetched = await this.plugin.fetchAgyModels();
              if (fetched.length === 0) {
                new Notice(
                  "No models returned from agy; keeping existing model list.",
                  6000
                );
              } else {
                new Notice(`Loaded ${fetched.length} models from agy.`);
              }
              if (!this.containerEl.isConnected) return;
              this.display();
            } catch (err) {
              new Notice(
                `Failed to load agy models: ${err instanceof Error ? err.message : String(err)}`
              );
              if (!this.containerEl.isConnected) return;
              btn.setDisabled(false);
              btn.setButtonText("Refresh");
            }
          })
        );

      if (isCustom) {
        new Setting(containerEl)
          .setName("Custom model ID")
          .setDesc("Exact model identifier passed via --model.")
          .addText((text) =>
            text
              .setPlaceholder("e.g. gemini-4-neon-high")
              .setValue(cfg.model)
              .onChange((val) => {
                cfg.model = val.trim();
                this.scheduleDebouncedSave();
              })
          );
      }

      new Setting(containerEl)
        .setName("Inline edit model (optional)")
        .setDesc(
          "Optional faster model used only for inline edits (Rewrite, Write next section). For example: Gemini 4 Hydrogen (Low)."
        )
        .addDropdown((dd) => {
          dd.addOption("", "Same as main model");
          for (const m of models) {
            dd.addOption(m.id, `${m.label} (${m.id})`);
          }
          if (cfg.inlineModel && !knownIds.has(cfg.inlineModel)) {
            dd.addOption(cfg.inlineModel, cfg.inlineModel);
          }
          dd.setValue(cfg.inlineModel ?? "");
          dd.onChange(async (val) => {
            cfg.inlineModel = val;
            await this.plugin.saveSettings();
          });
        });

      new Setting(containerEl)
        .setName("Reasoning effort")
        .setDesc(
          "Only needed for models that accept --effort separately (most agy models already include effort in their model name like -low or -high)."
        )
        .addDropdown((dd) =>
          dd
            .addOption("", "CLI default")
            .addOption("low", "Low")
            .addOption("medium", "Medium")
            .addOption("high", "High")
            .addOption("xhigh", "Extra High")
            .setValue(cfg.effort ?? "")
            .onChange(async (val) => {
              cfg.effort = val as AgyEffort;
              await this.plugin.saveSettings();
            })
        );

      new Setting(containerEl)
        .setName("Keep warm background worker for fast inline edits")
        .setDesc(
          "Keeps a lightweight background 'agy' worker alive for inline rewrites/continuations so edits don't pay a 4–8s cold startup each time (automatically recycles after 12 turns)."
        )
        .addToggle((t) =>
          t.setValue(this.plugin.settings.keepAgyWarm).onChange(async (val) => {
            this.plugin.settings.keepAgyWarm = val;
            await this.plugin.saveSettings();
          })
        );
    } else {
      new Setting(containerEl)
        .setName("Model override")
        .setDesc("Optional model name passed via --model / -m. Leave blank to use the CLI default.")
        .addText((text) =>
          text
            .setPlaceholder("CLI default")
            .setValue(cfg.model)
            .onChange((val) => {
              cfg.model = val.trim();
              this.scheduleDebouncedSave();
            })
        );
    }

    new Setting(containerEl)
      .setName("Extra CLI arguments")
      .setDesc("Optional space-separated flags appended to invocations.")
      .addText((text) =>
        text
          .setPlaceholder("e.g. --profile writing")
          .setValue(cfg.extraArgs)
          .onChange((val) => {
            cfg.extraArgs = val;
            this.scheduleDebouncedSave();
          })
      );

    new Setting(containerEl)
      .setName("Auto-approve writes in Full Agent Mode")
      .setDesc(
        "Allows the CLI to edit vault files non-interactively when you explicitly run in Full Agent Mode (snapshots still protect your vault)."
      )
      .addToggle((t) =>
        t.setValue(Boolean(cfg.autoApproveAgent)).onChange(async (val) => {
          cfg.autoApproveAgent = val;
          await this.plugin.saveSettings();
        })
      );
  }
}

class CustomCommandModal extends Modal {
  private existing: CustomCommand | null;
  private onSave: (cmd: CustomCommand) => Promise<void>;

  private name: string;
  private description: string;
  private commandScope: CommandScope;
  private providerOverride: ProviderId | "";
  private promptTemplate: string;

  constructor(app: App, existing: CustomCommand | null, onSave: (cmd: CustomCommand) => Promise<void>) {
    super(app);
    this.existing = existing;
    this.onSave = onSave;
    this.name = existing?.name ?? "";
    this.description = existing?.description ?? "";
    this.commandScope = existing?.scope ?? "selection";
    this.providerOverride = existing?.providerOverride ?? "";
    this.promptTemplate = existing?.promptTemplate ?? "";
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", {
      text: this.existing ? "Edit Command" : "New Custom Command",
    });

    new Setting(contentEl).setName("Command name").addText((t) =>
      t
        .setPlaceholder("e.g. Turn into action items")
        .setValue(this.name)
        .onChange((v) => (this.name = v))
    );

    new Setting(contentEl).setName("Short description").addText((t) =>
      t
        .setPlaceholder("Shown in Quick Prompt & settings")
        .setValue(this.description)
        .onChange((v) => (this.description = v))
    );

    new Setting(contentEl)
      .setName("Scope")
      .setDesc("Where this command operates and whether it proposes inline edits or a vault plan.")
      .addDropdown((dd) =>
        dd
          .addOption("selection", "Selected text (rewrite / transform)")
          .addOption("cursor", "Cursor position (insert / continue)")
          .addOption("note", "Entire active note (rewrite / reorganize)")
          .addOption("vault-plan", "Vault organization plan (move / split / link)")
          .setValue(this.commandScope)
          .onChange((v) => (this.commandScope = v as CommandScope))
      );

    new Setting(contentEl)
      .setName("Provider override")
      .setDesc("Optional: always run this command with a specific CLI.")
      .addDropdown((dd) =>
        dd
          .addOption("", "Use default provider")
          .addOption("agy", "agy")
          .addOption("claude", "claude")
          .addOption("codex", "codex")
          .setValue(this.providerOverride)
          .onChange((v) => (this.providerOverride = v as ProviderId | ""))
      );

    new Setting(contentEl)
      .setName("Prompt instructions")
      .setDesc(
        "Instructions sent to the CLI. Optional placeholders: {{selection}}, {{note_title}}, {{heading}}."
      )
      .addTextArea((ta) => {
        ta.setPlaceholder("Describe how the AI should write, rewrite, or organize...")
          .setValue(this.promptTemplate)
          .onChange((v) => (this.promptTemplate = v));
        ta.inputEl.rows = 6;
        ta.inputEl.style.width = "100%";
      });

    const footer = contentEl.createDiv({ cls: "cli-ai-modal-footer" });
    const cancelBtn = footer.createEl("button", { text: "Cancel" });
    cancelBtn.addEventListener("click", () => this.close());

    const saveBtn = footer.createEl("button", { text: "Save Command", cls: "mod-cta" });
    saveBtn.addEventListener("click", async () => {
      if (saveBtn.disabled) {
        return;
      }
      if (!this.name.trim() || !this.promptTemplate.trim()) {
        new Notice("Command name and prompt instructions are required.");
        return;
      }
      const slug =
        this.existing?.id ??
        `custom-${this.name
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "")}-${Date.now().toString(36).slice(-4)}`;
      saveBtn.disabled = true;
      saveBtn.setText("Saving…");
      try {
        await this.onSave({
          id: slug,
          name: this.name.trim(),
          description: this.description.trim(),
          scope: this.commandScope,
          providerOverride: this.providerOverride,
          promptTemplate: this.promptTemplate.trim(),
          builtIn: this.existing?.builtIn,
        });
        this.close();
      } catch (err) {
        console.error("[inCLIne] Failed to save custom command:", err);
        new Notice(
          `Failed to save command: ${err instanceof Error ? err.message : String(err)}`
        );
        saveBtn.disabled = false;
        saveBtn.setText("Save Command");
      }
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
