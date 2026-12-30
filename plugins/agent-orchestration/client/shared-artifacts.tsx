import { useWorkflowTranslation } from "./workflow-messages.js";
import { useRunSubscription } from "./use-run-subscription.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  useHosts,
  useRpc,
  useTabState,
  useWorkspaceLayout,
  type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { Markdown, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import {
  deleteSharedDirectory,
  isOptimizing,
  listArtifacts,
  sharedCleanupStep,
  readArtifact,
  writeArtifact,
  type ArtifactDirectory,
  type Run,
} from "../shared/contracts.js";
import { artifactPath } from "../shared/workflow-definition.js";

type Colors = PluginWorkspacePanelProps["theme"]["colors"];
type Styles = ReturnType<typeof createStyles>;

export const WORKFLOW_ARTIFACT_PANEL = "workflow-artifact";
export const artifactPanelParams = z.object({
  agentId: z.string().min(1),
  runId: z.uuid(),
  path: artifactPath.optional(),
});

const artifactSelection = z.object({
  agentId: z.string(),
  runId: z.string(),
  path: z.string().nullable(),
});
const savedArtifactDraft = artifactSelection.extend({
  name: z.string(),
  contents: z.string(),
  revision: z.string().nullable(),
});
export const artifactTabState = z.object({ draft: savedArtifactDraft.nullable() });
export type ArtifactSelection = z.infer<typeof artifactSelection>;
export type SavedArtifactDraft = z.infer<typeof savedArtifactDraft>;

export function WorkflowArtifactPanel({
  params: { agentId, runId, path },
  host,
  workspaceId,
  revision,
  tab,
  theme: { colors },
}: PluginWorkspacePanelProps<z.infer<typeof artifactPanelParams>>) {
  const { t } = useWorkflowTranslation();
  const online = useHosts().some((item) => item.serverId === host.id && item.status === "online");
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const [state, setState] = useTabState(tab, artifactTabState, { draft: null });
  const [closing, setClosing] = useState(false);
  const [closeError, setCloseError] = useState("");
  const selection = useMemo(() => ({ agentId, runId, path: path ?? null }), [agentId, runId, path]);
  const { id, setModified, setTitle } = tab;
  const modified = state.draft !== null;

  useEffect(() => {
    setTitle(path?.split("/").pop() ?? t("newArtifact"));
  }, [path, setTitle, t]);
  useEffect(() => setModified(modified), [modified, setModified]);
  useEffect(() => {
    if (!closing || modified) return;
    // Let the host publish the cleared unsaved indicator before closing a saved or discarded tab.
    const frame = requestAnimationFrame(() => {
      try {
        workspaceLayout.close(id);
      } catch (error) {
        setCloseError(error instanceof Error ? error.message : String(error));
        setClosing(false);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [closing, id, modified, workspaceLayout]);

  const close = useCallback(() => setClosing(true), []);
  const updateDraft = useCallback(
    (draft: SavedArtifactDraft | null) => setState({ draft }),
    [setState],
  );

  return (
    <>
      {closeError && <Text accessibilityRole="alert">{closeError}</Text>}
      <ArtifactViewer
        key={JSON.stringify([agentId, runId, path])}
        online={online}
        selection={selection}
        openRevision={revision}
        savedDraft={state.draft}
        colors={colors}
        onClose={close}
        onDraftChange={updateDraft}
      />
    </>
  );
}

export function useDirectory(agentId: string, runId: string, enabled = true) {
  const list = useRpc(listArtifacts);
  return useQuery({
    queryKey: ["workflow-artifacts", agentId, runId],
    enabled,
    queryFn: () => list({ agentId, runId }),
    retry: false,
    networkMode: "always",
  });
}

function runDirectoryNotice(
  run: Run,
  data: ArtifactDirectory | undefined,
  cleanup: string | undefined,
  t: ReturnType<typeof useWorkflowTranslation>["t"],
) {
  if (run.publicationIssue || data?.publicationIssue) {
    return run.error || data?.publicationError || t("unverifiedPublication");
  }
  if (cleanup === "running") return t("cleaning");
  if (cleanup === "done" || data?.directoryDeleted) return t("deleted");
  return undefined;
}

function runDirectoryDeleteLabel(
  run: Run,
  data: ArtifactDirectory | undefined,
  cleanup: string | undefined,
  optimizing: boolean,
  notice: string | undefined,
  t: ReturnType<typeof useWorkflowTranslation>["t"],
) {
  if (notice) return undefined;
  if (optimizing) return t("delete");
  if (run.status !== "done") return undefined;
  if (cleanup === "failed" || data?.directoryDeletionPending) return t("retryDelete");
  return data ? t("delete") : undefined;
}

function useRunDirectory(agentId: string, run: Run) {
  const { t } = useWorkflowTranslation();
  const query = useDirectory(agentId, run.id, !run.publicationIssue);
  const { data, refetch } = query;
  const optimizing = isOptimizing(run);
  const cleanup = optimizing ? undefined : sharedCleanupStep(run)?.status;
  useEffect(() => {
    if (!run.publicationIssue) void refetch();
  }, [refetch, run.status, run.execution?.length, cleanup, optimizing, run.publicationIssue]);

  const notice = runDirectoryNotice(run, data, cleanup, t);
  const deleteLabel = runDirectoryDeleteLabel(run, data, cleanup, optimizing, notice, t);
  return {
    data,
    refetch,
    isFetching: query.isFetching,
    error: query.error,
    notice,
    deleteLabel,
    deletePath: deleteLabel && !optimizing ? run.sharedDirectory : undefined,
    optimizing,
  };
}

export function SharedArtifacts({
  agentId,
  run,
  colors,
  openArtifact,
}: {
  agentId: string;
  run: Run;
  colors: Colors;
  openArtifact(selection: ArtifactSelection): void;
}) {
  const { t } = useWorkflowTranslation();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const [confirmDelete, setConfirmDelete] = useState<string>();
  const runId = run.id;
  const { data, error, isFetching, refetch, notice, deleteLabel, deletePath, optimizing } =
    useRunDirectory(agentId, run);

  const refresh = useCallback(() => void refetch(), [refetch]);
  const showConfirmation = useCallback(() => setConfirmDelete(runId), [runId]);
  const closeConfirmation = useCallback(() => setConfirmDelete(undefined), []);
  const openFile = useCallback(
    (path?: string) => openArtifact({ agentId, runId, path: path ?? null }),
    [agentId, openArtifact, runId],
  );

  return (
    <View style={styles.card} testID="workflow-shared-directory">
      <View style={styles.headerRow}>
        <Text style={styles.heading}>{t("shared")}</Text>
        {deleteLabel && (
          <Button
            styles={styles}
            label={deleteLabel}
            danger
            disabled={optimizing}
            onPress={showConfirmation}
          />
        )}
      </View>
      {optimizing && deleteLabel && <Text style={styles.muted}>{t("deleteAfterReview")}</Text>}
      {notice ? (
        <>
          {(run.publicationIssue || data?.publicationIssue) && (
            <Text selectable style={styles.muted}>
              {run.sharedDirectory}
            </Text>
          )}
          <Text selectable style={styles.muted}>
            {notice}
          </Text>
        </>
      ) : (
        <>
          <Text selectable style={styles.muted}>
            {run.sharedDirectory}
          </Text>
          <View style={styles.row}>
            <Button
              styles={styles}
              label={t("newArtifact")}
              onPress={openFile}
              disabled={!data || optimizing || data.directoryDeletionPending}
            />
            <Button
              styles={styles}
              label={isFetching ? t("refreshing") : t("refresh")}
              onPress={refresh}
              disabled={isFetching}
            />
          </View>
          {data?.directoryDeletionPending && (
            <Text style={styles.muted}>{t("deletionInterrupted")}</Text>
          )}
          {data?.files.length === 0 && !data.directoryDeletionPending && (
            <Text style={styles.muted}>{t("noFiles")}</Text>
          )}
          <View style={styles.row}>
            {data?.files.map((path) => (
              <Button key={path} styles={styles} label={path} value={path} onPress={openFile} />
            ))}
          </View>
          {error && (
            <Text accessibilityRole="alert" style={styles.danger}>
              {error.message}
            </Text>
          )}
        </>
      )}
      {confirmDelete === runId && deletePath && (
        <SharedDirectoryDeleteDialog
          agentId={agentId}
          runId={runId}
          path={deletePath}
          colors={colors}
          onClose={closeConfirmation}
        />
      )}
    </View>
  );
}

function canDeleteDirectory(
  reviewed: ArtifactDirectory | undefined,
  directory: ReturnType<typeof useDirectory>,
) {
  return (
    !!reviewed &&
    !reviewed.removalBlocked &&
    !reviewed.directoryDeleted &&
    !reviewed.publicationIssue &&
    !directory.isError &&
    !directory.data?.publicationIssue &&
    !directory.data?.directoryDeleted
  );
}

export function SharedDirectoryDeleteDialog({
  agentId,
  runId,
  path,
  colors,
  onClose,
}: {
  agentId: string;
  runId: string;
  path: string;
  colors: Colors;
  onClose(): void;
}) {
  const { t } = useWorkflowTranslation();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const client = useQueryClient();
  const remove = useRpc(deleteSharedDirectory);
  const directory = useDirectory(agentId, runId);
  // Freeze what was shown. A cache update must not silently confirm a different target.
  const [reviewed, setReviewed] = useState(directory.data);
  useEffect(() => {
    if (!reviewed && directory.data) setReviewed(directory.data);
  }, [reviewed, directory.data]);
  const blocked = !canDeleteDirectory(reviewed, directory);
  const key = ["workflow-artifacts", agentId, runId];
  const {
    mutate: removeDirectory,
    reset: resetRemoval,
    isPending,
    error,
  } = useMutation({
    networkMode: "always",
    mutationFn: (confirmation?: string) => remove({ agentId, runId, confirmation }),
    onSuccess: async () => {
      await client.cancelQueries({ queryKey: key, exact: true });
      client.setQueryData(key, { files: [], directoryDeleted: true });
      onClose();
    },
    onError: () => void client.invalidateQueries({ queryKey: key, exact: true }),
  });
  const { refetch } = directory;
  const refresh = useCallback(() => {
    resetRemoval();
    void refetch();
  }, [refetch, resetRemoval]);
  const confirm = useCallback(() => {
    if (!blocked && !isPending) removeDirectory(reviewed?.legacyRemoval?.confirmation);
  }, [blocked, isPending, removeDirectory, reviewed]);
  const close = useCallback(() => {
    if (!isPending) onClose();
  }, [isPending, onClose]);
  const onOpenChange = useCallback(
    (open: boolean) => {
      if (!open) close();
    },
    [close],
  );

  return (
    <Modal title={t("deleteTitle")} open onOpenChange={onOpenChange}>
      <Modal.Content>
        <Text style={styles.text}>{t("permanent")}</Text>
        <Text selectable style={styles.muted}>
          {reviewed?.legacyRemoval?.path ?? path}
        </Text>
        {!reviewed && !directory.error && <Text style={styles.muted}>{t("loading")}</Text>}
        {directory.error && (
          <View testID="workflow-delete-recheck">
            <Text accessibilityRole="alert" style={styles.danger}>
              {directory.error.message}
            </Text>
            <Button
              styles={styles}
              label={t("refresh")}
              onPress={refresh}
              disabled={isPending || directory.isFetching}
            />
          </View>
        )}
        {directory.data?.publicationIssue && (
          <Text selectable accessibilityRole="alert" style={styles.danger}>
            {directory.data.publicationError ?? t("unverifiedPublication")}
          </Text>
        )}
        {reviewed?.removalBlocked && (
          <Text accessibilityRole="alert" style={styles.danger}>
            {t("removalBlocked")}
          </Text>
        )}
        {reviewed?.legacyRemoval && (
          <>
            <Text style={styles.danger}>{t("legacyRemoval")}</Text>
            <ScrollView style={styles.inventory}>
              <Text selectable testID="legacy-inventory" style={styles.muted}>
                {reviewed.files.join("\n") || t("noFiles")}
              </Text>
            </ScrollView>
          </>
        )}
        {error && !directory.error && (
          <Text accessibilityRole="alert" style={styles.danger}>
            {error.message}
          </Text>
        )}
        <View style={styles.row}>
          <Button styles={styles} label={t("cancel")} onPress={close} disabled={isPending} />
          <Button
            styles={styles}
            label={isPending ? t("deleting") : t("deleteDirectory")}
            danger
            onPress={confirm}
            disabled={isPending || blocked}
          />
        </View>
      </Modal.Content>
    </Modal>
  );
}

interface ArtifactVersion {
  contents: string;
  revision: string;
}

interface ArtifactDraft {
  name: string;
  contents: string;
  revision: string | null;
  originalContents?: string;
}

type DiscardAction = "close" | "cancel-edit";

function hasDraftChanges(draft: ArtifactDraft | null) {
  return draft !== null && (Boolean(draft.name) || draft.contents !== draft.originalContents);
}

function availabilityNotice(
  t: ReturnType<typeof useWorkflowTranslation>["t"],
  directory: ReturnType<typeof useDirectory>,
  cleanup: "done" | "running" | undefined,
  blocked: string | undefined,
  online: boolean,
  confirmed: boolean,
) {
  if (cleanup === "done" || directory.data?.directoryDeleted) return t("deleted");
  if (blocked || directory.data?.publicationIssue)
    return blocked || directory.data?.publicationError || t("unverifiedPublication");
  if (!online) return t("connecting");
  if (cleanup === "running") return t("cleaning");
  if (directory.error) return directory.error.message;
  if (directory.isFetching || !confirmed || !directory.isFetchedAfterMount) return t("loading");
}

function useArtifactAvailability(agentId: string, runId: string, online: boolean) {
  const { t } = useWorkflowTranslation();
  const [blocked, setBlocked] = useState<string>();
  const directory = useDirectory(agentId, runId, !blocked);
  const client = useQueryClient();
  const [cleanup, setCleanup] = useState<"running" | "done">();
  const [optimizing, setOptimizing] = useState(false);
  const generation = useRef(0);
  const key = useMemo(() => ["workflow-artifacts", agentId, runId], [agentId, runId]);
  // The installation's QueryClient is shared by all open file tabs. Canceling a
  // refetch can return cached success without committing any new response.
  const [check, setCheck] = useState({ version: 0, after: 0 });
  const awaitingSnapshot = useRef(!online);
  const lastRun = useRef<string | undefined>(undefined);
  const { refetch: refreshDirectory, isFetching } = directory;
  const recheck = useCallback(async () => {
    if (!online || awaitingSnapshot.current) return;
    const version = ++generation.current;
    setCheck({ version, after: client.getQueryState(key)?.dataUpdateCount ?? 0 });
    setCleanup(undefined);
    await client.cancelQueries({ queryKey: key, exact: true });
    if (version === generation.current) await refreshDirectory();
  }, [key, client, refreshDirectory, online]);
  const needsRefresh = blocked || cleanup === "running";
  const deleted = cleanup === "done" || directory.data?.directoryDeleted;
  const { live, disconnected, reconnect } = useRunSubscription(
    agentId,
    (run) => {
      const needsCheck = needsRefresh || awaitingSnapshot.current;
      awaitingSnapshot.current = false;
      const previous = lastRun.current;
      lastRun.current = run?.id;
      if (deleted) return;
      if (run?.id === runId && run.publicationIssue) {
        generation.current++;
        setBlocked(run.error || t("unverifiedPublication"));
        void client.cancelQueries({ queryKey: key, exact: true });
        void client.cancelQueries({ queryKey: ["workflow-artifact", agentId, runId] });
        return;
      }
      setBlocked(undefined);
      if (run?.id !== runId) {
        // A reconnect can replay a newer run. Only the original run's RPC can unlock its draft.
        if (needsCheck || !previous || previous !== lastRun.current) void recheck();
        return;
      }
      const currentlyOptimizing = isOptimizing(run);
      setOptimizing(currentlyOptimizing);
      const status = currentlyOptimizing ? undefined : sharedCleanupStep(run)?.status;
      if (status === "running" || status === "done") {
        generation.current++;
        setCleanup(status);
        if (status === "done") {
          void client.cancelQueries({ queryKey: key, exact: true });
          client.setQueryData(key, { files: [], directoryDeleted: true });
        }
      } else if (needsCheck || status === "failed") void recheck();
    },
    runId,
  );
  useEffect(() => {
    if (!online || disconnected) {
      ++generation.current;
      awaitingSnapshot.current = true;
    }
    if (!online || !live) lastRun.current = undefined;
  }, [online, live, disconnected]);
  const isConfirmed = useCallback(() => {
    const state = client.getQueryState<ArtifactDirectory>(key);
    return (
      !awaitingSnapshot.current &&
      check.version === generation.current &&
      state?.status === "success" &&
      state.fetchStatus === "idle" &&
      state.dataUpdateCount > check.after
    );
  }, [check, client, key]);
  const notice = availabilityNotice(t, directory, cleanup, blocked, online, live && isConfirmed());
  const deletionInterrupted = Boolean(
    !notice && !optimizing && directory.data?.directoryDeletionPending,
  );
  const readOnly = Boolean(!notice && (optimizing || directory.data?.directoryDeletionPending));
  const canSave = useCallback(() => {
    const data = client.getQueryData<ArtifactDirectory>(key);
    return (
      !notice &&
      !optimizing &&
      isConfirmed() &&
      !data?.publicationIssue &&
      !data?.directoryDeleted &&
      !data?.directoryDeletionPending
    );
  }, [notice, optimizing, isConfirmed, client, key]);
  let retry;
  if (online && (disconnected || blocked)) retry = reconnect;
  else if (online && directory.error && !isFetching) retry = recheck;
  return {
    notice,
    readOnly,
    deletionInterrupted,
    files: directory.data?.files,
    canSave,
    retry,
    recheck,
    deleted,
  };
}

function useArtifactPreview(
  { agentId, runId, path }: ArtifactSelection,
  online: boolean,
  editing: boolean,
  openRevision?: number,
) {
  const { t } = useWorkflowTranslation();
  const read = useRpc(readArtifact);
  const { notice, readOnly, deletionInterrupted, files, canSave, retry, recheck, deleted } =
    useArtifactAvailability(agentId, runId, online);
  const unavailable = Boolean(notice || (readOnly && (path === null || !files?.includes(path))));
  const key = ["workflow-artifact", agentId, runId, path];
  const preview = useQuery({
    queryKey: key,
    enabled: !editing,
    queryFn: path === null || unavailable ? skipToken : () => read({ agentId, runId, path }),
    networkMode: "always",
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    retry: false,
    gcTime: 0,
  });
  const { refetch } = preview;
  const refresh = useCallback(() => void refetch(), [refetch]);
  const lastOpenRevision = useRef(openRevision);
  useEffect(() => {
    if (lastOpenRevision.current === openRevision) return;
    lastOpenRevision.current = openRevision;
    if (!deleted && !unavailable) void recheck();
    if (path !== null && !unavailable && !editing) refresh();
  }, [openRevision, path, refresh, unavailable, recheck, deleted, editing]);
  const current =
    !unavailable && preview.isFetchedAfterMount && !preview.isFetching && preview.isSuccess
      ? preview.data
      : undefined;
  return {
    key,
    preview,
    current,
    refresh,
    notice: deletionInterrupted ? t("deletionInterrupted") : notice,
    readOnly,
    canPreview: !unavailable,
    canEdit: !readOnly && Boolean(current),
    canSave,
    retry,
  };
}

export function ArtifactViewer({
  selection,
  online = true,
  openRevision,
  savedDraft,
  colors,
  onClose,
  onDraftChange,
}: {
  selection: ArtifactSelection;
  online?: boolean;
  openRevision?: number;
  savedDraft: SavedArtifactDraft | null;
  colors: Colors;
  onClose: () => void;
  onDraftChange(draft: SavedArtifactDraft | null): void;
}) {
  const { t } = useWorkflowTranslation();
  const { agentId, runId, path } = selection;
  const styles = useMemo(() => createStyles(colors), [colors]);
  const write = useRpc(writeArtifact);
  const client = useQueryClient();
  const [draft, setDraft] = useState<ArtifactDraft | null>(() => {
    if (savedDraft?.runId === runId && savedDraft.agentId === agentId && savedDraft.path === path)
      return {
        name: savedDraft.name,
        contents: savedDraft.contents,
        revision: savedDraft.revision,
      };
    return path === null ? { name: "", contents: "", revision: null, originalContents: "" } : null;
  });
  const [discard, setDiscard] = useState<DiscardAction | null>(null);
  const updateDraft = useCallback(
    (next: ArtifactDraft | null) => {
      setDraft(next);
      onDraftChange(
        next && hasDraftChanges(next)
          ? {
              ...selection,
              name: next.name,
              contents: next.contents,
              revision: next.revision,
            }
          : null,
      );
    },
    [onDraftChange, selection],
  );
  const { key, preview, refresh, current, notice, readOnly, canEdit, canPreview, canSave, retry } =
    useArtifactPreview(selection, online, Boolean(draft), openRevision);
  const refreshListing = useCallback(() => {
    void client.invalidateQueries({
      queryKey: ["workflow-artifacts", agentId, runId],
      exact: true,
    });
  }, [agentId, client, runId]);
  const retryPreview = useCallback(() => {
    refreshListing();
    refresh();
  }, [refreshListing, refresh]);
  const locked = Boolean(notice || discard || readOnly);
  const {
    mutate: saveDraft,
    reset: resetSave,
    isPending: saving,
    error: saveError,
  } = useMutation({
    networkMode: "always",
    mutationFn: (submitted: ArtifactDraft) =>
      write({
        agentId,
        runId,
        path: path ?? submitted.name.trim(),
        contents: submitted.contents,
        expectedRevision: submitted.revision,
      }),
    onSuccess: async ({ revision }, saved) => {
      refreshListing();
      if (path === null) {
        updateDraft(null);
        onClose();
        return;
      }
      await client.cancelQueries({ queryKey: key, exact: true });
      client.setQueryData(key, { contents: saved.contents, revision });
      updateDraft(null);
      setDiscard(null);
    },
  });

  const dirty = hasDraftChanges(draft);
  const exitDraft = useCallback(
    (action: DiscardAction) => {
      setDiscard(null);
      updateDraft(null);
      if (action === "close") {
        if (preview.isError) refreshListing();
        onClose();
      } else {
        resetSave();
        refresh();
      }
    },
    [onClose, preview.isError, refresh, refreshListing, resetSave, updateDraft],
  );
  const requestExit = useCallback(
    (action: DiscardAction) => {
      if (saving) return;
      if (dirty) setDiscard(action);
      else exitDraft(action);
    },
    [dirty, exitDraft, saving],
  );
  const keepEditing = useCallback(() => setDiscard(null), []);
  const close = useCallback(() => {
    if (discard) keepEditing();
    else requestExit("close");
  }, [discard, keepEditing, requestExit]);
  const cancelEdit = useCallback(() => requestExit("cancel-edit"), [requestExit]);
  const confirmDiscard = useCallback(() => {
    if (!saving && discard) exitDraft(discard);
  }, [discard, exitDraft, saving]);
  const edit = useCallback(() => {
    if (current)
      setDraft({
        name: "",
        contents: current.contents,
        revision: current.revision,
        originalContents: current.contents,
      });
  }, [current]);
  const changeName = useCallback(
    (name: string) => {
      if (draft) updateDraft({ ...draft, name });
    },
    [draft, updateDraft],
  );
  const changeContents = useCallback(
    (contents: string) => {
      if (draft) updateDraft({ ...draft, contents });
    },
    [draft, updateDraft],
  );
  const save = useCallback(() => {
    if (!locked && draft && canSave()) saveDraft(draft);
  }, [locked, draft, saveDraft, canSave]);

  return (
    <View style={styles.screen} testID="workflow-artifact-pane">
      <View style={styles.viewerHeader}>
        <Text accessibilityRole="header" style={styles.viewerTitle} selectable>
          {path ?? t("newArtifact")}
        </Text>
        <View style={styles.row}>
          {draft && (
            <>
              {path !== null && (
                <Button
                  styles={styles}
                  label={t("cancelEdit")}
                  onPress={cancelEdit}
                  disabled={saving || Boolean(discard)}
                />
              )}
              <Button
                styles={styles}
                label={saving ? t("saving") : t("saveArtifact")}
                onPress={save}
                disabled={locked || saving || (path === null && !draft.name.trim())}
              />
            </>
          )}
          {!draft && canEdit && <Button styles={styles} label={t("editArtifact")} onPress={edit} />}
          <Button styles={styles} label={t("closeArtifact")} onPress={close} disabled={saving} />
        </View>
      </View>
      {notice && (
        <Text accessibilityLiveRegion="polite" style={styles.muted}>
          {notice}
        </Text>
      )}
      {retry && <Button styles={styles} label={t("retryOpen")} onPress={retry} />}
      {discard && (
        <View style={styles.discardPrompt}>
          <Text accessibilityRole="alert" style={styles.text}>
            {t("unsaved")}
          </Text>
          <View style={styles.row}>
            <Button styles={styles} label={t("keep")} onPress={keepEditing} />
            <Button
              styles={styles}
              label={t("discard")}
              danger
              onPress={confirmDiscard}
              disabled={saving}
            />
          </View>
        </View>
      )}
      {draft ? (
        <ArtifactForm
          isNew={path === null}
          newPath={draft.name}
          contents={draft.contents}
          saving={locked || saving}
          error={saveError}
          styles={styles}
          colors={colors}
          onChangePath={changeName}
          onChangeContents={changeContents}
        />
      ) : (
        canPreview && (
          <ArtifactPreview
            path={path}
            current={current}
            fetching={preview.isFetching}
            error={preview.error}
            styles={styles}
            refresh={retryPreview}
          />
        )
      )}
    </View>
  );
}

function ArtifactForm({
  isNew,
  newPath,
  contents,
  saving,
  error,
  styles,
  colors,
  onChangePath,
  onChangeContents,
}: {
  isNew: boolean;
  newPath: string;
  contents: string;
  saving: boolean;
  error: Error | null;
  styles: Styles;
  colors: Colors;
  onChangePath(value: string): void;
  onChangeContents(value: string): void;
}) {
  const { t } = useWorkflowTranslation();
  return (
    <View style={styles.form}>
      {isNew && (
        <TextInput
          accessibilityLabel={t("artifactPath")}
          placeholder={t("artifactPath")}
          placeholderTextColor={colors.foregroundMuted}
          autoCapitalize="none"
          autoCorrect={false}
          editable={!saving}
          value={newPath}
          onChangeText={onChangePath}
          style={styles.input}
        />
      )}
      <TextInput
        accessibilityLabel={t("contents")}
        placeholder={t("contents")}
        placeholderTextColor={colors.foregroundMuted}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!saving}
        multiline
        value={contents}
        onChangeText={onChangeContents}
        style={styles.editor}
      />
      {error && (
        <Text accessibilityRole="alert" style={styles.danger}>
          {error.message}
        </Text>
      )}
    </View>
  );
}

function ArtifactPreview({
  path,
  current,
  fetching,
  error,
  styles,
  refresh,
}: {
  path: string | null;
  current?: ArtifactVersion;
  fetching: boolean;
  error: Error | null;
  styles: Styles;
  refresh(): void;
}) {
  const { t } = useWorkflowTranslation();
  return (
    <ScrollView style={styles.scroll} contentContainerStyle={styles.body}>
      {fetching && <Text style={styles.muted}>{t("loading")}</Text>}
      {error && (
        <>
          <Text accessibilityRole="alert" style={styles.danger}>
            {error.message}
          </Text>
          <Button styles={styles} label={t("retryOpen")} onPress={refresh} disabled={fetching} />
        </>
      )}
      {current && <ArtifactText path={path} contents={current.contents} styles={styles} />}
    </ScrollView>
  );
}

function ArtifactText({
  path,
  contents,
  styles,
}: {
  path: string | null;
  contents: string;
  styles: Styles;
}) {
  const { t } = useWorkflowTranslation();
  if (!contents) return <Text style={styles.muted}>{t("empty")}</Text>;
  if (path && /\.(md|markdown)$/i.test(path)) return <Markdown>{contents}</Markdown>;
  return (
    <Text selectable style={styles.code}>
      {contents}
    </Text>
  );
}

function Button({
  styles,
  label,
  onPress,
  value,
  danger,
  disabled,
}: {
  styles: Styles;
  label: string;
  onPress: (value?: string) => void;
  value?: string;
  danger?: boolean;
  disabled?: boolean;
}) {
  const press = useCallback(() => onPress(value), [onPress, value]);
  const style = useMemo(() => [styles.button, disabled && styles.disabled], [styles, disabled]);
  return (
    <Pressable accessibilityRole="button" onPress={press} disabled={disabled} style={style}>
      <Text style={danger ? styles.danger : styles.text}>{label}</Text>
    </Pressable>
  );
}

function createStyles(colors: Colors) {
  const border = { borderColor: colors.border, borderWidth: 1, borderRadius: 8 };
  const code = { fontFamily: "monospace", fontSize: 14, lineHeight: 22, color: colors.foreground };
  const body = {
    alignSelf: "center" as const,
    width: "100%" as const,
    maxWidth: 1120,
    padding: 16,
    gap: 12,
  };
  const input = { ...border, ...code, padding: 12, backgroundColor: colors.surface1 };
  return StyleSheet.create({
    inventory: { maxHeight: 180 },
    card: { ...border, padding: 12, gap: 8, backgroundColor: colors.surface1 },
    headerRow: {
      flexDirection: "row",
      flexWrap: "wrap",
      justifyContent: "space-between",
      alignItems: "center",
      gap: 8,
    },
    heading: { color: colors.foreground, fontSize: 15, fontWeight: "600" },
    row: { flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" },
    button: {
      backgroundColor: colors.surface2,
      paddingHorizontal: 10,
      paddingVertical: 8,
      borderRadius: 6,
      maxWidth: "100%",
    },
    disabled: { opacity: 0.5 },
    text: { color: colors.foreground },
    muted: { color: colors.foregroundMuted },
    danger: { color: colors.statusDanger },
    screen: { flex: 1, minHeight: 0, backgroundColor: colors.surface0 },
    viewerHeader: {
      flexDirection: "row",
      flexWrap: "wrap",
      justifyContent: "space-between",
      alignItems: "center",
      gap: 12,
      padding: 16,
      borderBottomWidth: 1,
      borderColor: colors.border,
    },
    viewerTitle: { color: colors.foreground, fontSize: 18, fontWeight: "600", flexShrink: 1 },
    discardPrompt: { padding: 16, gap: 8, backgroundColor: colors.surface1 },
    scroll: { flex: 1, minHeight: 0 },
    body,
    form: { ...body, flex: 1, minHeight: 0 },
    input,
    editor: { ...input, flex: 1, textAlignVertical: "top" },
    code,
  });
}
