import type { WorkflowViewport } from "../shared/contracts.js";

export interface WorkflowDocumentUiState {
  documentId: string;
  zoom: number;
  pan: { x: number; y: number };
  selection?: string | null;
  expanded: string[];
  source?: string;
  digest?: string;
  baseline?: string;
  dirty: boolean;
  revision: number;
  updatedAt: number;
}

export type WorkflowDocumentPatch = Partial<
  Pick<
    WorkflowDocumentUiState,
    "zoom" | "pan" | "selection" | "expanded" | "source" | "digest" | "baseline" | "dirty"
  >
>;

export function viewportFromState(state: WorkflowDocumentUiState): WorkflowViewport {
  return { zoom: Math.max(0.02, Math.min(8, state.zoom || 1)), pan: state.pan };
}

export function applyDocumentPatch(
  current: WorkflowDocumentUiState | undefined,
  documentId: string,
  patch: WorkflowDocumentPatch,
  now = Date.now(),
): WorkflowDocumentUiState {
  const base: WorkflowDocumentUiState = current ?? {
    documentId,
    zoom: 1,
    pan: { x: 0, y: 0 },
    expanded: [],
    dirty: false,
    revision: 0,
    updatedAt: now,
  };
  const next = { ...base, ...patch, documentId, revision: base.revision + 1, updatedAt: now };
  if (patch.source !== undefined || patch.baseline !== undefined) {
    const dirty =
      next.source !== undefined && next.baseline !== undefined && next.source !== next.baseline;
    next.dirty = patch.dirty ?? dirty;
  }
  return next;
}

// Only accept a restore when it is for the same document and is not older than
// the local revision. Late responses cannot overwrite newer local edits.
export function shouldApplyRestore(
  current: WorkflowDocumentUiState | undefined,
  incoming: { documentId: string; revision: number },
) {
  if (!current) return true;
  if (current.documentId !== incoming.documentId) return false;
  return incoming.revision >= current.revision;
}

export class WorkflowDocumentStateController {
  private readonly states = new Map<string, WorkflowDocumentUiState>();

  constructor(private readonly now: () => number = Date.now) {}

  get(documentId: string) {
    return this.states.get(documentId);
  }

  all() {
    return [...this.states.values()];
  }

  update(documentId: string, patch: WorkflowDocumentPatch) {
    const next = applyDocumentPatch(this.states.get(documentId), documentId, patch, this.now());
    this.states.set(documentId, next);
    return next;
  }

  restore(incoming: WorkflowDocumentUiState) {
    const current = this.states.get(incoming.documentId);
    if (!shouldApplyRestore(current, incoming)) return current;
    // An incoming restore represents persisted state, not a new local edit.
    const next = { ...incoming, updatedAt: this.now() };
    this.states.set(incoming.documentId, next);
    return next;
  }

  clear(documentId: string) {
    this.states.delete(documentId);
  }
}
