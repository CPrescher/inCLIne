import { App, Modal, Notice, setIcon } from "obsidian";
import type { VaultActionPlan, VaultOperation } from "../types";
import { formatOperationSummary } from "../vault/action-plan-schema";

function formatOperationPreview(op: VaultOperation): string {
  switch (op.type) {
    case "move_note":
      return `Move:\n  From: ${op.fromPath}\n  To:   ${op.toPath}`;
    case "create_note":
      return op.content;
    case "extract_section": {
      const parts: string[] = [];
      parts.push(`--- Remove from ${op.sourcePath} ---\n${op.sectionExcerpt}`);
      parts.push(
        `Replace in source with [[wikilink]]: ${op.replaceWithLink ? "Yes" : "No"}`
      );
      parts.push(
        `--- Insert into ${op.targetPath}${op.targetHeading ? ` (${op.targetHeading})` : ""} ---\n${op.newTargetContent}`
      );
      return parts.join("\n\n");
    }
    case "append_to_note":
      return `${op.heading ? `Under heading: ${op.heading}\n\n` : ""}${op.content}`;
    case "update_frontmatter": {
      const lines: string[] = [];
      if (op.set && Object.keys(op.set).length > 0) {
        lines.push("Set properties:");
        lines.push(JSON.stringify(op.set, null, 2));
      }
      if (op.remove && op.remove.length > 0) {
        lines.push(`Remove properties: ${op.remove.join(", ")}`);
      }
      return lines.join("\n");
    }
    case "edit_note":
      return op.updatedContent;
  }
}

export class PlanReviewModal extends Modal {
  private readonly plan: VaultActionPlan;
  private readonly onApply: (selectedIndices: number[]) => void | Promise<void>;
  private readonly selected = new Set<number>();
  private isApplying = false;

  constructor(
    app: App,
    plan: VaultActionPlan,
    onApply: (selectedIndices: number[]) => void | Promise<void>
  ) {
    super(app);
    this.plan = plan;
    this.onApply = onApply;
    for (let i = 0; i < plan.operations.length; i++) {
      this.selected.add(i);
    }
  }

  onOpen(): void {
    const { contentEl, modalEl } = this;
    contentEl.empty();
    modalEl.addClass("cli-ai-plan-modal");

    contentEl.createEl("h2", { text: "Review Vault Action Plan" });

    // Summary box
    const summaryEl = contentEl.createDiv({ cls: "cli-ai-plan-summary" });
    summaryEl.createEl("p", { text: this.plan.summary });

    if (this.plan.operations.length === 0) {
      contentEl.createDiv({
        cls: "cli-ai-empty-state",
        text: "No file operations were proposed by this plan.",
      });
      const footer = contentEl.createDiv({ cls: "cli-ai-modal-footer" });
      const closeBtn = footer.createEl("button", {
        text: "Close",
        cls: "mod-cta",
        attr: { type: "button" },
      });
      closeBtn.addEventListener("click", () => this.close());
      return;
    }

    // Toolbar: Select All / None + counter
    const toolbar = contentEl.createDiv({ cls: "cli-ai-plan-toolbar" });
    const countLabel = toolbar.createSpan({ cls: "cli-ai-muted" });
    const toggleAllBtn = toolbar.createEl("button", {
      cls: "cli-ai-btn-subtle",
      attr: { type: "button" },
    });

    const listEl = contentEl.createDiv({ cls: "cli-ai-plan-list" });
    const checkboxes: HTMLInputElement[] = [];

    const footer = contentEl.createDiv({ cls: "cli-ai-modal-footer" });
    const btnGroup = footer.createDiv({ cls: "cli-ai-modal-footer-buttons" });
    const cancelBtn = btnGroup.createEl("button", {
      text: "Cancel",
      attr: { type: "button" },
    });
    cancelBtn.addEventListener("click", () => {
      if (!this.isApplying) {
        this.close();
      }
    });

    const applyBtn = btnGroup.createEl("button", {
      cls: "mod-cta",
      attr: { type: "button" },
    });

    const updateSelectionUI = (): void => {
      const count = this.selected.size;
      const total = this.plan.operations.length;
      countLabel.setText(`${count} of ${total} operations selected`);
      toggleAllBtn.setText(count === total ? "Select None" : "Select All");
      toggleAllBtn.disabled = this.isApplying;
      cancelBtn.disabled = this.isApplying;
      for (const cb of checkboxes) {
        cb.disabled = this.isApplying;
      }
      if (this.isApplying) {
        applyBtn.setText("Applying…");
        applyBtn.disabled = true;
      } else {
        applyBtn.setText(`Apply Selected (${count})`);
        applyBtn.disabled = count === 0;
      }
    };

    toggleAllBtn.addEventListener("click", () => {
      if (this.isApplying) {
        return;
      }
      const selectAll = this.selected.size < this.plan.operations.length;
      this.selected.clear();
      checkboxes.forEach((cb, idx) => {
        cb.checked = selectAll;
        if (selectAll) {
          this.selected.add(idx);
        }
      });
      updateSelectionUI();
    });

    this.plan.operations.forEach((op, idx) => {
      const formatted = formatOperationSummary(op);
      const row = listEl.createDiv({ cls: "cli-ai-plan-item" });

      const topRow = row.createDiv({ cls: "cli-ai-plan-item-header" });
      const checkbox = topRow.createEl("input", {
        type: "checkbox",
        cls: "cli-ai-plan-checkbox",
      });
      checkbox.checked = this.selected.has(idx);
      checkboxes.push(checkbox);

      checkbox.addEventListener("change", () => {
        if (this.isApplying) {
          checkbox.checked = this.selected.has(idx);
          return;
        }
        if (checkbox.checked) {
          this.selected.add(idx);
        } else {
          this.selected.delete(idx);
        }
        updateSelectionUI();
      });

      const iconEl = topRow.createSpan({ cls: "cli-ai-plan-icon" });
      setIcon(iconEl, formatted.icon);

      const meta = topRow.createDiv({ cls: "cli-ai-plan-meta" });
      const titleLine = meta.createDiv({ cls: "cli-ai-plan-title-line" });
      titleLine.createSpan({ cls: "cli-ai-plan-title", text: formatted.title });
      titleLine.createSpan({ cls: "cli-ai-plan-detail", text: formatted.detail });

      if (op.reason) {
        meta.createDiv({ cls: "cli-ai-plan-reason", text: op.reason });
      }

      const previewText = formatOperationPreview(op);
      if (previewText) {
        const details = row.createEl("details", { cls: "cli-ai-plan-details" });
        details.createEl("summary", { text: "Preview details" });
        const pre = details.createEl("pre", { cls: "cli-ai-plan-preview-code" });
        pre.textContent = previewText;
      }
    });

    updateSelectionUI();

    applyBtn.addEventListener("click", async () => {
      if (this.isApplying) {
        return;
      }
      const indices = Array.from(this.selected).sort((a, b) => a - b);
      if (indices.length === 0) {
        return;
      }
      this.isApplying = true;
      updateSelectionUI();
      try {
        await this.onApply(indices);
        this.close();
      } catch (err) {
        console.error("[inCLIne] Failed to apply vault action plan:", err);
        const message = err instanceof Error ? err.message : String(err);
        new Notice(`Failed to apply plan: ${message}`, 8000);
        this.isApplying = false;
        updateSelectionUI();
      }
    });
  }

  onClose(): void {
    this.isApplying = false;
    this.contentEl.empty();
  }
}
