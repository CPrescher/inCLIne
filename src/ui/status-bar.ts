import type { ProviderId } from "../types";
import type { RunningStatus } from "../editor/inline-actions";

export interface StatusBarOptions {
  getProvider: () => ProviderId;
  onCancelRun: () => void;
  onOpenChanges: () => void;
  onOpenQuickPrompt: () => void;
}

export class StatusBarController {
  private readonly rootEl: HTMLElement;
  private readonly options: StatusBarOptions;
  private readonly statusBtn: HTMLSpanElement;
  private readonly changesBadge: HTMLSpanElement;

  private runningStatus: RunningStatus = { running: false };
  private pendingCount = 0;

  constructor(statusBarEl: HTMLElement, options: StatusBarOptions) {
    this.rootEl = statusBarEl;
    this.options = options;
    this.rootEl.empty();
    this.rootEl.addClass("cli-ai-status-bar");

    this.statusBtn = this.rootEl.createSpan({
      cls: "cli-ai-status-item",
    });
    this.statusBtn.addEventListener("click", () => {
      if (this.runningStatus.running) {
        this.options.onCancelRun();
      } else {
        this.options.onOpenQuickPrompt();
      }
    });

    this.changesBadge = this.rootEl.createSpan({
      cls: "cli-ai-status-changes",
    });
    this.changesBadge.addEventListener("click", () => {
      this.options.onOpenChanges();
    });

    this.render();
  }

  setRunning(status: RunningStatus): void {
    this.runningStatus = { ...status };
    this.render();
  }

  setPendingCount(count: number): void {
    this.pendingCount = Math.max(0, count);
    this.render();
  }

  refresh(): void {
    this.render();
  }

  private render(): void {
    if (this.runningStatus.running) {
      const provider = this.runningStatus.providerId ?? this.options.getProvider();
      this.statusBtn.setText(`⏳ Running ${provider}… (click to cancel)`);
      this.statusBtn.addClass("is-running");
      this.statusBtn.setAttribute(
        "aria-label",
        this.runningStatus.label
          ? `${this.runningStatus.label} — click to cancel`
          : "Click to cancel active CLI operation"
      );
    } else {
      const provider = this.options.getProvider();
      this.statusBtn.setText(`CLI: ${provider}`);
      this.statusBtn.removeClass("is-running");
      this.statusBtn.setAttribute(
        "aria-label",
        "inCLIne — click to open Quick Prompt"
      );
    }

    if (this.pendingCount > 0) {
      const noun = this.pendingCount === 1 ? "change" : "changes";
      this.changesBadge.setText(`✎ ${this.pendingCount} ${noun}`);
      this.changesBadge.style.display = "";
      this.changesBadge.setAttribute(
        "aria-label",
        "Open inCLIne Track Changes Hub"
      );
    } else {
      this.changesBadge.style.display = "none";
    }
  }
}
