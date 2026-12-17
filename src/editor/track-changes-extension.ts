import {
  Annotation,
  ChangeDesc,
  Extension,
  Facet,
  Range,
  StateEffect,
  StateField,
  Text,
  Transaction,
} from "@codemirror/state";
import {
  Decoration,
  DecorationSet,
  EditorView,
  WidgetType,
} from "@codemirror/view";
import type { DiffHunk } from "../types";
import { computeWordDiffSpans } from "./diff-engine";

export interface StreamingIndicatorState {
  runId: string;
  from: number;
  to: number;
  label: string;
  provider: string;
  previewText: string;
  onCancel?: () => void;
}

export interface TrackChangesCallbacks {
  onAcceptHunk: (view: EditorView, hunk: DiffHunk) => void;
  onRejectHunk: (view: EditorView, hunk: DiffHunk) => void;
  onRetryHunk?: (view: EditorView, hunk: DiffHunk) => void;
  canRetryHunk?: (hunk: DiffHunk) => boolean;
  onHunksMapped?: (
    view: EditorView,
    mappedHunks: DiffHunk[],
    fieldFilePath: string | null
  ) => void;
}

export type SetTrackChangesPayload =
  | DiffHunk[]
  | { filePath: string | null; hunks: DiffHunk[] };

export const setTrackChangesEffect =
  StateEffect.define<SetTrackChangesPayload>();
export const setStreamingIndicatorEffect =
  StateEffect.define<StreamingIndicatorState | null>();
export const updateStreamingPreviewEffect = StateEffect.define<{
  runId: string;
  previewText: string;
}>();

const hunksShiftedAnnotation = Annotation.define<boolean>();

const trackChangesCallbacksFacet = Facet.define<
  TrackChangesCallbacks,
  TrackChangesCallbacks | null
>({
  combine: (values) =>
    values.length > 0 ? values[values.length - 1] : null,
});

interface TrackChangesFieldState {
  filePath: string | null;
  hunks: DiffHunk[];
  streaming: StreamingIndicatorState | null;
  decorations: DecorationSet;
  hunksMappedInLastTx: boolean;
}

function clampPos(pos: number, docLength: number): number {
  if (pos < 0) {
    return 0;
  }
  if (pos > docLength) {
    return docLength;
  }
  return pos;
}

function areHunksEqual(a: DiffHunk[], b: DiffHunk[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (
      left.id !== right.id ||
      left.filePath !== right.filePath ||
      left.mode !== right.mode ||
      left.from !== right.from ||
      left.to !== right.to ||
      left.originalText !== right.originalText ||
      left.newText !== right.newText ||
      left.label !== right.label
    ) {
      return false;
    }
  }
  return true;
}

function stripSingleTrailingNewline(text: string): string {
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}

function isFullDocSwapTransaction(tr: Transaction): boolean {
  if (!tr.docChanged || tr.changes.length === 0) {
    return false;
  }
  if (
    tr.isUserEvent("input") ||
    tr.isUserEvent("delete") ||
    tr.isUserEvent("undo") ||
    tr.isUserEvent("redo")
  ) {
    return false;
  }
  let coversFullDoc = false;
  tr.changes.iterChangedRanges((fromA, toA) => {
    if (fromA === 0 && toA === tr.changes.length) {
      coversFullDoc = true;
    }
  });
  return coversFullDoc;
}

function mapHunksThroughChanges(
  hunks: DiffHunk[],
  changes: ChangeDesc,
  newDocLength: number,
  newDoc?: Text,
  isUndo = false
): { mapped: DiffHunk[]; changed: boolean } {
  let changed = false;
  const mapped: DiffHunk[] = [];

  for (const hunk of hunks) {
    const safeFrom = clampPos(hunk.from, changes.length);
    const safeTo = clampPos(Math.max(safeFrom, hunk.to), changes.length);

    let nextFrom: number;
    let nextTo: number;

    if (safeFrom === safeTo) {
      const pos = clampPos(changes.mapPos(safeFrom, 1), newDocLength);
      nextFrom = pos;
      nextTo = pos;

      if (
        isUndo &&
        newDoc &&
        hunk.mode === "applied" &&
        hunk.originalText !== ""
      ) {
        const undoStart = clampPos(changes.mapPos(safeFrom, -1), newDocLength);
        const undoEnd = clampPos(changes.mapPos(safeFrom, 1), newDocLength);
        if (
          undoEnd > undoStart &&
          newDoc.sliceString(undoStart, undoEnd) === hunk.originalText
        ) {
          changed = true;
          continue;
        }
      }
    } else {
      let toAssoc: -1 | 1 = -1;
      if (hunk.mode === "applied" && newDoc) {
        changes.iterChangedRanges((fromA, toA, fromB, toB) => {
          if (toB > fromB && fromA <= safeTo && toA >= safeTo) {
            const inserted = newDoc.sliceString(fromB, toB);
            if (!inserted.startsWith("\n")) {
              toAssoc = 1;
            }
          }
        });
      }

      nextFrom = clampPos(changes.mapPos(safeFrom, 1), newDocLength);
      nextTo = clampPos(
        Math.max(nextFrom, changes.mapPos(safeTo, toAssoc)),
        newDocLength
      );

      if (isUndo && newDoc && hunk.mode === "applied") {
        const isPureInsertionReverted =
          hunk.originalText === "" && nextFrom === nextTo;
        const isTextRestored =
          newDoc.sliceString(nextFrom, nextTo) === hunk.originalText;
        if (isPureInsertionReverted || isTextRestored) {
          changed = true;
          continue;
        }
      }
    }

    if (nextFrom !== hunk.from || nextTo !== hunk.to) {
      changed = true;
      mapped.push({
        ...hunk,
        from: nextFrom,
        to: nextTo,
      });
    } else {
      mapped.push(hunk);
    }
  }

  return { mapped, changed };
}

function mapStreamingThroughChanges(
  streaming: StreamingIndicatorState | null,
  changes: ChangeDesc,
  newDocLength: number
): StreamingIndicatorState | null {
  if (!streaming) {
    return null;
  }
  const safeFrom = clampPos(streaming.from, changes.length);
  const safeTo = clampPos(Math.max(safeFrom, streaming.to), changes.length);
  const nextFrom = clampPos(changes.mapPos(safeFrom, 1), newDocLength);
  const nextTo =
    safeFrom === safeTo
      ? nextFrom
      : clampPos(
          Math.max(nextFrom, changes.mapPos(safeTo, -1)),
          newDocLength
        );
  if (nextFrom === streaming.from && nextTo === streaming.to) {
    return streaming;
  }
  return {
    ...streaming,
    from: nextFrom,
    to: nextTo,
  };
}

function isBlockHunk(
  doc: Text,
  hunk: DiffHunk,
  from: number,
  to: number
): boolean {
  if (hunk.originalText.includes("\n") || hunk.newText.includes("\n")) {
    return true;
  }

  const startLine = doc.lineAt(from);
  if (from === to) {
    return startLine.from === startLine.to;
  }

  const endLine = doc.lineAt(to);
  if (startLine.number !== endLine.number) {
    return true;
  }

  return from === startLine.from && to === endLine.to;
}

function createActionButton(
  label: string,
  className: string,
  title: string,
  onClick: () => void
): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `cli-ai-btn ${className}`;
  button.textContent = label;
  button.title = title;
  button.setAttribute("aria-label", title);

  button.addEventListener("mousedown", (event) => {
    event.preventDefault();
    event.stopPropagation();
  });

  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    onClick();
  });

  return button;
}

class StreamingIndicatorWidget extends WidgetType {
  constructor(readonly state: StreamingIndicatorState) {
    super();
  }

  eq(other: StreamingIndicatorWidget): boolean {
    return (
      this.state.runId === other.state.runId &&
      this.state.provider === other.state.provider &&
      this.state.label === other.state.label &&
      this.state.previewText === other.state.previewText
    );
  }

  updateDOM(dom: HTMLElement, _view: EditorView, from: this): boolean {
    if (
      this.state.runId !== from.state.runId ||
      this.state.provider !== from.state.provider ||
      this.state.label !== from.state.label ||
      Boolean(this.state.onCancel) !== Boolean(from.state.onCancel)
    ) {
      return false;
    }

    let preview = dom.querySelector(
      ".cli-ai-streaming-preview"
    ) as HTMLPreElement | null;
    if (this.state.previewText.trim().length > 0) {
      if (!preview) {
        preview = document.createElement("pre");
        preview.className = "cli-ai-streaming-preview";
        dom.appendChild(preview);
      }
      preview.textContent = this.state.previewText;
    } else if (preview) {
      preview.remove();
    }

    return true;
  }

  toDOM(): HTMLElement {
    const container = document.createElement("div");
    container.className = "cli-ai-streaming-widget";

    const header = document.createElement("div");
    header.className = "cli-ai-streaming-header";

    const dot = document.createElement("span");
    dot.className = "cli-ai-streaming-dot";
    dot.setAttribute("aria-hidden", "true");
    header.appendChild(dot);

    if (this.state.provider) {
      const providerBadge = document.createElement("span");
      providerBadge.className = "cli-ai-streaming-provider";
      providerBadge.textContent = this.state.provider;
      header.appendChild(providerBadge);
    }

    const labelEl = document.createElement("span");
    labelEl.className = "cli-ai-streaming-label";
    labelEl.textContent = this.state.label;
    header.appendChild(labelEl);

    if (this.state.onCancel) {
      const cancelHandler = this.state.onCancel;
      const cancelBtn = createActionButton(
        "Cancel",
        "cli-ai-btn-cancel",
        "Cancel generation",
        () => cancelHandler()
      );
      header.appendChild(cancelBtn);
    }

    container.appendChild(header);

    if (this.state.previewText.trim().length > 0) {
      const preview = document.createElement("pre");
      preview.className = "cli-ai-streaming-preview";
      preview.textContent = this.state.previewText;
      container.appendChild(preview);
    }

    return container;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

function getLiveHunk(view: EditorView, fallback: DiffHunk): DiffHunk {
  const fieldState = view.state.field(trackChangesField, false);
  const live = fieldState?.hunks.find((h) => h.id === fallback.id);
  return live ?? fallback;
}

class PreviewHunkWidget extends WidgetType {
  constructor(
    readonly hunk: DiffHunk,
    readonly isBlock: boolean,
    readonly hasRetry: boolean
  ) {
    super();
  }

  eq(other: PreviewHunkWidget): boolean {
    return (
      this.hunk.id === other.hunk.id &&
      this.hunk.mode === other.hunk.mode &&
      this.hunk.from === other.hunk.from &&
      this.hunk.to === other.hunk.to &&
      this.hunk.originalText === other.hunk.originalText &&
      this.hunk.newText === other.hunk.newText &&
      this.hunk.label === other.hunk.label &&
      this.isBlock === other.isBlock &&
      this.hasRetry === other.hasRetry
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const container = document.createElement(this.isBlock ? "div" : "span");
    container.className = `cli-ai-hunk-widget cli-ai-hunk-preview ${
      this.isBlock ? "cli-ai-hunk-block" : "cli-ai-hunk-inline"
    }`;
    container.dataset.hunkId = this.hunk.id;

    const actions = document.createElement(this.isBlock ? "div" : "span");
    actions.className = "cli-ai-hunk-actions cli-ai-hunk-pill";

    actions.appendChild(
      createActionButton("✓ Accept", "cli-ai-btn-accept", "Accept change", () => {
        const callbacks = view.state.facet(trackChangesCallbacksFacet);
        callbacks?.onAcceptHunk(view, getLiveHunk(view, this.hunk));
      })
    );

    actions.appendChild(
      createActionButton("✕ Reject", "cli-ai-btn-reject", "Reject change", () => {
        const callbacks = view.state.facet(trackChangesCallbacksFacet);
        callbacks?.onRejectHunk(view, getLiveHunk(view, this.hunk));
      })
    );

    const callbacks = view.state.facet(trackChangesCallbacksFacet);
    const liveHunk = getLiveHunk(view, this.hunk);
    const showRetry =
      this.hasRetry &&
      (callbacks?.canRetryHunk ? callbacks.canRetryHunk(liveHunk) : true);
    if (showRetry) {
      actions.appendChild(
        createActionButton(
          "↻ Retry…",
          "cli-ai-btn-retry",
          "Retry with instructions",
          () => {
            const cb = view.state.facet(trackChangesCallbacksFacet);
            cb?.onRetryHunk?.(view, getLiveHunk(view, this.hunk));
          }
        )
      );
    }

    if (this.hunk.label) {
      const labelEl = document.createElement("span");
      labelEl.className = "cli-ai-hunk-label";
      labelEl.textContent = this.hunk.label;
      actions.appendChild(labelEl);
    }

    const displayOrig = this.isBlock
      ? stripSingleTrailingNewline(this.hunk.originalText)
      : this.hunk.originalText;
    const displayNew = this.isBlock
      ? stripSingleTrailingNewline(this.hunk.newText)
      : this.hunk.newText;

    const contentEl = document.createElement(this.isBlock ? "div" : "span");
    if (this.hunk.newText.length > 0) {
      contentEl.className = this.isBlock
        ? "cli-ai-diff-add-box"
        : "cli-ai-diff-add-inline";

      if (this.hunk.originalText.length > 0) {
        const spans = computeWordDiffSpans(displayOrig, displayNew);
        for (const span of spans) {
          if (span.type === "del") {
            continue;
          }
          const spanEl = document.createElement("span");
          spanEl.className =
            span.type === "add" ? "cli-ai-word-add" : "cli-ai-word-equal";
          spanEl.textContent = span.value;
          contentEl.appendChild(spanEl);
        }
      } else {
        const spanEl = document.createElement("span");
        spanEl.className = "cli-ai-word-add";
        spanEl.textContent = displayNew;
        contentEl.appendChild(spanEl);
      }
    } else {
      contentEl.className = "cli-ai-diff-empty-note";
      contentEl.textContent = "(deletion)";
    }

    container.appendChild(contentEl);
    container.appendChild(actions);

    return container;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

class AppliedOriginalWidget extends WidgetType {
  constructor(
    readonly hunk: DiffHunk,
    readonly isBlock: boolean
  ) {
    super();
  }

  eq(other: AppliedOriginalWidget): boolean {
    return (
      this.hunk.id === other.hunk.id &&
      this.hunk.originalText === other.hunk.originalText &&
      this.hunk.newText === other.hunk.newText &&
      this.isBlock === other.isBlock
    );
  }

  toDOM(): HTMLElement {
    const removedEl = document.createElement(this.isBlock ? "div" : "span");
    removedEl.className = this.isBlock
      ? "cli-ai-diff-del-strip"
      : "cli-ai-diff-del-inline";
    removedEl.dataset.hunkId = this.hunk.id;

    const displayOrig = this.isBlock
      ? stripSingleTrailingNewline(this.hunk.originalText)
      : this.hunk.originalText;
    const displayNew = this.isBlock
      ? stripSingleTrailingNewline(this.hunk.newText)
      : this.hunk.newText;

    if (this.hunk.newText.length > 0) {
      const spans = computeWordDiffSpans(displayOrig, displayNew);
      for (const span of spans) {
        if (span.type === "add") {
          continue;
        }
        const spanEl = document.createElement("span");
        spanEl.className =
          span.type === "del" ? "cli-ai-word-del" : "cli-ai-word-equal";
        spanEl.textContent = span.value;
        removedEl.appendChild(spanEl);
      }
    } else {
      const spanEl = document.createElement("span");
      spanEl.className = "cli-ai-word-del";
      spanEl.textContent = displayOrig;
      removedEl.appendChild(spanEl);
    }

    return removedEl;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

class HunkActionsWidget extends WidgetType {
  constructor(
    readonly hunk: DiffHunk,
    readonly isBlock: boolean,
    readonly hasRetry: boolean
  ) {
    super();
  }

  eq(other: HunkActionsWidget): boolean {
    return (
      this.hunk.id === other.hunk.id &&
      this.hunk.mode === other.hunk.mode &&
      this.hunk.label === other.hunk.label &&
      this.isBlock === other.isBlock &&
      this.hasRetry === other.hasRetry
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const wrapper = document.createElement(this.isBlock ? "div" : "span");
    wrapper.className = this.isBlock
      ? "cli-ai-hunk-pill-row"
      : "cli-ai-hunk-pill-inline-wrap";
    wrapper.dataset.hunkId = this.hunk.id;

    const pill = document.createElement("span");
    pill.className = `cli-ai-hunk-actions cli-ai-hunk-pill ${
      this.isBlock ? "cli-ai-hunk-pill-block" : "cli-ai-hunk-pill-inline"
    }`;

    pill.appendChild(
      createActionButton(
        "✓ Keep",
        "cli-ai-btn-accept",
        "Keep change (keeps any edits you made)",
        () => {
          const callbacks = view.state.facet(trackChangesCallbacksFacet);
          callbacks?.onAcceptHunk(view, getLiveHunk(view, this.hunk));
        }
      )
    );

    pill.appendChild(
      createActionButton(
        "↩ Revert",
        "cli-ai-btn-revert",
        "Revert back to original text",
        () => {
          const callbacks = view.state.facet(trackChangesCallbacksFacet);
          callbacks?.onRejectHunk(view, getLiveHunk(view, this.hunk));
        }
      )
    );

    const callbacks = view.state.facet(trackChangesCallbacksFacet);
    const liveHunk = getLiveHunk(view, this.hunk);
    const showRetry = callbacks?.canRetryHunk
      ? Boolean(callbacks.onRetryHunk) && callbacks.canRetryHunk(liveHunk)
      : this.hasRetry;

    if (showRetry) {
      pill.appendChild(
        createActionButton(
          "↻ Retry…",
          "cli-ai-btn-retry",
          "Retry with instructions",
          () => {
            const cb = view.state.facet(trackChangesCallbacksFacet);
            cb?.onRetryHunk?.(view, getLiveHunk(view, this.hunk));
          }
        )
      );
    }

    if (this.hunk.label) {
      const labelEl = document.createElement("span");
      labelEl.className = "cli-ai-hunk-label";
      labelEl.textContent = this.hunk.label;
      pill.appendChild(labelEl);
    }

    wrapper.appendChild(pill);
    return wrapper;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

function buildDecorations(
  doc: Text,
  hunks: DiffHunk[],
  streaming: StreamingIndicatorState | null,
  callbacks: TrackChangesCallbacks | null
): DecorationSet {
  const ranges: Array<Range<Decoration>> = [];
  const docLength = doc.length;
  const hasRetry = Boolean(callbacks?.onRetryHunk);

  if (streaming) {
    const sFrom = clampPos(streaming.from, docLength);
    const sTo = clampPos(Math.max(sFrom, streaming.to), docLength);

    if (sFrom < sTo) {
      ranges.push(
        Decoration.mark({ class: "cli-ai-streaming-target" }).range(sFrom, sTo)
      );
    }

    const sEndPos =
      sTo > sFrom && doc.sliceString(sTo - 1, sTo) === "\n"
        ? Math.max(sFrom, sTo - 1)
        : sTo;
    const widgetPos = doc.lineAt(sEndPos).to;
    ranges.push(
      Decoration.widget({
        widget: new StreamingIndicatorWidget(streaming),
        side: 1,
        block: true,
      }).range(widgetPos)
    );
  }

  for (const hunk of hunks) {
    const from = clampPos(hunk.from, docLength);
    const to = clampPos(Math.max(from, hunk.to), docLength);
    const block = isBlockHunk(doc, hunk, from, to);
    const hunkHasRetry =
      hasRetry && (callbacks?.canRetryHunk ? callbacks.canRetryHunk(hunk) : true);

    if (hunk.mode === "preview") {
      if (from < to) {
        const markTo =
          to - 1 > from && doc.sliceString(to - 1, to) === "\n" ? to - 1 : to;
        if (markTo > from) {
          ranges.push(
            Decoration.mark({ class: "cli-ai-diff-del" }).range(from, markTo)
          );
        }
      }

      let widgetPos = to;
      let side = 1;
      if (block) {
        if (from === to) {
          const line = doc.lineAt(from);
          if (from === line.from && line.length > 0) {
            widgetPos = line.from;
            side = -1;
          } else {
            widgetPos = line.to;
            side = 1;
          }
        } else {
          const endPos =
            doc.sliceString(to - 1, to) === "\n"
              ? Math.max(from, to - 1)
              : to;
          widgetPos = doc.lineAt(endPos).to;
          side = 1;
        }
      }

      ranges.push(
        Decoration.widget({
          widget: new PreviewHunkWidget(hunk, block, hunkHasRetry),
          side,
          block,
        }).range(widgetPos)
      );
    } else {
      // mode === "applied" (live editable Track Changes)
      if (from < to) {
        const markTo =
          to - 1 > from && doc.sliceString(to - 1, to) === "\n" ? to - 1 : to;
        if (markTo > from) {
          ranges.push(
            Decoration.mark({ class: "cli-ai-diff-add" }).range(from, markTo)
          );
        }
      }

      if (block && from === to) {
        const lineStart = doc.lineAt(from).from;
        if (hunk.originalText.length > 0) {
          ranges.push(
            Decoration.widget({
              widget: new AppliedOriginalWidget(hunk, true),
              side: -2,
              block: true,
            }).range(lineStart)
          );
        }
        ranges.push(
          Decoration.widget({
            widget: new HunkActionsWidget(hunk, true, hunkHasRetry),
            side: -1,
            block: true,
          }).range(lineStart)
        );
      } else {
        if (hunk.originalText.length > 0) {
          const origPos = block ? doc.lineAt(from).from : from;
          ranges.push(
            Decoration.widget({
              widget: new AppliedOriginalWidget(hunk, block),
              side: -1,
              block,
            }).range(origPos)
          );
        }

        const endPos =
          block && to > from && doc.sliceString(to - 1, to) === "\n"
            ? Math.max(from, to - 1)
            : to;
        const actionPos = block ? doc.lineAt(endPos).to : to;
        ranges.push(
          Decoration.widget({
            widget: new HunkActionsWidget(hunk, block, hunkHasRetry),
            side: 1,
            block,
          }).range(actionPos)
        );
      }
    }
  }

  return Decoration.set(ranges, true);
}

export const trackChangesField = StateField.define<TrackChangesFieldState>({
  create(): TrackChangesFieldState {
    return {
      filePath: null,
      hunks: [],
      streaming: null,
      decorations: Decoration.none,
      hunksMappedInLastTx: false,
    };
  },

  update(value, tr): TrackChangesFieldState {
    let filePath = value.filePath;
    let hunks = value.hunks;
    let streaming = value.streaming;
    let needsRebuild = false;
    let hasTrackChangesEffect = false;
    let hasStreamingEffect = false;
    let hunksMappedInLastTx = Boolean(tr.annotation(hunksShiftedAnnotation));

    for (const effect of tr.effects) {
      if (effect.is(setTrackChangesEffect)) {
        if (Array.isArray(effect.value)) {
          hunks = effect.value.map((hunk) => ({ ...hunk }));
          filePath = hunks[0]?.filePath ?? value.filePath;
        } else {
          hunks = effect.value.hunks.map((hunk) => ({ ...hunk }));
          filePath = effect.value.filePath;
        }
        hasTrackChangesEffect = true;
        needsRebuild = true;
      } else if (effect.is(setStreamingIndicatorEffect)) {
        streaming = effect.value ? { ...effect.value } : null;
        hasStreamingEffect = true;
        needsRebuild = true;
      } else if (effect.is(updateStreamingPreviewEffect)) {
        if (streaming && streaming.runId === effect.value.runId) {
          streaming = {
            ...streaming,
            previewText: effect.value.previewText,
          };
          needsRebuild = true;
        }
      }
    }

    if (tr.docChanged) {
      if (!hasTrackChangesEffect && isFullDocSwapTransaction(tr)) {
        filePath = null;
        hunks = [];
        if (!hasStreamingEffect) {
          streaming = null;
        }
        hunksMappedInLastTx = false;
        needsRebuild = true;
      } else {
        const newDocLength = tr.state.doc.length;

        if (!hasTrackChangesEffect && hunks.length > 0) {
          const result = mapHunksThroughChanges(
            hunks,
            tr.changes,
            newDocLength,
            tr.state.doc,
            tr.isUserEvent("undo")
          );
          hunks = result.mapped;
          if (result.changed) {
            hunksMappedInLastTx = true;
          }
          needsRebuild = true;
        }

        if (!hasStreamingEffect && streaming) {
          streaming = mapStreamingThroughChanges(
            streaming,
            tr.changes,
            newDocLength
          );
          needsRebuild = true;
        }
      }
    }

    if (!needsRebuild) {
      if (
        value.hunksMappedInLastTx === hunksMappedInLastTx &&
        value.filePath === filePath
      ) {
        return value;
      }
      return {
        ...value,
        filePath,
        hunksMappedInLastTx,
      };
    }

    const callbacks = tr.state.facet(trackChangesCallbacksFacet);

    return {
      filePath,
      hunks,
      streaming,
      decorations: buildDecorations(tr.state.doc, hunks, streaming, callbacks),
      hunksMappedInLastTx,
    };
  },

  provide: (field) =>
    EditorView.decorations.from(field, (state) => state.decorations),
});

const trackChangesUpdateListener = EditorView.updateListener.of((update) => {
  if (!update.docChanged) {
    return;
  }

  if (update.transactions.some((tr) => isFullDocSwapTransaction(tr))) {
    return;
  }

  const callbacks = update.state.facet(trackChangesCallbacksFacet);
  if (!callbacks?.onHunksMapped) {
    return;
  }

  const startFieldState = update.startState.field(trackChangesField, false);
  const fieldState = update.state.field(trackChangesField, false);
  if (!fieldState || !fieldState.hunksMappedInLastTx) {
    return;
  }

  if (
    startFieldState &&
    areHunksEqual(startFieldState.hunks, fieldState.hunks)
  ) {
    return;
  }

  callbacks.onHunksMapped(
    update.view,
    fieldState.hunks.map((hunk) => ({ ...hunk })),
    fieldState.filePath
  );
});

/**
 * Returns the live CM6-mapped document range for an active streaming run, or `null`
 * if no streaming indicator with `runId` is currently active on `view`.
 */
export function getStreamingRange(
  view: EditorView,
  runId: string
): { from: number; to: number } | null {
  const fieldState = view.state.field(trackChangesField, false);
  const streaming = fieldState?.streaming;
  if (!streaming || streaming.runId !== runId) {
    return null;
  }
  return { from: streaming.from, to: streaming.to };
}

/**
 * Creates the CodeMirror 6 Track Changes extension for Obsidian Live Preview / Source mode.
 */
export function createTrackChangesExtension(
  callbacks: TrackChangesCallbacks
): Extension {
  return [
    trackChangesCallbacksFacet.of(callbacks),
    trackChangesField,
    trackChangesUpdateListener,
  ];
}

/**
 * Accepts a hunk on an `EditorView`:
 * - For `mode === "preview"`: inserts `hunk.newText` over `[hunk.from, hunk.to]`,
 *   maps remaining hunk positions across the edit, and updates decorations.
 * - For `mode === "applied"`: keeps the existing text as-is and removes the hunk decoration.
 */
export function applyAcceptHunkToView(
  view: EditorView,
  hunk: DiffHunk,
  remainingHunks: DiffHunk[]
): void {
  const fieldFilePath =
    view.state.field(trackChangesField, false)?.filePath ?? hunk.filePath;

  if (hunk.mode === "preview") {
    const docLength = view.state.doc.length;
    const from = clampPos(hunk.from, docLength);
    const to = clampPos(Math.max(from, hunk.to), docLength);
    const changeSet = view.state.changes({
      from,
      to,
      insert: hunk.newText,
    });
    const { mapped, changed } = mapHunksThroughChanges(
      remainingHunks,
      changeSet,
      changeSet.newLength
    );

    view.dispatch({
      changes: changeSet,
      effects: setTrackChangesEffect.of({
        filePath: fieldFilePath,
        hunks: mapped,
      }),
      annotations: changed ? hunksShiftedAnnotation.of(true) : undefined,
    });
    return;
  }

  view.dispatch({
    effects: setTrackChangesEffect.of({
      filePath: fieldFilePath,
      hunks: remainingHunks.map((item) => ({ ...item })),
    }),
  });
}

/**
 * Rejects/reverts a hunk on an `EditorView`:
 * - For `mode === "preview"`: discards the proposed hunk without modifying the document.
 * - For `mode === "applied"`: restores `hunk.originalText` over `[hunk.from, hunk.to]`,
 *   maps remaining hunk positions across the edit, and updates decorations.
 */
export function applyRejectHunkToView(
  view: EditorView,
  hunk: DiffHunk,
  remainingHunks: DiffHunk[]
): void {
  const fieldFilePath =
    view.state.field(trackChangesField, false)?.filePath ?? hunk.filePath;

  if (hunk.mode === "applied") {
    const docLength = view.state.doc.length;
    const from = clampPos(hunk.from, docLength);
    const to = clampPos(Math.max(from, hunk.to), docLength);
    const changeSet = view.state.changes({
      from,
      to,
      insert: hunk.originalText,
    });
    const { mapped, changed } = mapHunksThroughChanges(
      remainingHunks,
      changeSet,
      changeSet.newLength
    );

    view.dispatch({
      changes: changeSet,
      effects: setTrackChangesEffect.of({
        filePath: fieldFilePath,
        hunks: mapped,
      }),
      annotations: changed ? hunksShiftedAnnotation.of(true) : undefined,
    });
    return;
  }

  view.dispatch({
    effects: setTrackChangesEffect.of({
      filePath: fieldFilePath,
      hunks: remainingHunks.map((item) => ({ ...item })),
    }),
  });
}

/**
 * Synchronizes a file's current pending hunks into an `EditorView`,
 * skipping the dispatch if the view already holds identical hunks and filePath.
 */
export function syncHunksToView(
  view: EditorView,
  hunks: DiffHunk[],
  filePath?: string | null
): void {
  const current = view.state.field(trackChangesField, false);
  const nextFilePath =
    filePath !== undefined
      ? filePath
      : hunks[0]?.filePath ?? current?.filePath ?? null;

  if (
    current &&
    current.filePath === nextFilePath &&
    areHunksEqual(current.hunks, hunks)
  ) {
    return;
  }

  const cloned = hunks.map((item) => ({ ...item }));
  view.dispatch({
    effects: setTrackChangesEffect.of(
      filePath !== undefined ? { filePath, hunks: cloned } : cloned
    ),
  });
}
