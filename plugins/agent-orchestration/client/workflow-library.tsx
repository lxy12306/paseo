import { useWorkflowTranslation } from "./workflow-messages.js";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useRpc, type PluginAgentPanelProps } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { z } from "zod";
import {
  listWorkflowFiles,
  sharedCleanupStep,
  type Run,
  listWorkflowHistory,
  openWorkflow,
  type ReplaceWorkflowReview,
  type WorkflowOpenSource,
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

function makeStyles(colors: Colors) {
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
