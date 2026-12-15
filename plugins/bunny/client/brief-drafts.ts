import { useMutation } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { useState } from "react";
import { writeContext, type Space } from "../shared/contracts.js";

export interface BriefDraft {
  spaceId: string;
  workspaceId: string;
  revision: number;
  text: string;
  original: string;
  conflict?: string;
  error?: string;
  pending?: boolean;
}

// Keep each draft with the panel, including when its space is filtered out.
export function useBriefDrafts(space: (Space & { workspaceId: string }) | null) {
  const write = useRpc(writeContext);
  const [drafts, setDrafts] = useState(new Map<string, BriefDraft>());
  const editing = space ? (drafts.get(space.id) ?? null) : null;
  function update(id: string, draft: BriefDraft | null) {
    setDrafts((previous) => {
      const next = new Map(previous);
      if (draft) next.set(id, draft);
      else next.delete(id);
      return next;
    });
  }
  const save = useMutation({
    mutationFn: (draft: BriefDraft) =>
      write({
        workspaceId: draft.workspaceId,
        spaceId: draft.spaceId,
        revision: draft.revision,
        context: draft.text,
      }),
    onSuccess(result, draft) {
      if (result.status === "conflict") {
        update(draft.spaceId, {
          ...draft,
          revision: result.revision,
          conflict: result.context,
          error: undefined,
        });
      } else {
        update(draft.spaceId, null);
      }
    },
    onError(error, draft) {
      update(draft.spaceId, { ...draft, error: error.message || "保存失败，请重试。" });
    },
  });
  return {
    editing,
    modified: Array.from(drafts.values()).some(
      (draft) => draft.pending || draft.conflict !== undefined || draft.original !== draft.text,
    ),
    pending: !!editing?.pending,
    onEdit() {
      if (space)
        update(space.id, {
          spaceId: space.id,
          workspaceId: space.workspaceId,
          revision: space.revision,
          text: space.context,
          original: space.context,
        });
    },
    onChange(text: string) {
      if (editing && !editing.pending) update(editing.spaceId, { ...editing, text });
    },
    onSave() {
      if (!editing || editing.pending) return;
      update(editing.spaceId, { ...editing, pending: true, error: undefined });
      save.mutate(editing);
    },
    onCancel() {
      if (editing && !editing.pending) update(editing.spaceId, null);
    },
  };
}
