/* eslint-disable complexity, max-nested-callbacks, react-perf/jsx-no-new-function-as-prop, react-perf/jsx-no-new-object-as-prop -- The workflow manager renders inline controls bound to the current management view. */
import { useWorkflowTranslation } from "./workflow-messages.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useRpc, useSubscription, type PluginAgentPanelProps } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { z } from "zod";
import {
  applyWorkflowFileAction,
  listWorkflowFiles,
  sharedCleanupStep,
  type Run,
  listWorkflowHistory,
  openWorkflow,
  openWorkflowDocument,
  observeWorkflowManagement,
  previewWorkflowFileAction,
  readWorkflowDocument,
  readWorkflowHistoryPage,
  readWorkflowManagement,
  readWorkflowManagementState,
  type WorkflowDocumentState,
  rerunWorkflow,
  setWorkflowFavorite,
  writeWorkflowManagementState,
  type ReplaceWorkflowReview,
  type WorkflowDocumentSummary,
  type WorkflowHistoryEntry,
  type WorkflowManagementView,
  type WorkflowOpenSource,
  type WorkflowTemplateEntry,
} from "../shared/contracts.js";
import { SharedDirectoryDeleteDialog, useDirectory } from "./shared-artifacts.js";

type Colors = PluginAgentPanelProps["theme"]["colors"];
type Styles = ReturnType<typeof makeStyles>;
type Files = z.infer<typeof listWorkflowFiles.output>;
type History = z.infer<typeof listWorkflowHistory.output>;

interface LibraryProps {
  agentId: string;
  colors: Colors;
  disabled?: boolean;
  review?: ReplaceWorkflowReview;
  alwaysOpen?: boolean;
  historyRun?: Run | null;
  onOpened?(): void;
  onOpeningChange?(opening: boolean): void;
}

export function WorkflowLibrary({
  agentId,
  colors,
  disabled,
  review,
  alwaysOpen,
  historyRun,
  onOpened,
  onOpeningChange,
}: LibraryProps) {
  const { t } = useWorkflowTranslation();
  const [expanded, setExpanded] = useState(false);
  const [opening, setOpening] = useState(false);
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const toggle = useCallback(() => setExpanded((current) => !current), []);
  const close = useCallback(() => {
    setExpanded(false);
    onOpened?.();
  }, [onOpened]);

  const changeOpening = useCallback(
    (pending: boolean) => {
      setOpening(pending);
      onOpeningChange?.(pending);
    },
    [onOpeningChange],
  );

  return (
    <View style={styles.section}>
      {!alwaysOpen && (
        <View style={styles.row}>
          <LibraryButton
            styles={styles}
            label={expanded ? t("closeBrowser") : t("openWorkflow")}
            disabled={opening || (disabled && !expanded)}
            action={toggle}
          />
        </View>
      )}
      {(alwaysOpen || expanded) && (
        <Browser
          historyRun={historyRun}
          agentId={agentId}
          styles={styles}
          colors={colors}
          disabled={disabled}
          review={review}
          close={close}
          opening={opening}
          changeOpening={changeOpening}
        />
      )}
    </View>
  );
}

function historyVersion(run?: Run | null) {
  return run && [run.id, run.status, sharedCleanupStep(run)?.status].join("/");
}

function Browser({
  historyRun,
  agentId,
  styles,
  colors,
  disabled,
  review,
  close,
  opening,
  changeOpening,
}: Pick<LibraryProps, "agentId" | "disabled" | "review" | "historyRun"> & {
  styles: Styles;
  colors: Colors;
  close(): void;
  opening: boolean;
  changeOpening(opening: boolean): void;
}) {
  const { t } = useWorkflowTranslation();
  const filesRpc = useRpc(listWorkflowFiles);
  const historyRpc = useRpc(listWorkflowHistory);
  const openRpc = useRpc(openWorkflow);
  const [tab, setTab] = useState<"files" | "recent">("recent");
  const [directory, setDirectory] = useState("");
  const [sourceDirectory, setSourceDirectory] = useState<string>();
  const [folder, setFolder] = useState("");
  const [files, setFiles] = useState<Files>();
  const [history, setHistory] = useState<History>();
  const [manual, setManual] = useState("");
  const [error, setError] = useState("");
  const showFiles = useCallback(() => setTab("files"), []);
  const showRecent = useCallback(() => setTab("recent"), []);

  useEffect(() => {
    if (tab !== "files") return;
    let current = true;
    setError("");
    setFiles(undefined);
    void filesRpc({ agentId, directory, sourceDirectory })
      .then((result) => (current ? setFiles(result) : undefined))
      .catch((failure: unknown) => {
        if (current) setError(failure instanceof Error ? failure.message : String(failure));
      });
    return () => {
      current = false;
    };
  }, [agentId, directory, filesRpc, sourceDirectory, tab]);

  const version = historyVersion(historyRun);
  useEffect(() => {
    if (tab !== "recent") return;
    let current = true;
    setError("");
    setHistory(undefined);
    void historyRpc({ agentId })
      .then((result) => (current ? setHistory(result) : undefined))
      .catch((failure: unknown) => {
        if (current) setError(failure instanceof Error ? failure.message : String(failure));
      });
    return () => {
      current = false;
    };
  }, [agentId, historyRpc, tab, version]);

  const open = useCallback(
    (source: WorkflowOpenSource) => {
      changeOpening(true);
      setError("");
      void openRpc({ agentId, source, review })
        .then(close)
        .catch((failure: unknown) => {
          setError(failure instanceof Error ? failure.message : String(failure));
        })
        .finally(() => changeOpening(false));
    },
    [agentId, changeOpening, close, openRpc, review],
  );
  const canonicalRoot = files?.sourceDirectory ?? sourceDirectory;
  const openFile = useCallback(
    (path: string) => open({ kind: "file", path, sourceDirectory: canonicalRoot }),
    [canonicalRoot, open],
  );
  const openRecent = useCallback((runId: string) => open({ kind: "history", runId }), [open]);
  const openManual = useCallback(
    () => open({ kind: "file", path: manual.trim(), sourceDirectory, directory }),
    [directory, manual, open, sourceDirectory],
  );
  const changeDirectory = useCallback((next: string) => {
    setDirectory(next);
    setManual("");
  }, []);
  const browse = useCallback((nextFolder?: string) => {
    setSourceDirectory(nextFolder);
    setFolder(nextFolder ?? "");
    setDirectory("");
    setManual("");
  }, []);
  const browseFolder = useCallback(() => browse(folder.trim()), [browse, folder]);
  const browseWorkspace = useCallback(() => browse(), [browse]);
  const moveUp = useCallback(() => {
    if (files?.parent !== undefined) changeDirectory(files.parent);
    else if (files?.rootParent) browse(files.rootParent);
  }, [browse, changeDirectory, files]);
  const currentFolder = [canonicalRoot ?? t("workspace"), files?.directory]
    .filter(Boolean)
    .join(" / ");
  const blocked = disabled || opening;

  return (
    <View style={styles.card}>
      <View style={styles.row}>
        <LibraryButton
          styles={styles}
          label={t("workflowFiles")}
          selected={tab === "files"}
          action={showFiles}
        />
        <LibraryButton
          styles={styles}
          label={t("recent")}
          selected={tab === "recent"}
          action={showRecent}
        />
      </View>
      {tab === "files" ? (
        <>
          <View style={styles.row}>
            <TextInput
              accessibilityLabel={t("folder")}
              placeholder={t("folder")}
              placeholderTextColor={styles.muted.color}
              style={styles.input}
              value={folder}
              onChangeText={setFolder}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <LibraryButton
              styles={styles}
              label={t("browse")}
              disabled={opening || !folder.trim()}
              action={browseFolder}
            />
            {sourceDirectory && (
              <LibraryButton
                styles={styles}
                label={t("useWorkspace")}
                disabled={opening}
                action={browseWorkspace}
              />
            )}
          </View>
          <View style={styles.row}>
            {(files?.parent !== undefined || files?.rootParent) && (
              <LibraryButton
                styles={styles}
                label={t("parent")}
                disabled={opening}
                action={moveUp}
              />
            )}
            <Text selectable style={styles.muted}>
              {currentFolder}
            </Text>
          </View>
          <FileEntries
            styles={styles}
            files={files}
            disabled={blocked}
            loadFolder={changeDirectory}
            openFile={openFile}
          />
          <View style={styles.row}>
            <TextInput
              accessibilityLabel={t("filePath")}
              placeholder={t("within")}
              placeholderTextColor={styles.muted.color}
              style={styles.input}
              value={manual}
              onChangeText={setManual}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <LibraryButton
              styles={styles}
              label={t("openFile")}
              disabled={blocked || !manual.trim()}
              action={openManual}
            />
          </View>
        </>
      ) : (
        <HistoryEntries
          agentId={agentId}
          styles={styles}
          colors={colors}
          history={history}
          disabled={blocked}
          currentRunId={review?.runId}
          openRecent={openRecent}
        />
      )}
      {opening && (
        <Text accessibilityLiveRegion="polite" style={styles.muted}>
          {t("opening")}
        </Text>
      )}
      {Boolean(error) && (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      )}
    </View>
  );
}

function FileEntries({
  styles,
  files,
  disabled,
  loadFolder,
  openFile,
}: {
  styles: Styles;
  files?: Files;
  disabled?: boolean;
  loadFolder(path: string): void;
  openFile(path: string): void;
}) {
  const { t } = useWorkflowTranslation();
  if (!files) return null;
  if (files.entries.length === 0) return <Text style={styles.muted}>{t("noFolders")}</Text>;
  return (
    <View style={styles.entries}>
      {files.entries.map(({ kind, name, path, workflowRole }) => (
        <LibraryRow
          key={path}
          styles={styles}
          title={
            kind === "folder"
              ? name + "/"
              : name +
                (workflowRole
                  ? " · " + t(workflowRole === "entry" ? "versionEntry" : "versionHelper")
                  : "")
          }
          value={path}
          disabled={disabled || workflowRole === "helper"}
          select={kind === "folder" ? loadFolder : openFile}
        />
      ))}
    </View>
  );
}

function HistoryEntries({
  agentId,
  styles,
  colors,
  history,
  disabled,
  currentRunId,
  openRecent,
}: {
  agentId: string;
  styles: Styles;
  colors: Colors;
  history?: History;
  disabled?: boolean;
  currentRunId?: string;
  openRecent(runId: string): void;
}) {
  const { t } = useWorkflowTranslation();
  if (!history) return null;
  const previous = history.workflows.filter(({ runId }) => runId !== currentRunId);
  if (previous.length === 0) return <Text style={styles.muted}>{t("noHistory")}</Text>;
  return (
    <View style={styles.entries}>
      {previous.map((entry) => (
        <HistoricalWorkflowRow
          key={entry.runId}
          agentId={agentId}
          styles={styles}
          colors={colors}
          entry={entry}
          disabled={disabled}
          select={openRecent}
        />
      ))}
    </View>
  );
}

function HistoricalWorkflowRow({
  agentId,
  styles,
  colors,
  entry,
  disabled,
  select,
}: {
  agentId: string;
  styles: Styles;
  colors: Colors;
  entry: History["workflows"][number];
  disabled?: boolean;
  select(runId: string): void;
}) {
  const { t, locale } = useWorkflowTranslation();
  const [confirm, setConfirm] = useState(false);
  const deleted = useDirectory(agentId, entry.runId, false).data?.directoryDeleted;
  const showDelete = useCallback(() => setConfirm(true), []);
  const closeDelete = useCallback(() => setConfirm(false), []);
  const { runId, request, path, sharedDirectory, startedAt, status } = entry;
  const title = path ?? request;
  return (
    <View style={styles.historyEntry}>
      <LibraryRow
        styles={styles}
        title={title}
        value={runId}
        detail={[
          t(`status.${status === "done" ? (entry.outcome ?? status) : status}`),
          startedAt && new Date(startedAt).toLocaleString(locale),
        ]
          .filter(Boolean)
          .join(" · ")}
        disabled={disabled}
        select={select}
      />
      {entry.cleanupError && !deleted && (
        <Text accessibilityRole="alert" style={styles.muted}>
          {entry.cleanupError}
        </Text>
      )}
      {sharedDirectory && !deleted && (
        <View style={styles.row}>
          <LibraryButton
            styles={styles}
            label={t("delete")}
            accessibilityLabel={t("deleteFor", { title })}
            action={showDelete}
          />
        </View>
      )}
      {deleted && <Text style={styles.muted}>{t("deleted")}</Text>}
      {confirm && sharedDirectory && !deleted && (
        <SharedDirectoryDeleteDialog
          agentId={agentId}
          runId={runId}
          path={sharedDirectory}
          colors={colors}
          onClose={closeDelete}
        />
      )}
    </View>
  );
}

function LibraryRow({
  styles,
  title,
  value,
  detail,
  disabled,
  select,
}: {
  styles: Styles;
  title: string;
  value: string;
  detail?: string;
  disabled?: boolean;
  select(value: string): void;
}) {
  const press = useCallback(() => select(value), [select, value]);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      disabled={disabled}
      onPress={press}
      style={styles.entry}
    >
      <Text numberOfLines={1} style={styles.text}>
        {title}
      </Text>
      {detail && <Text style={styles.muted}>{detail}</Text>}
    </Pressable>
  );
}

function LibraryButton({
  styles,
  label,
  accessibilityLabel,
  selected,
  disabled,
  action,
}: {
  styles: Styles;
  label: string;
  accessibilityLabel?: string;
  selected?: boolean;
  disabled?: boolean;
  action(): void;
}) {
  const surface = useMemo(
    () => [styles.button, selected && styles.selected, disabled && styles.disabled],
    [styles, selected, disabled],
  );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      disabled={disabled}
      onPress={action}
      style={surface}
    >
      <Text style={styles.text}>{label}</Text>
    </Pressable>
  );
}

export function makeStyles(colors: Colors) {
  return StyleSheet.create({
    section: { gap: 8 },
    card: {
      gap: 10,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 8,
      padding: 10,
      backgroundColor: colors.surface1,
    },
    row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
    entries: { gap: 4 },
    historyEntry: { gap: 6 },
    entry: {
      borderColor: colors.border,
      backgroundColor: colors.surface0,
      borderBottomWidth: 1,
      padding: 8,
      gap: 2,
    },
    button: {
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 6,
      padding: 8,
      backgroundColor: colors.surface2,
    },
    selected: { borderColor: colors.accent },
    disabled: { opacity: 0.5 },
    text: { color: colors.foreground },
    muted: { color: colors.foregroundMuted },
    error: { color: colors.statusDanger },
    input: {
      flexGrow: 1,
      minWidth: 140,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 6,
      padding: 8,
      color: colors.foreground,
    },
  });
}

// Management state shared by the desktop sidebar, compact sheet and library tab.
export interface WorkflowManagerDialog {
  action: "copy" | "rename" | "delete";
  path: string;
  targetPath: string;
  impact: string;
  confirmation?: string;
  conflict?: boolean;
  error?: string;
  preservingHistory: boolean;
}

function documentIdentityFields(
  source: Partial<
    Pick<
      WorkflowDocumentSummary,
      | "path"
      | "name"
      | "templateKey"
      | "sourceDirectory"
      | "resolvedPath"
      | "versionDigest"
      | "origin"
      | "runId"
    >
  >,
): Partial<WorkflowDocumentState> {
  const fields: Partial<WorkflowDocumentState> = {};
  if (typeof source.path === "string") fields.path = source.path;
  if (typeof source.name === "string") fields.name = source.name;
  if (typeof source.templateKey === "string") fields.templateKey = source.templateKey;
  if (typeof source.sourceDirectory === "string") fields.sourceDirectory = source.sourceDirectory;
  if (typeof source.resolvedPath === "string") fields.resolvedPath = source.resolvedPath;
  if (typeof source.versionDigest === "string") fields.versionDigest = source.versionDigest;
  if (source.origin) fields.origin = source.origin;
  if (typeof source.runId === "string") fields.runId = source.runId;
  return fields;
}

function mergeManagedDocuments(
  current: WorkflowDocumentSummary[],
  incoming: WorkflowDocumentSummary[],
) {
  const byId = new Map(incoming.map((doc) => [doc.documentId, doc]));
  for (const doc of current) {
    const next = byId.get(doc.documentId);
    if (!next) {
      if (doc.dirty) byId.set(doc.documentId, doc);
      continue;
    }
    const localNewer = (doc.updatedAt ?? 0) > (next.updatedAt ?? 0);
    if (localNewer && (doc.dirty || !next.dirty))
      byId.set(doc.documentId, { ...doc, ...documentIdentityFields(next) });
  }
  const ordered: WorkflowDocumentSummary[] = [];
  const seen = new Set<string>();
  for (const doc of current) {
    const merged = byId.get(doc.documentId);
    if (!merged || seen.has(doc.documentId)) continue;
    ordered.push(merged);
    seen.add(doc.documentId);
  }
  for (const doc of incoming) {
    if (seen.has(doc.documentId)) continue;
    ordered.push(doc);
    seen.add(doc.documentId);
  }
  return ordered;
}

export function useWorkflowManager(agentId: string) {
  const readRpc = useRpc(readWorkflowManagement);
  const readState = useRpc(readWorkflowManagementState);
  const persist = useRpc(writeWorkflowManagementState);
  const openRpc = useRpc(openWorkflowDocument);
  const readDocRpc = useRpc(readWorkflowDocument);
  const favoriteRpc = useRpc(setWorkflowFavorite);
  const previewRpc = useRpc(previewWorkflowFileAction);
  const applyRpc = useRpc(applyWorkflowFileAction);
  const historyRpc = useRpc(readWorkflowHistoryPage);
  const rerunRpc = useRpc(rerunWorkflow);
  const [view, setView] = useState<WorkflowManagementView>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [closeConfirm, setCloseConfirm] = useState<string | undefined>();
  const [dialog, setDialog] = useState<WorkflowManagerDialog | undefined>();
  const [historyView, setHistoryView] = useState<
    { runId: string; path: string; source: string; digest: string; origin: string } | undefined
  >();
  const [historyPages, setHistoryPages] = useState<
    Record<string, { entries: WorkflowHistoryEntry[]; nextCursor?: string; total: number }>
  >({});
  const revision = useRef(0);
  const viewRef = useRef<WorkflowManagementView | undefined>(undefined);
  viewRef.current = view;
  const [activeDraft, setDetail] = useState<WorkflowDocumentState>();
  const local = useRef(new Map<string, WorkflowDocumentState>());
  const acceptedIdentities = useRef(new Map<string, Partial<WorkflowDocumentState>>());
  const applyAcceptedIdentities = useCallback(
    (documents: WorkflowDocumentSummary[]) => {
      const fieldsById = new Map<string, Partial<WorkflowDocumentState>>();
      for (const incoming of documents) {
        const fields = documentIdentityFields(incoming);
        if (Object.keys(fields).length === 0) continue;
        acceptedIdentities.current.set(incoming.documentId, fields);
        fieldsById.set(incoming.documentId, fields);
        const cached = local.current.get(incoming.documentId);
        if (cached && cached.owner === agentId) {
          local.current.set(incoming.documentId, { ...cached, ...fields });
        }
      }
      if (fieldsById.size) {
        setDetail((current) => {
          if (!current) return current;
          const fields = fieldsById.get(current.documentId);
          return fields ? { ...current, ...fields } : current;
        });
      }
    },
    [agentId],
  );
  // Document edits and tab changes share one optimistic revision on disk.
  const writes = useRef(Promise.resolve());
  const writeRpc = useCallback(
    (input: Parameters<typeof persist>[0]) => {
      const result = writes.current.then(() => {
        const payload = input.documents?.length
          ? {
              ...input,
              documents: input.documents.map((document) => {
                const identity = acceptedIdentities.current.get(document.documentId);
                if (!identity) return document;
                const cached = local.current.get(document.documentId);
                if (cached) local.current.set(document.documentId, { ...cached, ...identity });
                return { ...document, ...identity };
              }),
            }
          : input;
        return persist({ ...payload, expectedRevision: revision.current });
      });
      writes.current = result.then(
        ({ state }) => {
          const previousRevision = revision.current;
          revision.current = Math.max(previousRevision, state.revision);
          if (state.revision >= previousRevision && Array.isArray(state.documents))
            applyAcceptedIdentities(state.documents);
          setView((current) =>
            current &&
            current.workspaceId === state.workspaceId &&
            current.revision < state.revision
              ? { ...current, revision: state.revision }
              : current,
          );
          return undefined;
        },
        () => undefined,
      );
      return result;
    },
    [applyAcceptedIdentities, persist],
  );
  const selectedId = view?.selectedDocumentId;
  const workspaceId = view?.workspaceId;
  useEffect(() => {
    if (!selectedId || !workspaceId) {
      setDetail(undefined);
      return;
    }
    const cached = local.current.get(selectedId);
    if (cached) {
      setDetail(cached);
      return;
    }
    let current = true;
    void readState({ agentId })
      .then(({ state }) => {
        if (!current || !state || state.workspaceId !== workspaceId) return;
        if (typeof state.revision === "number" && state.revision < revision.current) return;
        if (local.current.has(selectedId)) return;
        const doc = state.documents.find(
          (item) => item.documentId === selectedId && item.owner === agentId,
        );
        if (doc?.source === undefined || !doc.digest) return;
        const loaded = {
          ...doc,
          baseline: doc.baseline === doc.digest ? doc.source : (doc.baseline ?? doc.source),
          dirty: doc.dirty === true,
        };
        acceptedIdentities.current.set(selectedId, documentIdentityFields(doc));
        local.current.set(selectedId, loaded);
        return setDetail(loaded);
      })
      .catch((failure) => {
        if (current) setError(failure instanceof Error ? failure.message : String(failure));
      });
    return () => {
      current = false;
    };
  }, [agentId, readState, selectedId, workspaceId]);
  const changeDocument = useCallback(
    (change: {
      documentId?: string;
      source?: string;
      baseline?: string;
      dirty?: boolean;
      selection?: string | null;
      expanded?: string[];
      viewport?: WorkflowDocumentState["viewport"];
    }) => {
      if (!workspaceId || !selectedId || change.documentId !== selectedId) return;
      const cached = local.current.get(selectedId);
      if (!cached) return;
      const identity = acceptedIdentities.current.get(selectedId);
      const previous = identity ? { ...cached, ...identity } : cached;
      const next = {
        ...previous,
        ...change,
        documentId: selectedId,
        selection: change.selection === null ? undefined : (change.selection ?? previous.selection),
      };
      // An initial editor sync reports clean with the same source; keep a persisted dirty draft.
      if (previous.dirty && change.dirty === false && next.source === previous.source)
        next.dirty = true;
      if (
        next.source === previous.source &&
        next.dirty === previous.dirty &&
        next.selection === previous.selection &&
        next.expanded === previous.expanded &&
        next.viewport?.zoom === previous.viewport?.zoom &&
        next.viewport?.pan.x === previous.viewport?.pan.x &&
        next.viewport?.pan.y === previous.viewport?.pan.y
      )
        return;
      next.updatedAt = Date.now();
      local.current.set(selectedId, next);
      setDetail(next);
      setView(
        (current) =>
          current && {
            ...current,
            documents: current.documents.map((doc) => (doc.documentId === selectedId ? next : doc)),
            counts: {
              ...current.counts,
              unsaved: current.documents.filter((doc) =>
                doc.documentId === selectedId ? next.dirty : doc.dirty,
              ).length,
            },
          },
      );
      void writeRpc({
        agentId,
        workspaceId,
        expectedRevision: revision.current,
        documents: [next],
      }).catch((failure) => {
        setError(failure instanceof Error ? failure.message : String(failure));
      });
    },
    [agentId, workspaceId, selectedId, writeRpc],
  );
  const mounted = useRef(true);
  const openSequence = useRef(0);
  const historySequence = useRef(0);
  const reloadSequence = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const reload = useCallback(async () => {
    const sequence = ++reloadSequence.current;
    try {
      const result = (await readRpc({ agentId })) as Partial<WorkflowManagementView>;
      if (!mounted.current || sequence !== reloadSequence.current) return;
      if (result && Array.isArray(result.templates) && Array.isArray(result.documents)) {
        const next = result as WorkflowManagementView;
        const currentView = viewRef.current;
        if (
          currentView &&
          (currentView.workspaceId !== next.workspaceId ||
            next.revision < Math.max(currentView.revision, revision.current))
        )
          return;
        applyAcceptedIdentities(next.documents);
        setView((current) => {
          if (!current) return next;
          if (current.workspaceId !== next.workspaceId || next.revision < current.revision)
            return current;
          const documents = mergeManagedDocuments(current.documents, next.documents);
          const ids = new Set(documents.map((doc) => doc.documentId));
          const openOrder = next.openOrder.filter((id) => ids.has(id));
          const merged: WorkflowManagementView = {
            ...current,
            ...next,
            documents,
            openOrder,
            counts: { ...next.counts, unsaved: documents.filter((doc) => doc.dirty).length },
          };
          if (next.selectedDocumentId && ids.has(next.selectedDocumentId))
            merged.selectedDocumentId = next.selectedDocumentId;
          else delete merged.selectedDocumentId;
          return merged;
        });
        revision.current = Math.max(revision.current, next.revision);
      }
    } catch (failure) {
      if (mounted.current && sequence === reloadSequence.current)
        setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, [agentId, applyAcceptedIdentities, readRpc]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useSubscription(observeWorkflowManagement, { agentId }, (event) => {
    if (!event || typeof event.revision !== "number" || event.workspaceId !== workspaceId) return;
    const currentView = viewRef.current;
    if (
      currentView &&
      (currentView.workspaceId !== event.workspaceId ||
        event.revision < Math.max(currentView.revision, revision.current))
    )
      return;
    if (event.documents) applyAcceptedIdentities(event.documents);
    setView((current) => {
      if (
        !current ||
        current.workspaceId !== event.workspaceId ||
        event.revision < Math.max(current.revision, revision.current)
      )
        return current;
      const documents = event.documents
        ? mergeManagedDocuments(current.documents, event.documents)
        : current.documents;
      const ids = new Set(documents.map((doc) => doc.documentId));
      const next: WorkflowManagementView = {
        ...current,
        revision: Math.max(current.revision, event.revision),
        documents,
        openOrder: current.openOrder.filter((id) => ids.has(id)),
        counts: {
          ...(event.counts ?? current.counts),
          unsaved: documents.filter((doc) => doc.dirty).length,
        },
      };
      if (!current.selectedDocumentId || ids.has(current.selectedDocumentId))
        if (current.selectedDocumentId) next.selectedDocumentId = current.selectedDocumentId;
        else delete next.selectedDocumentId;
      else delete next.selectedDocumentId;
      return next;
    });
    revision.current = Math.max(revision.current, event.revision);
  });

  const mergeState = useCallback(
    (state: {
      workspaceId?: string;
      revision: number;
      documents: WorkflowDocumentSummary[];
      openOrder: string[];
      selectedDocumentId?: string;
      favorites?: { templateKey: string; path: string }[];
    }) => {
      const currentView = viewRef.current;
      if (state.workspaceId && currentView && state.workspaceId !== currentView.workspaceId) return;
      if (state.revision < Math.max(currentView?.revision ?? 0, revision.current)) return;
      applyAcceptedIdentities(state.documents);
      setView((current) => {
        if (!current) return current;
        if (state.workspaceId && state.workspaceId !== current.workspaceId) return current;
        if (state.revision < current.revision) return current;
        const favoriteKeys = new Set(
          (
            state.favorites ??
            current.templates
              .filter((t) => t.favorite)
              .map((t) => ({ templateKey: t.templateKey, path: t.path }))
          ).map((item) => item.templateKey),
        );
        const documents = mergeManagedDocuments(current.documents, state.documents);
        const ids = new Set(documents.map((doc) => doc.documentId));
        const next: WorkflowManagementView = {
          ...current,
          revision: state.revision,
          documents,
          openOrder: state.openOrder.filter((id) => ids.has(id)),
          templates: current.templates.map((template) => ({
            ...template,
            favorite: favoriteKeys.has(template.templateKey),
          })),
          counts: { ...current.counts, unsaved: documents.filter((doc) => doc.dirty).length },
        };
        if (state.selectedDocumentId && ids.has(state.selectedDocumentId))
          next.selectedDocumentId = state.selectedDocumentId;
        else delete next.selectedDocumentId;
        return next;
      });
      revision.current = Math.max(revision.current, state.revision);
    },
    [applyAcceptedIdentities],
  );

  const selectDocument = useCallback(
    async (documentId: string) => {
      if (!view) return;
      setView((current) => (current ? { ...current, selectedDocumentId: documentId } : current));
      try {
        const result = (await writeRpc({
          agentId,
          workspaceId: view.workspaceId,
          expectedRevision: revision.current,
          selectedDocumentId: documentId,
        })) as { state?: Parameters<typeof mergeState>[0] };
        if (result?.state) mergeState(result.state);
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    },
    [agentId, mergeState, view, writeRpc],
  );

  const removeDocument = useCallback(
    async (documentId: string) => {
      if (!view) return;
      local.current.delete(documentId);
      const remaining = view.openOrder.filter((id) => id !== documentId);
      const nextSelected =
        view.selectedDocumentId === documentId ? remaining.at(-1) : view.selectedDocumentId;
      setView((current) =>
        current
          ? {
              ...current,
              documents: current.documents.filter((doc) => doc.documentId !== documentId),
              openOrder: remaining,
              selectedDocumentId: nextSelected,
              counts: {
                ...current.counts,
                unsaved: current.documents.filter(
                  (doc) => doc.dirty && doc.documentId !== documentId,
                ).length,
              },
            }
          : current,
      );
      try {
        const result = (await writeRpc({
          agentId,
          workspaceId: view.workspaceId,
          expectedRevision: revision.current,
          openOrder: remaining,
          removeDocuments: [documentId],
          selectedDocumentId: nextSelected ?? null,
        })) as { state?: Parameters<typeof mergeState>[0] };
        if (result?.state) mergeState(result.state);
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    },
    [agentId, mergeState, view, writeRpc],
  );

  const closeDocument = useCallback(
    (documentId: string) => {
      const doc = view?.documents.find((item) => item.documentId === documentId);
      if (doc?.dirty) {
        setCloseConfirm(documentId);
        return Promise.resolve();
      }
      return removeDocument(documentId);
    },
    [removeDocument, view],
  );
  const cancelClose = useCallback(() => setCloseConfirm(undefined), []);
  const confirmClose = useCallback(async () => {
    const id = closeConfirm;
    setCloseConfirm(undefined);
    if (id) await removeDocument(id);
  }, [closeConfirm, removeDocument]);

  const openTemplate = useCallback(
    async (template: { path: string; templateKey?: string }) => {
      setBusy(true);
      setError("");
      setNotice("");
      const sequence = ++openSequence.current;
      try {
        const result = (await openRpc({
          agentId,
          source: {
            kind: "template",
            path: template.path,
            ...(template.templateKey ? { templateKey: template.templateKey } : {}),
          },
          expectedRevision: revision.current,
        })) as {
          notice?: string;
          versionChanged?: boolean;
          documentId?: string;
          revision?: number;
        };
        if (sequence !== openSequence.current) return;
        if (result?.notice) setNotice(result.notice);
        else if (result?.versionChanged) setNotice("versionChanged");
        await reload();
      } catch (failure) {
        if (sequence === openSequence.current)
          setError(failure instanceof Error ? failure.message : String(failure));
      } finally {
        if (sequence === openSequence.current) setBusy(false);
      }
    },
    [agentId, openRpc, reload],
  );

  const viewHistory = useCallback(
    async (runId: string) => {
      setError("");
      const sequence = ++historySequence.current;
      try {
        const detail = (await readDocRpc({
          agentId,
          source: { kind: "history", runId, mode: "view" },
        })) as { runId?: string; path?: string; source?: string; digest?: string; origin?: string };
        // A late response for another run must not replace the visible snapshot.
        if (sequence !== historySequence.current) return;
        if (typeof detail?.source === "string")
          setHistoryView({
            runId: runId,
            path: detail.path ?? "",
            source: detail.source,
            digest: detail.digest ?? "",
            origin: detail.origin ?? "history-view",
          });
      } catch (failure) {
        if (sequence === historySequence.current)
          setError(failure instanceof Error ? failure.message : String(failure));
      }
    },
    [agentId, readDocRpc],
  );
  const closeHistoryView = useCallback(() => setHistoryView(undefined), []);

  const createDraftFromHistory = useCallback(
    async (runId: string) => {
      setBusy(true);
      setError("");
      try {
        const result = (await openRpc({
          agentId,
          source: { kind: "history", runId, mode: "draft" },
          expectedRevision: revision.current,
        })) as { documentId?: string; notice?: string };
        if (result?.notice) setNotice(result.notice);
        await reload();
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : String(failure));
      } finally {
        setBusy(false);
      }
    },
    [agentId, openRpc, reload],
  );

  const openCurrent = useCallback(
    async (runId?: string) => {
      setBusy(true);
      setError("");
      try {
        const result = (await openRpc({
          agentId,
          source: { kind: "current", ...(runId ? { runId } : {}) },
          expectedRevision: revision.current,
        })) as { documentId?: string; notice?: string };
        if (result?.notice) setNotice(result.notice);
        await reload();
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : String(failure));
      } finally {
        setBusy(false);
      }
    },
    [agentId, openRpc, reload],
  );

  const startRun = useCallback(
    async (runId: string) => {
      setBusy(true);
      setError("");
      try {
        await rerunRpc({ agentId, runId });
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : String(failure));
      } finally {
        setBusy(false);
      }
    },
    [agentId, rerunRpc],
  );

  const toggleFavorite = useCallback(
    async (
      template: Pick<WorkflowTemplateEntry, "templateKey" | "path" | "name">,
      favorite: boolean,
    ) => {
      if (!view) return;
      setError("");
      try {
        const result = (await favoriteRpc({
          agentId,
          workspaceId: view.workspaceId,
          templateKey: template.templateKey,
          favorite,
          path: template.path,
          name: template.name,
          expectedRevision: revision.current,
        })) as { state?: Parameters<typeof mergeState>[0] };
        if (result?.state) mergeState(result.state);
        else await reload();
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    },
    [agentId, favoriteRpc, mergeState, reload, view],
  );

  const previewFile = useCallback(
    async (action: "copy" | "rename" | "delete", path: string, targetPath = "") => {
      if (!view) return;
      setError("");
      try {
        const result = (await previewRpc({
          agentId,
          workspaceId: view.workspaceId,
          action,
          path,
          ...(targetPath ? { targetPath } : {}),
        })) as {
          error?: string;
          conflict?: boolean;
          impact?: string;
          confirmation?: string;
          targetPath?: string;
          preservesHistory?: boolean;
        };
        setDialog({
          action,
          path,
          targetPath: result?.targetPath ?? targetPath,
          impact: result?.impact ?? "",
          confirmation: result?.confirmation,
          conflict: result?.conflict,
          error: result?.error,
          preservingHistory: result?.preservesHistory ?? true,
        });
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    },
    [agentId, previewRpc, view],
  );
  const closeDialog = useCallback(() => setDialog(undefined), []);
  const changeDialogTarget = useCallback((targetPath: string) => {
    setDialog((current) =>
      current
        ? { ...current, targetPath, confirmation: undefined, conflict: false, error: undefined }
        : current,
    );
  }, []);
  const applyFile = useCallback(async () => {
    const pending = dialog;
    if (!pending || !view) return;
    if (pending.action !== "delete" && !pending.conflict && !pending.confirmation) {
      // Preview again so the user reviews the concrete target and conflict before writing.
      await previewFile(pending.action, pending.path, pending.targetPath);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const result = (await applyRpc({
        agentId,
        workspaceId: view.workspaceId,
        action: pending.action,
        path: pending.path,
        ...(pending.action === "delete" ? {} : { targetPath: pending.targetPath }),
        ...(pending.confirmation ? { confirmation: pending.confirmation } : {}),
        expectedRevision: revision.current,
      })) as { state?: Parameters<typeof mergeState>[0] };
      if (result?.state) mergeState(result.state);
      setDialog(undefined);
      await reload();
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : String(failure);
      setDialog((current) => (current ? { ...current, error: message } : current));
      setError(message);
    } finally {
      setBusy(false);
    }
  }, [agentId, applyRpc, dialog, mergeState, previewFile, reload, view]);

  const loadHistoryPage = useCallback(
    async (templateKey: string, cursor?: string) => {
      setError("");
      try {
        const page = (await historyRpc({
          agentId,
          templateKey,
          ...(cursor ? { cursor } : {}),
          limit: 50,
        })) as { entries?: WorkflowHistoryEntry[]; total?: number; nextCursor?: string };
        if (!Array.isArray(page?.entries)) return;
        setHistoryPages((current) => {
          const previous = current[templateKey];
          const merged = [...(previous?.entries ?? []), ...page.entries!];
          const seen = new Set<string>();
          const entries = merged.filter((entry) => {
            if (seen.has(entry.runId)) return false;
            seen.add(entry.runId);
            return true;
          });
          return {
            ...current,
            [templateKey]: {
              entries,
              total: page.total ?? entries.length,
              ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
            },
          };
        });
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    },
    [agentId, historyRpc],
  );

  return {
    view,
    detail: activeDraft?.documentId === selectedId ? activeDraft : undefined,
    changeDocument,
    error,
    notice,
    busy,
    closeConfirm,
    dialog,
    historyView,
    historyPages,
    reload,
    selectDocument,
    closeDocument,
    cancelClose,
    confirmClose,
    openTemplate,
    viewHistory,
    closeHistoryView,
    createDraftFromHistory,
    openCurrent,
    startRun,
    toggleFavorite,
    previewFile,
    closeDialog,
    changeDialogTarget,
    applyFile,
    loadHistoryPage,
  };
}

export type WorkflowManagerController = ReturnType<typeof useWorkflowManager>;

export function WorkflowManager({
  manager,
  styles,
  colors: _colors,
  onOpenDocument,
  liveCounts,
}: {
  manager: WorkflowManagerController;
  styles: Styles;
  colors: Colors;
  onOpenDocument?(documentId: string): void;
  liveCounts?: WorkflowManagementView["counts"];
}) {
  const { t } = useWorkflowTranslation();
  const { view } = manager;
  const [search, setSearch] = useState("");
  const [directory, setDirectory] = useState("");
  const [expanded, setExpanded] = useState<string>();
  if (!view) return null;
  const query = search.trim().toLowerCase();
  const matches = (path: string, name?: string) =>
    !query || path.toLowerCase().includes(query) || (name ?? "").toLowerCase().includes(query);
  const templates = view.templates.filter((template) => matches(template.path, template.name));
  const currentDirectory = directory.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const directoryOf = (templatePath: string) => {
    const normalized = templatePath.replace(/\\/g, "/");
    return normalized.includes("/") ? normalized.slice(0, normalized.lastIndexOf("/")) : "";
  };
  const folders = new Map<string, number>();
  if (!query) {
    for (const template of templates) {
      const folder = directoryOf(template.path);
      if (!currentDirectory) {
        if (folder) {
          const top = folder.split("/")[0]!;
          folders.set(top, (folders.get(top) ?? 0) + 1);
        }
      } else if (folder === currentDirectory || folder.startsWith(currentDirectory + "/")) {
        const rest = folder === currentDirectory ? "" : folder.slice(currentDirectory.length + 1);
        if (rest) {
          const child = currentDirectory + "/" + rest.split("/")[0]!;
          folders.set(child, (folders.get(child) ?? 0) + 1);
        }
      }
    }
  }
  let visibleTemplates = templates;
  if (!query && currentDirectory !== "")
    visibleTemplates = templates.filter(
      (template) => directoryOf(template.path) === currentDirectory,
    );
  const documents = view.openOrder
    .map((id) => view.documents.find((doc) => doc.documentId === id))
    .filter((doc): doc is WorkflowDocumentSummary => Boolean(doc));
  const favorites = templates.filter((template) => template.favorite);
  const recentKeys = view.recent ?? [];
  const recent = recentKeys
    .map((key) => templates.find((template) => template.templateKey === key))
    .filter((template): template is WorkflowTemplateEntry => Boolean(template))
    .slice(0, 8);
  const counts = liveCounts ?? view.counts;
  const groups = view.history.filter((group) => matches(group.path ?? group.name, group.name));
  return (
    <View style={styles.card}>
      <Text testID="workflow-counts" style={styles.muted}>
        {t("unsavedDraft")} {counts.unsaved} · {t("runningCount")} {counts.running} ·{" "}
        {t("approvalCount")} {counts.approval} · {t("inputCount")} {counts.input} ·{" "}
        {t("failedCount")} {counts.failed}
      </Text>
      <TextInput
        accessibilityLabel={t("searchWorkflows")}
        placeholder={t("searchWorkflows")}
        placeholderTextColor={styles.muted.color}
        style={styles.input}
        value={search}
        onChangeText={setSearch}
      />
      {manager.notice && (
        <Text accessibilityRole="alert" testID="workflow-version-notice" style={styles.muted}>
          {manager.notice === "versionChanged" ? t("versionChanged") : manager.notice}
        </Text>
      )}
      {manager.error && (
        <Text accessibilityRole="alert" style={styles.error}>
          {manager.error}
        </Text>
      )}
      <Text style={styles.text}>{t("openDocuments")}</Text>
      {documents.length === 0 && <Text style={styles.muted}>{t("noWorkflows")}</Text>}
      {documents.map((doc) => (
        <View key={doc.documentId} style={styles.row}>
          <LibraryButton
            styles={styles}
            label={`${doc.name ?? doc.path}${doc.dirty ? " · " + t("unsavedDraft") : ""}`}
            accessibilityLabel={`Open document ${doc.path}`}
            selected={doc.documentId === view.selectedDocumentId}
            action={() => {
              void manager.selectDocument(doc.documentId);
              onOpenDocument?.(doc.documentId);
            }}
          />
          <LibraryButton
            styles={styles}
            label={t("closeDocument", { name: doc.path })}
            accessibilityLabel={`${t("closeDocument", { name: doc.path })}`}
            action={() => void manager.closeDocument(doc.documentId)}
          />
        </View>
      ))}
      <Text style={styles.text}>{t("favorites")}</Text>
      {favorites.length === 0 && <Text style={styles.muted}>{t("noWorkflows")}</Text>}
      {favorites.map((template) => (
        <TemplateRow
          key={template.templateKey}
          template={template}
          styles={styles}
          manager={manager}
        />
      ))}
      {recent.length > 0 && <Text style={styles.text}>{t("recentTemplates")}</Text>}
      {recent.map((template) => (
        <TemplateRow
          key={"recent-" + template.templateKey}
          template={template}
          styles={styles}
          manager={manager}
        />
      ))}
      <Text style={styles.text}>{t("templates")}</Text>
      {!query && (
        <View style={styles.entries}>
          <View style={styles.row}>
            <Text testID="workflow-current-folder" style={styles.muted}>
              {t("workflowFiles")} / {currentDirectory || t("workspace")}
            </Text>
            {currentDirectory !== "" && (
              <LibraryButton
                styles={styles}
                label={t("parent")}
                accessibilityLabel={t("parent")}
                action={() =>
                  setDirectory(
                    currentDirectory.includes("/")
                      ? currentDirectory.slice(0, currentDirectory.lastIndexOf("/"))
                      : "",
                  )
                }
              />
            )}
          </View>
          {[...folders.entries()]
            .sort(([left], [right]) => left.localeCompare(right, undefined, { numeric: true }))
            .map(([folder, count]) => (
              <LibraryButton
                key={folder}
                styles={styles}
                label={`${folder.split("/").at(-1)}/ · ${count}`}
                accessibilityLabel={`Open folder ${folder}`}
                action={() => setDirectory(folder)}
              />
            ))}
        </View>
      )}
      {visibleTemplates.length === 0 && <Text style={styles.muted}>{t("noWorkflows")}</Text>}
      {visibleTemplates.map((template) => (
        <TemplateRow
          key={template.templateKey}
          template={template}
          styles={styles}
          manager={manager}
        />
      ))}
      <Text style={styles.text}>{t("runHistory")}</Text>
      {groups.length === 0 && <Text style={styles.muted}>{t("noHistory")}</Text>}
      {groups.map((group) => {
        const open = expanded === group.templateKey;
        const page = manager.historyPages[group.templateKey];
        const runs = page?.entries ?? group.runs;
        return (
          <View key={group.templateKey} style={styles.historyEntry}>
            <View style={styles.row}>
              <LibraryButton
                styles={styles}
                label={`${open ? t("collapseHistory") : t("expandHistory")} · ${group.path ?? group.name} (${group.total})`}
                accessibilityLabel={`${open ? t("collapseHistory") : t("expandHistory")} ${group.path ?? group.name}`}
                action={() => {
                  if (open) {
                    setExpanded(undefined);
                    return;
                  }
                  setExpanded(group.templateKey);
                  void manager.loadHistoryPage(group.templateKey);
                }}
              />
            </View>
            {open &&
              runs.map((entry) => (
                <View key={entry.runId} style={styles.historyEntry}>
                  <Text style={styles.muted}>
                    {entry.runId} ·{" "}
                    {t(
                      `status.${entry.status === "done" ? (entry.outcome ?? entry.status) : entry.status}`,
                    )}
                    {entry.startedAt !== undefined
                      ? ` · ${new Date(entry.startedAt).toLocaleString()}`
                      : ""}
                    {entry.unavailable ? ` · ${entry.error ?? "unavailable"}` : ""}
                  </Text>
                  <View style={styles.row}>
                    <LibraryButton
                      styles={styles}
                      label={t("viewHistory")}
                      accessibilityLabel={`${t("viewHistory")} ${entry.runId}`}
                      disabled={entry.unavailable}
                      action={() => void manager.viewHistory(entry.runId)}
                    />
                    <LibraryButton
                      styles={styles}
                      label={t("openCurrent")}
                      accessibilityLabel={`${t("openCurrent")} ${entry.runId}`}
                      action={() => void manager.openCurrent(entry.runId)}
                    />
                    <LibraryButton
                      styles={styles}
                      label={t("createDraft")}
                      accessibilityLabel={`${t("createDraft")} ${entry.runId}`}
                      disabled={entry.unavailable}
                      action={() => void manager.createDraftFromHistory(entry.runId)}
                    />
                    <LibraryButton
                      styles={styles}
                      label={t("startRun")}
                      accessibilityLabel={`${t("startRun")} ${entry.runId}`}
                      disabled={entry.unavailable}
                      action={() => {
                        void manager.startRun(entry.runId);
                      }}
                    />
                  </View>
                </View>
              ))}
            {open && page?.nextCursor && (
              <LibraryButton
                styles={styles}
                label={t("loadMore")}
                action={() => void manager.loadHistoryPage(group.templateKey, page.nextCursor)}
              />
            )}
          </View>
        );
      })}
      {manager.historyView && (
        <View testID="workflow-history-view" style={styles.card}>
          <Text style={styles.text}>
            {manager.historyView.path} · {manager.historyView.digest}
          </Text>
          <Text selectable style={styles.muted}>
            {manager.historyView.source}
          </Text>
          <LibraryButton styles={styles} label={t("cancel")} action={manager.closeHistoryView} />
        </View>
      )}
      {manager.dialog && (
        <View testID="workflow-file-dialog" style={styles.card}>
          <Text style={styles.text}>
            {manager.dialog.action} · {manager.dialog.path}
            {manager.dialog.targetPath ? ` → ${manager.dialog.targetPath}` : ""}
          </Text>
          <Text style={styles.muted}>{manager.dialog.impact}</Text>
          <Text style={styles.muted}>
            {manager.dialog.action === "delete" ? t("deleteImpact") : t("historyPreserved")}
          </Text>
          {manager.dialog.action !== "delete" && (
            <TextInput
              accessibilityLabel={t("targetPath")}
              placeholder={t("targetPath")}
              placeholderTextColor={styles.muted.color}
              style={styles.input}
              value={manager.dialog.targetPath}
              onChangeText={manager.changeDialogTarget}
            />
          )}
          {(manager.dialog.conflict || manager.dialog.error) && (
            <Text accessibilityRole="alert" style={styles.error}>
              {manager.dialog.error ?? "target exists"}
            </Text>
          )}
          <View style={styles.row}>
            <LibraryButton styles={styles} label={t("cancel")} action={manager.closeDialog} />
            <LibraryButton
              styles={styles}
              label={t("confirmAction")}
              disabled={
                manager.busy ||
                Boolean(manager.dialog.conflict && manager.dialog.action !== "delete")
              }
              action={() => void manager.applyFile()}
            />
          </View>
        </View>
      )}
    </View>
  );
}

function TemplateRow({
  template,
  styles,
  manager,
}: {
  template: WorkflowTemplateEntry;
  styles: Styles;
  manager: WorkflowManagerController;
}) {
  const { t } = useWorkflowTranslation();
  return (
    <View style={styles.historyEntry}>
      <View style={styles.row}>
        <LibraryButton
          styles={styles}
          label={template.path}
          accessibilityLabel={`Open template ${template.path}`}
          disabled={!template.available || manager.busy}
          action={() => void manager.openTemplate(template)}
        />
        <LibraryButton
          styles={styles}
          label={template.favorite ? t("unfavorite") : t("favorite")}
          accessibilityLabel={`${template.favorite ? t("unfavorite") : t("favorite")} ${template.path}`}
          action={() => void manager.toggleFavorite(template, !template.favorite)}
        />
        <LibraryButton
          styles={styles}
          label={t("renameWorkflow")}
          accessibilityLabel={`${t("renameWorkflow")} ${template.path}`}
          disabled={!template.available}
          action={() => void manager.previewFile("rename", template.path, template.path)}
        />
        <LibraryButton
          styles={styles}
          label={t("copyWorkflow")}
          accessibilityLabel={`${t("copyWorkflow")} ${template.path}`}
          disabled={!template.available}
          action={() =>
            void manager.previewFile(
              "copy",
              template.path,
              template.path.replace(/\.py$/, "-copy.py"),
            )
          }
        />
        <LibraryButton
          styles={styles}
          label={t("deleteWorkflow")}
          accessibilityLabel={`${t("deleteWorkflow")} ${template.path}`}
          disabled={!template.available}
          action={() => void manager.previewFile("delete", template.path)}
        />
      </View>
      <Text style={styles.muted}>
        {template.name}
        {template.runCount ? ` · ${template.runCount}` : ""}
        {template.favorite ? ` · ${t("favorite")}` : ""}
        {template.available ? "" : ` · ${template.error ?? ""}`}
      </Text>
    </View>
  );
}
