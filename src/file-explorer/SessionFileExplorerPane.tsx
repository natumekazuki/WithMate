import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { MouseEvent as ReactMouseEvent } from "react";

import type {
  SessionDirectoryEntry,
  SessionFileRootResourceRequest,
  SessionFileRoot,
  SessionFilePin,
} from "../../src-shared/file-explorer/file-explorer-contract.js";
import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";
import { ButtonContent } from "../ui/button-content.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import { FilePinIcon } from "./FilePinIcon.js";
import { FilesErrorNotice } from "./FilesErrorNotice.js";
import {
  useSessionFilePins,
  type FilePinsApi,
} from "./use-session-file-pins.js";

/** ファイルルート・ディレクトリの照会、ピン管理、パスメニューに使うIPCの部分契約。 */
type FileExplorerApi = FilePinsApi &
  Pick<
    WithMateWindowApi,
    | "listSessionFileRoots"
    | "listSessionDirectory"
    | "showSessionFileTreeContextMenu"
  >;

/** ファイルルートの所属と表示状態、タブ内容、パスやファイルの操作を親から受け取る。 */
type SessionFileExplorerPaneProps = {
  api: FileExplorerApi | null;
  sessionId: string | null;
  enabled: boolean;
  visible?: boolean;
  refreshRevision?: number;
  rootsRevision: string;
  selectedFile: SessionFileRootResourceRequest | null;
  activeTab: "files" | "changes" | "history";
  onActiveTabChange: (tab: "files" | "changes" | "history") => void;
  onRefreshChanges: () => void;
  onRefreshHistory?: () => void;
  onOpenFile: (
    request: SessionFileRootResourceRequest,
    openInWindow: boolean,
  ) => void;
  canInsertPathReference: boolean;
  onInsertPathReference: (ownerSessionId: string, absolutePath: string) => void;
  renderChangesContent?: (roots: SessionFileRoot[]) => ReactNode;
  historyContent?: ReactNode;
};

/** ファイルツリーとピン絞り込みの仮想一覧に載せる、深さ付きの表示行。 */
type FileTreeRow =
  | { kind: "root"; root: SessionFileRoot; depth: number }
  | {
      kind: "entry";
      rootId: string;
      entry: SessionDirectoryEntry;
      depth: number;
    }
  | { kind: "pin"; pin: SessionFilePin; depth: number }
  | { kind: "status"; id: string; depth: number; error?: string };

/** 同じ世代のディレクトリ取得を共有し、後から始まった要求と識別するための情報。 */
type DirectoryLoadRequest = {
  revision: number;
  requestId: number;
  promise: Promise<boolean>;
};

/** セッションのファイルルートを表示できるかと、一覧取得の進行状態を表す。 */
type RootsLoadState = "loading" | "ready" | "unavailable" | "error";

/** パスメニューの応答を受け入れるか判断するための、描画確定済みの所属と挿入権限。 */
type FileTreeInsertionOwnerSnapshot = {
  sessionId: string | null;
  rootsRevision: string;
  canInsert: boolean;
  insertPathReference: (ownerSessionId: string, absolutePath: string) => void;
};

/** パスメニューの応答が現在の所属・ルート世代・権限と一致する場合だけ挿入してtrueを返す。 */
export function applySessionFileTreePathInsertionResult(input: {
  result: { status: string; ownerSessionId?: string; absolutePath?: string };
  currentOwnerSessionId: string | null;
  requestedRootsRevision: string;
  currentRootsRevision: string;
  canInsert: boolean;
  insertPathReference: (ownerSessionId: string, absolutePath: string) => void;
}): boolean {
  if (
    input.result.status !== "insert-path" ||
    input.result.ownerSessionId !== input.currentOwnerSessionId ||
    input.requestedRootsRevision !== input.currentRootsRevision ||
    !input.canInsert ||
    !input.result.absolutePath
  ) {
    return false;
  }
  input.insertPathReference(
    input.result.ownerSessionId,
    input.result.absolutePath,
  );
  return true;
}

/** ディレクトリの取得・展開状態をルートと相対パスの組で識別する。 */
function directoryKey(rootId: string, relativePath: string): string {
  return `${rootId}\u0000${relativePath}`;
}

/** 区切りをそろえ、Windows形式のルートでは大文字小文字も無視してピンとツリー行を照合する。 */
function pinEntryKey(
  rootId: string,
  relativePath: string,
  rootPath: string,
): string {
  const normalized = relativePath.replaceAll("\\", "/");
  return directoryKey(
    rootId,
    /^[a-z]:[\\/]|^\\\\/i.test(rootPath)
      ? normalized.toLocaleLowerCase("en-US")
      : normalized,
  );
}

/** 表示順が変わっても仮想一覧の行を追跡できるよう、行の種類ごとに識別子を返す。 */
function treeRowKey(row: FileTreeRow): string {
  if (row.kind === "root") return `root:${row.root.id}`;
  if (row.kind === "entry")
    return `entry:${directoryKey(row.rootId, row.entry.relativePath)}`;
  if (row.kind === "pin")
    return `pin:${JSON.stringify([row.pin.rootKind, row.pin.rootPath, row.pin.relativePath])}`;
  return row.id;
}

/** ディレクトリとシンボリックリンクを通常ファイルとは異なる記号で表す。 */
function entryIcon(entry: SessionDirectoryEntry): string {
  if (entry.kind === "directory") {
    return "▸";
  }
  if (entry.kind === "symbolic-link") {
    return "↗";
  }
  return "·";
}

/** セッションのファイルツリーとピンを表示し、変更・履歴タブとパス挿入操作を切り替える。 */
export function SessionFileExplorerPane({
  api,
  sessionId,
  enabled,
  visible = true,
  refreshRevision = 0,
  rootsRevision,
  selectedFile,
  activeTab,
  onActiveTabChange,
  onRefreshChanges,
  onRefreshHistory,
  onOpenFile,
  canInsertPathReference,
  onInsertPathReference,
  renderChangesContent,
  historyContent,
}: SessionFileExplorerPaneProps) {
  const insertionOwnerSnapshotRef = useRef<FileTreeInsertionOwnerSnapshot>({
    sessionId,
    rootsRevision,
    canInsert: canInsertPathReference,
    insertPathReference: onInsertPathReference,
  });
  useLayoutEffect(() => {
    insertionOwnerSnapshotRef.current = {
      sessionId,
      rootsRevision,
      canInsert: canInsertPathReference,
      insertPathReference: onInsertPathReference,
    };
  }, [canInsertPathReference, onInsertPathReference, rootsRevision, sessionId]);
  const loadRevisionRef = useRef(0);
  const activeRef = useRef({ visible, files: activeTab === "files" });
  useLayoutEffect(() => {
    activeRef.current = { visible, files: activeTab === "files" };
  }, [visible, activeTab]);
  const refreshInFlightRef = useRef(false);
  const refreshQueuedRef = useRef(false);
  const rootsRef = useRef<SessionFileRoot[]>([]);
  const directoryRequestSequenceRef = useRef(0);
  const inFlightDirectoryLoadsRef = useRef(
    new Map<string, DirectoryLoadRequest>(),
  );
  const latestDirectoryRequestsRef = useRef(
    new Map<string, Pick<DirectoryLoadRequest, "revision" | "requestId">>(),
  );
  const [roots, setRoots] = useState<SessionFileRoot[]>([]);
  const [entriesByDirectory, setEntriesByDirectory] = useState<
    Record<string, SessionDirectoryEntry[]>
  >({});
  const entriesByDirectoryRef = useRef(entriesByDirectory);
  const [expandedDirectories, setExpandedDirectories] = useState<
    Record<string, boolean>
  >({});
  const expandedDirectoriesRef = useRef(expandedDirectories);
  const [loadingDirectories, setLoadingDirectories] = useState<
    Record<string, boolean>
  >({});
  const [directoryErrors, setDirectoryErrors] = useState<
    Record<string, string>
  >({});
  const [rootsLoadState, setRootsLoadState] = useState<RootsLoadState>(() =>
    api && sessionId && enabled ? "loading" : "unavailable",
  );
  const [errorMessage, setErrorMessage] = useState("");
  const [feedbackMessage, setFeedbackMessage] = useState("");
  const treeScrollRef = useRef<HTMLDivElement | null>(null);
  const errorsRef = useRef<HTMLDivElement | null>(null);
  const captureReadingContextRef = useRef<() => void>(() => {});
  const readingContextRef = useRef<{
    anchor: string;
    offset: number;
  } | null>(null);
  const pinFilterRef = useRef<HTMLButtonElement | null>(null);
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [revealTarget, setRevealTarget] = useState<string | null>(null);
  const filePins = useSessionFilePins({
    api,
    sessionId,
    enabled,
    rootsRevision,
    active: visible && activeTab === "files",
    refreshRevision,
  });
  // 標準のボタンを非同期の再読み込みで無効にすると、
  // 仮想リストが同じ行をマウントしたままでも、無効になった時点でフォーカスを失う。
  const pinAriaDisabled = filePins.canChange ? undefined : true;
  const filesRefreshing =
    activeTab === "files" &&
    (rootsLoadState === "loading" ||
      (!!api && !!sessionId && enabled && filePins.status === "loading"));
  const pinsByEntry = useMemo(
    () =>
      new Map(
        filePins.pins.flatMap((pin) =>
          pin.rootId
            ? [
                [
                  pinEntryKey(pin.rootId, pin.relativePath, pin.rootPath),
                  pin,
                ] as const,
              ]
            : [],
        ),
      ),
    [filePins.pins],
  );
  const rootPaths = useMemo(
    () => new Map(roots.map((root) => [root.id, root.displayPath])),
    [roots],
  );
  /** 対応ルートのパス規則で相対パスを照合し、該当するピンがあれば返す。 */
  const findPin = (rootId: string, relativePath: string) =>
    pinsByEntry.get(
      pinEntryKey(rootId, relativePath, rootPaths.get(rootId) ?? ""),
    );
  const tabPanelId = useId();
  const tabOwnerKey = `${sessionId ?? ""}\u0000${rootsRevision}`;
  const [mountedTabState, setMountedTabState] = useState(() => ({
    ownerKey: tabOwnerKey,
    changes: activeTab === "changes",
    history: activeTab === "history",
  }));
  const mountedTabs =
    mountedTabState.ownerKey === tabOwnerKey
      ? mountedTabState
      : {
          ownerKey: tabOwnerKey,
          changes: activeTab === "changes",
          history: activeTab === "history",
        };

  useEffect(() => {
    setMountedTabState((current) => {
      const next =
        current.ownerKey === tabOwnerKey
          ? current
          : {
              ownerKey: tabOwnerKey,
              changes: activeTab === "changes",
              history: activeTab === "history",
            };
      if (activeTab === "files" || next[activeTab]) {
        return next;
      }
      return { ...next, [activeTab]: true };
    });
  }, [activeTab, tabOwnerKey]);

  /** 同じ世代の取得は共有し、最新の要求なら一覧を保存する。失敗や失効した応答はfalseを返す。 */
  const loadDirectory = useCallback(
    (
      rootId: string,
      relativePath: string,
      revision: number,
      clearRootError = true,
    ): Promise<boolean> => {
      if (!api || !sessionId) {
        return Promise.resolve(false);
      }
      const key = directoryKey(rootId, relativePath);
      const existing = inFlightDirectoryLoadsRef.current.get(key);
      if (existing?.revision === revision) {
        return existing.promise;
      }
      const requestId = directoryRequestSequenceRef.current + 1;
      directoryRequestSequenceRef.current = requestId;
      latestDirectoryRequestsRef.current.set(key, { revision, requestId });
      if (relativePath) {
        setDirectoryErrors((current) => {
          if (!(key in current)) return current;
          const next = { ...current };
          delete next[key];
          return next;
        });
      }
      setLoadingDirectories((current) => ({ ...current, [key]: true }));
      let request!: DirectoryLoadRequest;
      /** IPC取得の結果を、まだ現在の要求である場合にのみキャッシュと展開状態へ反映する。 */
      const promise = Promise.resolve().then(async () => {
        /** 同じルート世代で、そのディレクトリの最新要求が自分である間だけ有効と判定する。 */
        const isCurrentRequest = () => {
          const latest = latestDirectoryRequestsRef.current.get(key);
          return (
            loadRevisionRef.current === revision &&
            latest?.revision === revision &&
            latest.requestId === requestId
          );
        };
        try {
          const entries = await api.listSessionDirectory({
            sessionId,
            rootId,
            relativePath,
          });
          if (!isCurrentRequest()) {
            return false;
          }
          captureReadingContextRef.current();
          {
            const next = { ...entriesByDirectoryRef.current, [key]: entries };
            const directories = new Set(
              entries
                .filter((entry) => entry.kind === "directory")
                .map((entry) => entry.relativePath),
            );
            const prefix = relativePath ? `${relativePath}/` : "";
            /** 今回の応答で消えた直下のディレクトリに属する子孫キャッシュを判定する。 */
            const deleted = (candidate: string) => {
              const [candidateRoot, path] = candidate.split("\u0000");
              if (
                candidateRoot !== rootId ||
                path === relativePath ||
                !path.startsWith(prefix)
              )
                return false;
              return !directories.has(
                `${prefix}${path.slice(prefix.length).split("/")[0]}`,
              );
            };
            for (const candidate of Object.keys(next))
              if (deleted(candidate)) delete next[candidate];
            for (const candidate of latestDirectoryRequestsRef.current.keys())
              if (deleted(candidate))
                latestDirectoryRequestsRef.current.delete(candidate);
            setDirectoryErrors((current) =>
              Object.fromEntries(
                Object.entries(current).filter(
                  ([candidate]) => !deleted(candidate),
                ),
              ),
            );
            const expanded = { ...expandedDirectoriesRef.current };
            for (const candidate of Object.keys(expanded))
              if (deleted(candidate)) delete expanded[candidate];
            expandedDirectoriesRef.current = expanded;
            setExpandedDirectories(expanded);
            entriesByDirectoryRef.current = next;
            setEntriesByDirectory(next);
          }
          if (!relativePath && clearRootError) setErrorMessage("");
          return true;
        } catch (error) {
          if (isCurrentRequest()) {
            const message =
              error instanceof Error
                ? error.message
                : "Directory could not be loaded.";
            if (relativePath) {
              captureReadingContextRef.current();
              setDirectoryErrors((current) => ({ ...current, [key]: message }));
            } else {
              setErrorMessage(message);
            }
          }
          return false;
        } finally {
          if (isCurrentRequest()) {
            setLoadingDirectories((current) => ({ ...current, [key]: false }));
          }
          if (inFlightDirectoryLoadsRef.current.get(key) === request) {
            inFlightDirectoryLoadsRef.current.delete(key);
          }
        }
      });
      request = { revision, requestId, promise };
      inFlightDirectoryLoadsRef.current.set(key, request);
      return promise;
    },
    [api, sessionId],
  );

  const reloadRoots = useCallback(async () => {
    if (!api || !sessionId || !enabled || !activeRef.current.visible) return;
    if (refreshInFlightRef.current) {
      refreshQueuedRef.current = true;
      return;
    }
    const revision = loadRevisionRef.current;
    refreshInFlightRef.current = true;
    do {
      refreshQueuedRef.current = false;
      setRootsLoadState("loading");
      setErrorMessage("");
      try {
        const nextRoots = await api.listSessionFileRoots(sessionId);
        if (loadRevisionRef.current !== revision) return;
        captureReadingContextRef.current();
        const retained = new Set(
          nextRoots
            .filter((root) =>
              rootsRef.current.some(
                (old) =>
                  old.id === root.id && old.displayPath === root.displayPath,
              ),
            )
            .map((root) => root.id),
        );
        const sameRoots =
          JSON.stringify(rootsRef.current) === JSON.stringify(nextRoots);
        if (!sameRoots) {
          rootsRef.current = nextRoots;
          setRoots(nextRoots);
        }
        const entries = Object.fromEntries(
          Object.entries(entriesByDirectoryRef.current).filter(([key]) =>
            retained.has(key.split("\u0000")[0]),
          ),
        );
        for (const key of latestDirectoryRequestsRef.current.keys())
          if (!retained.has(key.split("\u0000")[0]))
            latestDirectoryRequestsRef.current.delete(key);
        entriesByDirectoryRef.current = entries;
        setEntriesByDirectory(entries);
        setDirectoryErrors((current) =>
          Object.fromEntries(
            Object.entries(current).filter(([key]) =>
              retained.has(key.split("\u0000")[0]),
            ),
          ),
        );
        const expanded = Object.fromEntries(
          Object.entries(expandedDirectoriesRef.current).filter(([key]) =>
            retained.has(key.split("\u0000")[0]),
          ),
        );
        expandedDirectoriesRef.current = expanded;
        setExpandedDirectories(expanded);
        // すでに開いているディレクトリだけを、親から子孫の順に更新する。
        const opened = Object.keys(expanded)
          .filter((key) => expanded[key])
          .sort(
            (left, right) => left.split("/").length - right.split("/").length,
          );
        for (const key of opened) {
          if (
            loadRevisionRef.current !== revision ||
            !activeRef.current.visible ||
            !activeRef.current.files
          )
            break;
          const [rootId, relativePath] = key.split("\u0000");
          const segments = relativePath.split("/");
          if (
            !expandedDirectoriesRef.current[key] ||
            (relativePath &&
              !segments.every(
                (_, index) =>
                  expandedDirectoriesRef.current[
                    directoryKey(rootId, segments.slice(0, index).join("/"))
                  ],
              ))
          )
            continue;
          const pending = inFlightDirectoryLoadsRef.current.get(key);
          if (pending) await pending.promise;
          if (
            loadRevisionRef.current !== revision ||
            !activeRef.current.visible ||
            !activeRef.current.files ||
            !expandedDirectoriesRef.current[key]
          )
            continue;
          await loadDirectory(rootId, relativePath, revision, false);
        }
        if (loadRevisionRef.current === revision) setRootsLoadState("ready");
      } catch (error) {
        if (loadRevisionRef.current === revision) {
          setRootsLoadState("error");
          setErrorMessage(
            error instanceof Error
              ? error.message
              : "File roots could not be loaded.",
          );
        }
      }
    } while (
      loadRevisionRef.current === revision &&
      refreshQueuedRef.current &&
      activeRef.current.visible &&
      activeRef.current.files
    );
    if (loadRevisionRef.current === revision) {
      refreshInFlightRef.current = false;
      refreshQueuedRef.current = false;
    }
  }, [api, enabled, sessionId, loadDirectory]);

  useLayoutEffect(() => {
    loadRevisionRef.current += 1;
    refreshInFlightRef.current = false;
    refreshQueuedRef.current = false;
    inFlightDirectoryLoadsRef.current.clear();
    latestDirectoryRequestsRef.current.clear();
    rootsRef.current = [];
    readingContextRef.current = null;
    setRoots([]);
    entriesByDirectoryRef.current = {};
    setEntriesByDirectory({});
    expandedDirectoriesRef.current = {};
    setExpandedDirectories({});
    setLoadingDirectories({});
    setDirectoryErrors({});
    setErrorMessage("");
    setFeedbackMessage("");
    setRootsLoadState(api && sessionId && enabled ? "ready" : "unavailable");
    return () => {
      loadRevisionRef.current += 1;
    };
  }, [reloadRoots, rootsRevision]);

  const previousRefreshRef = useRef<{
    owner: string;
    visible: boolean;
    tab: string;
    revision: number;
    loader: typeof reloadRoots;
  } | null>(null);
  useEffect(() => {
    const previous = previousRefreshRef.current;
    previousRefreshRef.current = {
      owner: tabOwnerKey,
      visible,
      tab: activeTab,
      revision: refreshRevision,
      loader: reloadRoots,
    };
    if (
      visible &&
      (!previous ||
        previous.owner !== tabOwnerKey ||
        !previous.visible ||
        previous.loader !== reloadRoots ||
        (activeTab === "files" &&
          (previous.tab !== "files" || previous.revision !== refreshRevision)))
    ) {
      void reloadRoots();
    }
  }, [
    activeTab,
    visible,
    refreshRevision,
    tabOwnerKey,
    reloadRoots,
    enabled,
    api,
  ]);

  /** 指定ディレクトリの開閉状態を切り替え、初めて開く未取得の一覧を読み込む。 */
  const toggleDirectory = (rootId: string, relativePath: string) => {
    const key = directoryKey(rootId, relativePath);
    const shouldExpand = !expandedDirectoriesRef.current[key];
    const nextExpandedDirectories = {
      ...expandedDirectoriesRef.current,
      [key]: shouldExpand,
    };
    expandedDirectoriesRef.current = nextExpandedDirectories;
    setExpandedDirectories(nextExpandedDirectories);
    if (!shouldExpand) {
      return;
    }
    if (!entriesByDirectoryRef.current[key]) {
      void loadDirectory(rootId, relativePath, loadRevisionRef.current);
    }
  };

  /** 使用可能なピンの祖先を順に開いて読み込み、通常のツリーに対象を表示する。 */
  const revealPinnedDirectory = async (pin: SessionFilePin) => {
    if (!pin.rootId || pin.unavailableReason) return;
    const revision = loadRevisionRef.current;
    const segments = pin.relativePath.split("/");
    setPinnedOnly(false);
    for (let index = 0; index <= segments.length; index += 1) {
      if (
        loadRevisionRef.current !== revision ||
        !activeRef.current.visible ||
        !activeRef.current.files
      )
        return;
      const relativePath = segments.slice(0, index).join("/");
      const key = directoryKey(pin.rootId, relativePath);
      const nextExpanded = { ...expandedDirectoriesRef.current, [key]: true };
      expandedDirectoriesRef.current = nextExpanded;
      setExpandedDirectories(nextExpanded);
      if (
        !entriesByDirectoryRef.current[key] &&
        !(await loadDirectory(pin.rootId, relativePath, revision))
      )
        return;
    }
    if (loadRevisionRef.current === revision)
      setRevealTarget(directoryKey(pin.rootId, pin.relativePath));
  };

  /** ピン解除が成功した場合、ピンのみの表示では隣の行か絞り込み操作へフォーカスを移す。 */
  const removePin = async (pin: SessionFilePin, rowIndex: number) => {
    if (!(await filePins.changePin(pin, true)) || !pinnedOnly) return;
    const nextIndex = Math.min(rowIndex, filePins.pins.length - 2);
    requestAnimationFrame(() => {
      const button = treeScrollRef.current?.querySelector<HTMLButtonElement>(
        `[data-file-pin-toggle="${nextIndex}"]`,
      );
      (button ?? pinFilterRef.current)?.focus();
    });
  };

  /** 対象パスのネイティブメニューを開き、応答時の所属と権限を再確認して挿入する。 */
  const showPathContextMenu = (
    event: ReactMouseEvent<HTMLButtonElement>,
    target: {
      rootId: string;
      relativePath: string;
      nodeKind: "root" | "directory" | "file";
    },
  ) => {
    if (!api || !sessionId) {
      return;
    }
    event.preventDefault();
    const requestedRootsRevision = rootsRevision;
    void api
      .showSessionFileTreeContextMenu({
        sessionId,
        ...target,
        canInsert: canInsertPathReference,
        point: {
          x: Math.max(0, Math.round(event.clientX)),
          y: Math.max(0, Math.round(event.clientY)),
        },
      })
      .then((result) => {
        if (result.status === "failed") {
          setFeedbackMessage(result.message);
          return;
        }
        const currentInsertionOwner = insertionOwnerSnapshotRef.current;
        applySessionFileTreePathInsertionResult({
          result,
          currentOwnerSessionId: currentInsertionOwner.sessionId,
          requestedRootsRevision,
          currentRootsRevision: currentInsertionOwner.rootsRevision,
          canInsert: currentInsertionOwner.canInsert,
          insertPathReference: currentInsertionOwner.insertPathReference,
        });
      })
      .catch(() => {
        setFeedbackMessage("Path menu could not be opened.");
      });
  };

  /** ピンのみの一覧、または展開済みツリーを仮想表示用の行に並べる。 */
  const treeRows = useMemo(() => {
    const rows: FileTreeRow[] = [];
    if (pinnedOnly) {
      return filePins.pins.map((pin): FileTreeRow => ({
        kind: "pin",
        pin,
        depth: 0,
      }));
    }
    /** 展開したディレクトリだけをたどり、各階層のピン付き項目を先に並べる。 */
    const appendDirectory = (
      rootId: string,
      relativePath: string,
      depth: number,
    ) => {
      const key = directoryKey(rootId, relativePath);
      if (!expandedDirectories[key]) {
        return;
      }
      if (loadingDirectories[key] && !entriesByDirectory[key]) {
        rows.push({ kind: "status", id: `${key}\u0000loading`, depth });
        return;
      }
      const error = directoryErrors[key];
      if (error !== undefined) {
        rows.push({ kind: "status", id: `${key}\u0000error`, depth, error });
      }
      const entries = entriesByDirectory[key] ?? [];
      /** 現在のディレクトリの項目が、ピン付きの並びに属するかを判定する。 */
      const isPinned = (entry: SessionDirectoryEntry) =>
        pinsByEntry.has(
          pinEntryKey(rootId, entry.relativePath, rootPaths.get(rootId) ?? ""),
        );
      const orderedEntries = [
        ...entries.filter(isPinned),
        ...entries.filter((entry) => !isPinned(entry)),
      ];
      for (const entry of orderedEntries) {
        rows.push({ kind: "entry", rootId, entry, depth });
        if (entry.kind === "directory") {
          appendDirectory(rootId, entry.relativePath, depth + 1);
        }
      }
    };
    for (const root of roots) {
      rows.push({ kind: "root", root, depth: 0 });
      appendDirectory(root.id, "", 1);
    }
    return rows;
  }, [
    directoryErrors,
    entriesByDirectory,
    expandedDirectories,
    loadingDirectories,
    roots,
    pinnedOnly,
    filePins.pins,
    pinsByEntry,
    rootPaths,
  ]);
  const focusedRowKey = treeScrollRef.current?.contains(document.activeElement)
    ? document.activeElement?.closest<HTMLElement>("[data-file-row-key]")
        ?.dataset.fileRowKey
    : undefined;
  const treeVirtualizer = useVirtualizer({
    count: treeRows.length,
    /** ファイルツリーの仮想行を表示するスクロール要素を返す。 */
    getScrollElement: () => treeScrollRef.current,
    /** ツリー行とピン行を区別し、利用不可の理由があるピンには追加の高さを見込む。 */
    estimateSize: (index) =>
      treeRows[index]?.kind === "pin"
        ? treeRows[index].pin.unavailableReason
          ? 78
          : 58
        : 31,
    overscan: 18,
    useFlushSync: false,
    /** 対応する行があれば安定キーを使い、なければ仮想一覧のインデックスを使う。 */
    getItemKey: (index) =>
      treeRows[index] ? treeRowKey(treeRows[index]) : index,
    /** 通常の描画範囲外でも、フォーカス中の行はマウントしたままにする。 */
    rangeExtractor: (range) => {
      const indexes = defaultRangeExtractor(range);
      const focusedIndex = treeRows.findIndex(
        (row) => treeRowKey(row) === focusedRowKey,
      );
      if (focusedIndex >= 0 && !indexes.includes(focusedIndex))
        indexes.push(focusedIndex);
      return indexes.sort((left, right) => left - right);
    },
  });

  useLayoutEffect(() => {
    captureReadingContextRef.current = () => {
      const scroller = treeScrollRef.current;
      if (!scroller || readingContextRef.current) return;
      const item = treeVirtualizer
        .getVirtualItems()
        .find((row) => row.end > scroller.scrollTop);
      const row = item && treeRows[item.index];
      if (!row || !item) return;
      readingContextRef.current = {
        anchor: treeRowKey(row),
        offset: scroller.scrollTop - item.start,
      };
    };
    const context = readingContextRef.current;
    if (!context) return;
    readingContextRef.current = null;
    const index = treeRows.findIndex(
      (row) => treeRowKey(row) === context.anchor,
    );
    const scroller = treeScrollRef.current;
    if (index >= 0 && scroller) {
      const offset = treeVirtualizer.getOffsetForIndex(index, "start");
      if (offset) scroller.scrollTop = offset[0] + context.offset;
    }
  }, [treeRows, treeVirtualizer]);

  useLayoutEffect(() => {
    treeVirtualizer.measure();
  }, [pinnedOnly, treeVirtualizer, filePins.pins]);
  useEffect(() => {
    if (!revealTarget || pinnedOnly) return;
    const index = treeRows.findIndex(
      (row) =>
        row.kind === "entry" &&
        directoryKey(row.rootId, row.entry.relativePath) === revealTarget,
    );
    if (index >= 0) {
      treeVirtualizer.scrollToIndex(index, { align: "start" });
      const frame = requestAnimationFrame(() => {
        treeScrollRef.current
          ?.querySelector<HTMLButtonElement>(`[data-file-row-index="${index}"]`)
          ?.focus();
        setRevealTarget(null);
      });
      return () => cancelAnimationFrame(frame);
    }
  }, [pinnedOnly, revealTarget, treeRows, treeVirtualizer]);

  return (
    <aside className="session-file-explorer" aria-label="File explorer">
      <div className="session-file-explorer-header">
        <div
          className="session-file-explorer-tabs"
          role="tablist"
          aria-label="File explorer view"
        >
          <button
            id={`${tabPanelId}-files-tab`}
            className={activeTab === "files" ? "is-active" : ""}
            type="button"
            role="tab"
            aria-selected={activeTab === "files"}
            aria-controls={`${tabPanelId}-files-panel`}
            onClick={() => onActiveTabChange("files")}
          >
            Files
          </button>
          <button
            id={`${tabPanelId}-changes-tab`}
            className={activeTab === "changes" ? "is-active" : ""}
            type="button"
            role="tab"
            aria-selected={activeTab === "changes"}
            aria-controls={`${tabPanelId}-changes-panel`}
            onClick={() => onActiveTabChange("changes")}
          >
            Changes
          </button>
          <button
            id={`${tabPanelId}-history-tab`}
            className={activeTab === "history" ? "is-active" : ""}
            type="button"
            role="tab"
            aria-selected={activeTab === "history"}
            aria-controls={`${tabPanelId}-history-panel`}
            onClick={() => onActiveTabChange("history")}
          >
            History
          </button>
        </div>
        <div className="session-file-explorer-actions">
          {activeTab === "files" ? (
            <button
              ref={pinFilterRef}
              className={`session-file-pin-filter${pinnedOnly ? " is-active" : ""}`}
              type="button"
              aria-label="Pinned only"
              title="Pinned Only"
              aria-pressed={pinnedOnly}
              onClick={() => {
                setPinnedOnly((current) => !current);
                treeScrollRef.current?.scrollTo({ top: 0 });
              }}
            >
              <FilePinIcon active={pinnedOnly} />
            </button>
          ) : null}
          <button
            className="session-file-explorer-refresh"
            type="button"
            onClick={() => {
              if (activeTab === "changes") {
                onRefreshChanges();
                return;
              }
              if (activeTab === "history") {
                onRefreshHistory?.();
                return;
              }
              void reloadRoots();
              void filePins.refresh();
            }}
            aria-label={
              activeTab === "changes"
                ? "Refresh changes"
                : activeTab === "history"
                  ? "Refresh history"
                  : "Refresh files"
            }
            title={
              activeTab === "changes"
                ? "Refresh Changes"
                : activeTab === "history"
                  ? "Refresh History"
                  : "Refresh Files"
            }
            disabled={
              filesRefreshing || (activeTab === "files" && filePins.pending)
            }
            aria-busy={filesRefreshing}
          >
            <ButtonContent busy={filesRefreshing}>↻</ButtonContent>
          </button>
        </div>
      </div>

      <div
        ref={treeScrollRef}
        id={`${tabPanelId}-files-panel`}
        className="session-file-explorer-body"
        role="tabpanel"
        aria-labelledby={`${tabPanelId}-files-tab`}
        aria-busy={
          rootsLoadState === "loading" ||
          (!!api && !!sessionId && enabled && filePins.status === "loading")
        }
        hidden={activeTab !== "files"}
      >
        <div ref={errorsRef}>
          {errorMessage && activeTab === "files" && visible ? (
            <FilesErrorNotice
              key={`${tabOwnerKey}:files:${errorMessage}`}
              target="Files"
              label="Files could not be loaded."
              message={errorMessage}
              onRetry={() => void reloadRoots()}
              boundaryRef={errorsRef}
            />
          ) : null}
          {filePins.error && activeTab === "files" && visible ? (
            <FilesErrorNotice
              key={`${tabOwnerKey}:pins:${filePins.error}`}
              target="Pins"
              label="Pins could not be updated."
              message={filePins.error}
              onRetry={() => void filePins.refresh()}
              recoveryHint="Reload pins before making changes."
              boundaryRef={errorsRef}
            />
          ) : null}
        </div>
        {enabled &&
        api &&
        sessionId &&
        filePins.status === "loading" &&
        filePins.pins.length === 0 &&
        roots.length === 0 ? (
          <p className="session-file-tree-status">
            <LoadingIndicator inline label="Loading pins" />
          </p>
        ) : null}
        {feedbackMessage ? (
          <p
            className="session-file-tree-feedback"
            role="status"
            aria-live="polite"
          >
            {feedbackMessage}
          </p>
        ) : null}
        {rootsLoadState === "loading" && roots.length === 0 ? (
          <p className="session-file-tree-status">
            <LoadingIndicator inline label="Loading files" />
          </p>
        ) : null}
        <div
          className="session-file-tree-virtual"
          style={{ height: treeVirtualizer.getTotalSize() }}
        >
          {treeVirtualizer.getVirtualItems().map((virtualRow) => {
            const row = treeRows[virtualRow.index];
            if (!row) {
              return null;
            }
            const rowKey =
              row.kind === "root"
                ? `root:${row.root.id}`
                : row.kind === "pin"
                  ? `pin:${JSON.stringify([row.pin.rootKind, row.pin.rootPath, row.pin.relativePath])}`
                  : row.kind === "entry"
                    ? `entry:${directoryKey(row.rootId, row.entry.relativePath)}`
                    : row.id;
            return (
              <div
                className="session-file-tree-virtual-row"
                key={rowKey}
                data-index={virtualRow.index}
                data-file-row-key={treeRowKey(row)}
                ref={
                  row.kind === "pin"
                    ? treeVirtualizer.measureElement
                    : undefined
                }
                style={{
                  height: row.kind === "pin" ? undefined : virtualRow.size,
                  transform: `translateY(${virtualRow.start}px)`,
                }}
              >
                {row.kind === "status" ? (
                  <div
                    className={
                      row.error === undefined
                        ? "session-file-tree-status"
                        : "session-file-tree-status session-file-tree-error"
                    }
                    style={{ paddingLeft: `${10 + row.depth * 14}px` }}
                    role={row.error === undefined ? undefined : "alert"}
                    title={row.error}
                  >
                    {row.error === undefined ? (
                      <LoadingIndicator inline label="Loading directory" />
                    ) : (
                      "Directory could not be loaded."
                    )}
                  </div>
                ) : row.kind === "pin" ? (
                  <>
                    <button
                      type="button"
                      className="session-file-tree-row session-file-pinned-row"
                      title={`${row.pin.rootPath}/${row.pin.relativePath}${row.pin.unavailableReason ? `\n${row.pin.unavailableReason}` : ""}`}
                      aria-label={`${row.pin.rootLabel}: ${row.pin.relativePath}${row.pin.unavailableReason ? `. ${row.pin.unavailableReason}` : ""}`}
                      disabled={!row.pin.rootId || !!row.pin.unavailableReason}
                      onClick={(event) => {
                        if (row.pin.kind === "directory")
                          void revealPinnedDirectory(row.pin);
                        else if (sessionId && row.pin.rootId)
                          onOpenFile(
                            {
                              sessionId,
                              rootId: row.pin.rootId,
                              relativePath: row.pin.relativePath,
                            },
                            event.ctrlKey || event.metaKey,
                          );
                      }}
                      onContextMenu={(event) => {
                        if (row.pin.rootId && !row.pin.unavailableReason)
                          showPathContextMenu(event, {
                            rootId: row.pin.rootId,
                            relativePath: row.pin.relativePath,
                            nodeKind: row.pin.kind,
                          });
                      }}
                    >
                      <span
                        className="session-file-tree-icon"
                        aria-hidden="true"
                      >
                        {row.pin.kind === "directory" ? "▸" : "·"}
                      </span>
                      <span className="session-file-pin-details">
                        <span className="session-file-pin-heading">
                          <span className="session-file-tree-name">
                            {row.pin.relativePath.split("/").at(-1)}
                          </span>
                          <span className="session-file-pin-root">
                            {row.pin.rootLabel}
                          </span>
                        </span>
                        <span className="session-file-pin-path">
                          {row.pin.relativePath.includes("/")
                            ? row.pin.relativePath.slice(
                                0,
                                row.pin.relativePath.lastIndexOf("/"),
                              )
                            : row.pin.rootPath}
                        </span>
                        {row.pin.unavailableReason ? (
                          <span className="session-file-pin-unavailable">
                            {row.pin.unavailableReason}
                          </span>
                        ) : null}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="session-file-pin-toggle is-pinned"
                      data-file-pin-toggle={virtualRow.index}
                      aria-label={`Unpin ${row.pin.relativePath}`}
                      title={`Unpin ${row.pin.rootPath}/${row.pin.relativePath}${row.pin.unavailableReason ? `\n${row.pin.unavailableReason}` : ""}`}
                      aria-pressed="true"
                      aria-disabled={pinAriaDisabled}
                      onClick={() => {
                        if (filePins.canChange)
                          void removePin(row.pin, virtualRow.index);
                      }}
                    >
                      <FilePinIcon active />
                    </button>
                  </>
                ) : row.kind === "root" ? (
                  <button
                    className="session-file-root-row"
                    type="button"
                    onClick={() => toggleDirectory(row.root.id, "")}
                    onContextMenu={(event) =>
                      showPathContextMenu(event, {
                        rootId: row.root.id,
                        relativePath: "",
                        nodeKind: "root",
                      })
                    }
                    title={row.root.displayPath}
                    aria-expanded={
                      !!expandedDirectories[directoryKey(row.root.id, "")]
                    }
                  >
                    <span
                      className={`session-file-tree-icon${expandedDirectories[directoryKey(row.root.id, "")] ? " is-expanded" : ""}`}
                      aria-hidden="true"
                    >
                      ▸
                    </span>
                    <span className="session-file-tree-name">
                      {row.root.label}
                    </span>
                  </button>
                ) : (
                  (() => {
                    const entryKey = directoryKey(
                      row.rootId,
                      row.entry.relativePath,
                    );
                    const isDirectory = row.entry.kind === "directory";
                    const isSelected =
                      selectedFile?.rootId === row.rootId &&
                      selectedFile.relativePath === row.entry.relativePath;
                    return (
                      <>
                        <button
                          data-file-row-index={virtualRow.index}
                          className={`session-file-tree-row${isSelected ? " is-selected" : ""}`}
                          type="button"
                          style={{ paddingLeft: `${10 + row.depth * 14}px` }}
                          onClick={(event) => {
                            if (isDirectory) {
                              toggleDirectory(
                                row.rootId,
                                row.entry.relativePath,
                              );
                            } else if (row.entry.kind === "file") {
                              onOpenFile(
                                {
                                  sessionId: sessionId!,
                                  rootId: row.rootId,
                                  relativePath: row.entry.relativePath,
                                },
                                event.ctrlKey || event.metaKey,
                              );
                            }
                          }}
                          onContextMenu={(event) => {
                            if (
                              row.entry.kind !== "directory" &&
                              row.entry.kind !== "file"
                            ) {
                              return;
                            }
                            showPathContextMenu(event, {
                              rootId: row.rootId,
                              relativePath: row.entry.relativePath,
                              nodeKind: row.entry.kind,
                            });
                          }}
                          title={row.entry.relativePath}
                          aria-expanded={
                            isDirectory
                              ? !!expandedDirectories[entryKey]
                              : undefined
                          }
                        >
                          <span
                            className={`session-file-tree-icon${isDirectory && expandedDirectories[entryKey] ? " is-expanded" : ""}`}
                            aria-hidden="true"
                          >
                            {entryIcon(row.entry)}
                          </span>
                          <span className="session-file-tree-name">
                            {row.entry.name}
                          </span>
                        </button>
                        {row.entry.kind === "file" || isDirectory ? (
                          <button
                            type="button"
                            className={`session-file-pin-toggle${findPin(row.rootId, row.entry.relativePath) ? " is-pinned" : ""}`}
                            aria-label={`${findPin(row.rootId, row.entry.relativePath) ? "Unpin" : "Pin"} ${row.entry.relativePath}`}
                            title={
                              findPin(row.rootId, row.entry.relativePath)
                                ? "Unpin"
                                : "Pin"
                            }
                            aria-pressed={
                              !!findPin(row.rootId, row.entry.relativePath)
                            }
                            aria-disabled={pinAriaDisabled}
                            onClick={() => {
                              if (!filePins.canChange) return;
                              const pin = findPin(
                                row.rootId,
                                row.entry.relativePath,
                              );
                              if (pin) void filePins.changePin(pin, true);
                              else if (sessionId)
                                void filePins.changePin(
                                  {
                                    sessionId,
                                    rootId: row.rootId,
                                    relativePath: row.entry.relativePath,
                                  },
                                  false,
                                );
                            }}
                          >
                            <FilePinIcon
                              active={
                                !!findPin(row.rootId, row.entry.relativePath)
                              }
                            />
                          </button>
                        ) : null}
                      </>
                    );
                  })()
                )}
              </div>
            );
          })}
        </div>
      </div>
      <div
        id={`${tabPanelId}-changes-panel`}
        className="session-file-explorer-body has-changes"
        role="tabpanel"
        aria-labelledby={`${tabPanelId}-changes-tab`}
        hidden={activeTab !== "changes"}
      >
        {mountedTabs.changes || activeTab === "changes" ? (
          <Fragment key={`${tabOwnerKey}:changes`}>
            {renderChangesContent?.(roots) ?? null}
          </Fragment>
        ) : null}
      </div>
      <div
        id={`${tabPanelId}-history-panel`}
        className="session-file-explorer-body has-history"
        role="tabpanel"
        aria-labelledby={`${tabPanelId}-history-tab`}
        hidden={activeTab !== "history"}
      >
        {mountedTabs.history || activeTab === "history" ? (
          <Fragment key={`${tabOwnerKey}:history`}>
            {historyContent ?? null}
          </Fragment>
        ) : null}
      </div>
    </aside>
  );
}
