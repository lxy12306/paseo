import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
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
  listArtifacts,
  readArtifact,
  writeArtifact,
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
  workspaceId,
  revision,
  tab,
  theme: { colors },
}: PluginWorkspacePanelProps<z.infer<typeof artifactPanelParams>>) {
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const [state, setState] = useTabState(tab, artifactTabState, { draft: null });
  const [closing, setClosing] = useState(false);
  const [closeError, setCloseError] = useState("");
  const selection = useMemo(() => ({ agentId, runId, path: path ?? null }), [agentId, runId, path]);
  const { id, setModified, setTitle } = tab;
  const modified = state.draft !== null;

  useEffect(() => {
    setTitle(path?.split("/").pop() ?? "New artifact");
  }, [path, setTitle]);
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
  const styles = useMemo(() => createStyles(colors), [colors]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const list = useRpc(listArtifacts);
  const runId = run.id;
  const key = ["workflow-artifacts", agentId, run.id];
  const { data, error, isFetching, refetch } = useQuery({
    queryKey: key,
    queryFn: () => list({ agentId, runId }),
    retry: false,
    networkMode: "always",
  });

  useEffect(() => {
    void refetch();
  }, [refetch, run.status, run.execution?.length]);

  const refresh = useCallback(() => void refetch(), [refetch]);
  const showConfirmation = useCallback(() => setConfirmDelete(true), []);
  const closeConfirmation = useCallback(() => setConfirmDelete(false), []);
  const openFile = useCallback(
    (path?: string) => openArtifact({ agentId, runId, path: path ?? null }),
    [agentId, openArtifact, runId],
  );

  return (
    <View style={styles.card} testID="workflow-shared-directory">
      <View style={styles.headerRow}>
        <Text style={styles.heading}>Shared directory</Text>
        {run.status === "done" && data && !data.directoryDeleted && (
          <Button
            styles={styles}
            label={
              data.directoryDeletionPending
                ? "Retry deleting shared directory"
                : "Delete shared directory"
            }
            danger
            onPress={showConfirmation}
          />
        )}
      </View>
      {data?.directoryDeleted ? (
        <Text style={styles.muted}>Shared directory deleted.</Text>
      ) : (
        <>
          <Text selectable style={styles.muted}>
            {run.sharedDirectory}
          </Text>
          <View style={styles.row}>
            <Button
              styles={styles}
              label="New artifact"
              onPress={openFile}
              disabled={!data || data.directoryDeletionPending}
            />
            <Button
              styles={styles}
              label={isFetching ? "Refreshing…" : "Refresh files"}
              onPress={refresh}
              disabled={isFetching}
            />
          </View>
          {data?.directoryDeletionPending && (
            <Text style={styles.muted}>Shared directory cleanup was interrupted.</Text>
          )}
          {data?.files.length === 0 && !data.directoryDeletionPending && (
            <Text style={styles.muted}>No shared files yet.</Text>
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
      {confirmDelete && run.sharedDirectory && (
        <SharedDirectoryDeleteDialog
          agentId={agentId}
          runId={runId}
          path={run.sharedDirectory}
          colors={colors}
          onClose={closeConfirmation}
        />
      )}
    </View>
  );
}

export function SharedDirectoryDeleteDialog({
  agentId,
  runId,
  path,
  colors,
  onClose,
  onDeleted,
}: {
  agentId: string;
  runId: string;
  path: string;
  colors: Colors;
  onClose(): void;
  onDeleted?(): void;
}) {
  const styles = useMemo(() => createStyles(colors), [colors]);
  const client = useQueryClient();
  const remove = useRpc(deleteSharedDirectory);
  const key = ["workflow-artifacts", agentId, runId];
  const {
    mutate: removeDirectory,
    isPending,
    error,
  } = useMutation({
    networkMode: "always",
    mutationFn: () => remove({ agentId, runId }),
    onSuccess: async () => {
      await client.cancelQueries({ queryKey: key, exact: true });
      client.setQueryData(key, { files: [], directoryDeleted: true });
      onDeleted?.();
      onClose();
    },
    onError: () => void client.invalidateQueries({ queryKey: key, exact: true }),
  });
  const confirm = useCallback(() => removeDirectory(), [removeDirectory]);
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
    <Modal title="Delete shared directory?" open onOpenChange={onOpenChange}>
      <Modal.Content>
        <Text style={styles.text}>
          Permanently delete this run’s shared directory and all files inside it?
        </Text>
        <Text selectable style={styles.muted}>
          {path}
        </Text>
        {error && (
          <Text accessibilityRole="alert" style={styles.danger}>
            {error.message}
          </Text>
        )}
        <View style={styles.row}>
          <Button styles={styles} label="Cancel" onPress={close} disabled={isPending} />
          <Button
            styles={styles}
            label={isPending ? "Deleting…" : "Delete directory"}
            danger
            onPress={confirm}
            disabled={isPending}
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

export function ArtifactViewer({
  selection,
  openRevision,
  savedDraft,
  colors,
  onClose,
  onDraftChange,
}: {
  selection: ArtifactSelection;
  openRevision?: number;
  savedDraft: SavedArtifactDraft | null;
  colors: Colors;
  onClose: () => void;
  onDraftChange(draft: SavedArtifactDraft | null): void;
}) {
  const { agentId, runId, path } = selection;
  const styles = useMemo(() => createStyles(colors), [colors]);
  const read = useRpc(readArtifact);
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
  const key = ["workflow-artifact", agentId, runId, path];
  const preview = useQuery({
    queryKey: key,
    queryFn: path === null ? skipToken : () => read({ agentId, runId, path }),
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
    if (path !== null) refresh();
  }, [openRevision, path, refresh]);
  const current =
    preview.isFetchedAfterMount && !preview.isFetching && preview.isSuccess
      ? preview.data
      : undefined;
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
      void client.invalidateQueries({
        queryKey: ["workflow-artifacts", agentId, runId],
        exact: true,
      });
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
        onClose();
      } else {
        resetSave();
        refresh();
      }
    },
    [onClose, refresh, resetSave, updateDraft],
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
    if (!discard && draft) saveDraft(draft);
  }, [discard, draft, saveDraft]);

  return (
    <View style={styles.screen} testID="workflow-artifact-pane">
      <View style={styles.viewerHeader}>
        <Text accessibilityRole="header" style={styles.viewerTitle} selectable>
          {path ?? "New artifact"}
        </Text>
        <View style={styles.row}>
          {draft && (
            <>
              {path !== null && (
                <Button
                  styles={styles}
                  label="Cancel edit"
                  onPress={cancelEdit}
                  disabled={saving || Boolean(discard)}
                />
              )}
              <Button
                styles={styles}
                label={saving ? "Saving…" : "Save artifact"}
                onPress={save}
                disabled={saving || Boolean(discard) || (path === null && !draft.name.trim())}
              />
            </>
          )}
          {!draft && current && <Button styles={styles} label="Edit artifact" onPress={edit} />}
          <Button styles={styles} label="Close artifact" onPress={close} disabled={saving} />
        </View>
      </View>
      {discard && (
        <View style={styles.discardPrompt}>
          <Text accessibilityRole="alert" style={styles.text}>
            This artifact has unsaved changes.
          </Text>
          <View style={styles.row}>
            <Button styles={styles} label="Keep editing" onPress={keepEditing} />
            <Button
              styles={styles}
              label="Discard draft"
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
          saving={saving || Boolean(discard)}
          error={saveError}
          styles={styles}
          colors={colors}
          onChangePath={changeName}
          onChangeContents={changeContents}
        />
      ) : (
        <ArtifactPreview
          path={path}
          current={current}
          fetching={preview.isFetching}
          error={preview.error}
          styles={styles}
          refresh={refresh}
        />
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
  return (
    <View style={styles.form}>
      {isNew && (
        <TextInput
          accessibilityLabel="Artifact path"
          placeholder="Artifact path"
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
        accessibilityLabel="Artifact contents"
        placeholder="Artifact contents"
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
  return (
    <ScrollView style={styles.scroll} contentContainerStyle={styles.body}>
      {fetching && <Text style={styles.muted}>Loading artifact…</Text>}
      {error && (
        <>
          <Text accessibilityRole="alert" style={styles.danger}>
            {error.message}
          </Text>
          <Button
            styles={styles}
            label="Retry opening file"
            onPress={refresh}
            disabled={fetching}
          />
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
  if (!contents) return <Text style={styles.muted}>This file is empty.</Text>;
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
