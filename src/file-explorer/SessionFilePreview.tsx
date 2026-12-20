import { useVirtualizer } from "@tanstack/react-virtual";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from "react";

import { MessageRichText } from "../ui/markdown/MessageRichText.js";
import {
  PdfFilePreview,
  PdfPreviewSelectionActions,
  type PdfFilePreviewHandle,
} from "./PdfFilePreview.js";
import { MermaidDiagram } from "../ui/markdown/markdown-code.js";
import { openMarkdownPathTarget } from "../ui/markdown/markdown-links.js";
import { HtmlPreview } from "../ui/html-preview/HtmlPreview.js";
import { useMarkdownImageResolver } from "../ui/markdown/image-resource-loader.js";
import {
  AppNotification,
  type AppNotificationState,
} from "../ui/app-notification.js";
import { BackNavigationButton } from "../ui/back-navigation-button.js";
import {
  ImageViewport,
  ImageZoomControls,
  resolveVisibleImageCopyPoint,
  useImageViewport,
  type ImageViewportController,
} from "../ui/image-viewport.js";
import { SelectionTextActionSurface } from "../chat/conversation/session-message-column.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import { ButtonContent } from "../ui/button-content.js";
import {
  PreviewColorContext,
  PreviewColorToggle,
  usePreviewColorMode,
} from "../ui/preview-color-mode.js";
import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";
import type {
  SessionFileDescriptor,
  SessionFilePreviewResourceRequest,
  FileRootGitDiffScope,
} from "../../src-shared/file-explorer/file-explorer-contract.js";
import {
  areSessionFileResourcesEqual,
  getSessionFileResourceDisplayPath,
  isSessionFileGitCommitResource,
} from "../../src-shared/file-explorer/file-explorer-contract.js";
import { getSessionFileObjectCopyFeedbackTone } from "../../src-shared/file-explorer/session-file-object-copy-contract.js";
import {
  decodeSessionFileBytes,
  findPreviewTextMatches,
  formatFileByteLength,
  PreviewByteAccumulator,
  SESSION_FILE_LARGE_WARNING_BYTES,
  SESSION_FILE_READ_CHUNK_BYTES,
  splitPreviewLines,
  type SessionFileEncodingSelection,
  type PreviewTextMatch,
} from "./file-preview-utils.js";
import { isLikelyBinarySessionFile } from "../../src-shared/file-explorer/file-content-detection.js";
import { SessionContentFindBar } from "../chat/conversation/session-content-find-bar.js";
import { useShortcutSettings } from "../settings/shortcut-settings-context.js";
import {
  applyRenderedTextHighlights,
  clearRenderedTextHighlights,
  createRenderedTextSearchIndex,
  findRenderedTextMatchOffsets,
  resolveRenderedTextMatch,
  resolveRenderedTextMatches,
  scrollRenderedTextMatchIntoView,
  type RenderedTextMatch,
  type RenderedTextMatchOffsets,
  type RenderedTextSearchIndex,
} from "./rendered-text-search.js";
import { clampFindMatchIndex } from "../../src-shared/text/find-text-matches.js";
import {
  getShortcutTooltip,
  SHORTCUT_COMMAND_IDS,
  useShortcutCommandHandler,
  useShortcutScope,
} from "../settings/shortcut-registry.js";
import {
  parseUnifiedDiff,
  type UnifiedDiffContentRow,
  type UnifiedDiffDisplayRow,
} from "../../src-shared/file-explorer/unified-diff.js";
import {
  canProjectStructuredText,
  highlightPreviewSource,
  projectStructuredText,
  resolveStructuredTextFormat,
  STRUCTURED_TEXT_PREVIEW_MAX_BYTES,
  type PreviewSyntaxToken,
  type DocumentSourceFormat,
  type StructuredTextFormat,
  type StructuredTextProjection,
} from "./structured-text-preview.js";

/** ファイルの検査・読み込みと、開く・コピーする等のホスト操作に使うIPCの部分契約。 */
type FilePreviewApi = Pick<
  WithMateWindowApi,
  | "inspectSessionFile"
  | "inspectSessionImage"
  | "readSessionImageChunk"
  | "readSessionFileChunk"
  | "openSessionFile"
  | "openSessionFilePreviewWindow"
  | "openPath"
  | "copySessionFilePreviewImage"
  | "showSessionFilePreviewImageContextMenu"
  | "isSessionFileObjectCopyAvailable"
  | "copySessionFileObject"
>;

/** プレビュー対象の要求と、遷移・コピー・引用・差分表示を親と連携するための入力。 */
type SessionFilePreviewProps = {
  api: FilePreviewApi | null;
  request: SessionFilePreviewResourceRequest;
  backNavigation?: {
    label: string;
    onBack: () => void;
  };
  onCopyText: (text: string) => void;
  onQuoteText?: (text: string) => void;
  diffScopes?: FileRootGitDiffScope[];
  onOpenDiff?: (scope: FileRootGitDiffScope) => Promise<string | null>;
  diffLoadingScope?: FileRootGitDiffScope | null;
  diffAvailabilityMessage?: string;
};

/** 内容の読み込みが終わったファイルの記述子と生バイト列。 */
type LoadedFile = {
  descriptor: SessionFileDescriptor;
  bytes: Uint8Array;
};

/** 検査、大容量の確認、進捗、準備完了、失敗を区別する。本体を表示しない形式は準備完了でもバイト列を持たない。 */
type FileLoadState =
  | { status: "inspecting" }
  | { status: "large-warning"; descriptor: SessionFileDescriptor }
  | {
      status: "loading";
      descriptor: SessionFileDescriptor;
      loadedBytes: number;
    }
  | {
      status: "ready";
      loaded: LoadedFile | null;
      descriptor: SessionFileDescriptor;
    }
  | { status: "error"; message: string };

/** 再取得中も旧本文は使わず、同じ対象の操作欄に必要な表示情報だけを保つ。 */
type ReloadToolbar = {
  source: SessionFilePreviewResourceRequest;
  name: string | undefined;
  kind: SessionFileDescriptor["kind"] | "html" | "mermaid" | undefined;
  structuredText: boolean;
  imageZoom: Pick<ImageViewportController, "effectiveZoom" | "zoom">;
};

/** プレビューツールバーなどで同時実行を制限する操作の種類。 */
type PreviewAction =
  | "open"
  | "reveal"
  | "copy-file"
  | "copy-image"
  | "context-menu"
  | "open-path"
  | "open-diff"
  | "load";

/** 構造化テキストを整形できなかった理由を開閉可能な詳細に表示する。 */
function StructuredTextErrorDetails({ message }: { message: string }) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <span
      className="session-file-format-error"
      onKeyDown={(event) => {
        if (open && event.key === "Escape") event.stopPropagation();
      }}
    >
      <button
        ref={trigger}
        className="session-file-explorer-refresh"
        type="button"
        popoverTarget={id}
        aria-label={`${open ? "Hide" : "Show"} Formatting Error Details`}
        title={`${open ? "Hide" : "Show"} Formatting Error Details`}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={id}
      >
        <svg
          viewBox="0 0 24 24"
          width="18"
          height="18"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          aria-hidden="true"
          focusable="false"
        >
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7v6m0 3v1" />
        </svg>
      </button>
      <span
        id={id}
        popover="auto"
        role="dialog"
        aria-label="Formatting Error Details"
        className="session-file-format-error-details"
        onToggle={(event) => setOpen(event.newState === "open")}
      >
        <button
          className="session-file-explorer-refresh"
          type="button"
          popoverTarget={id}
          popoverTargetAction="hide"
          aria-label="Close Formatting Error Details"
          title="Close Formatting Error Details"
          onClick={() => trigger.current?.focus()}
        >
          <svg
            viewBox="0 0 24 24"
            width="16"
            height="16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            aria-hidden="true"
            focusable="false"
          >
            <path d="m6 6 12 12M18 6 6 18" />
          </svg>
        </button>
        <span className="session-file-format-error-message">{message}</span>
      </span>
    </span>
  );
}

/** 原文と形式に対応する整形結果を保持する。失敗時も取得できた原文の着色は表示に使える。 */
type StructuredTextProjectionState =
  | { status: "idle" | "loading" }
  | {
      status: "ready";
      sourceText: string;
      format: StructuredTextFormat;
      projection: StructuredTextProjection;
    }
  | {
      status: "error";
      sourceText: string;
      format: StructuredTextFormat;
      message: string;
      rawTokens: PreviewSyntaxToken[][] | null;
    };

const ENCODING_OPTIONS: Array<{
  value: SessionFileEncodingSelection;
  label: string;
}> = [
  { value: "auto", label: "Auto" },
  { value: "utf-8", label: "UTF-8" },
  { value: "shift_jis", label: "Shift_JIS (Windows-31J)" },
  { value: "utf-16le", label: "UTF-16 LE" },
  { value: "utf-16be", label: "UTF-16 BE" },
];

/** バイト範囲だけを独立したArrayBufferへ複製する。元バッファの前後のデータは含めない。 */
function copyBytesToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/** 記述子の版と長さを前提に内容を読み切る。対象が切り替わった場合や読み込み位置・全体長が変わった場合は中止する。 */
async function readWholeResource(
  api: Pick<FilePreviewApi, "readSessionFileChunk">,
  descriptor: SessionFileDescriptor,
  isCurrent: () => boolean,
  accumulator: PreviewByteAccumulator,
  onProgress?: (loadedBytes: number) => void,
): Promise<Uint8Array> {
  let offset = 0;
  const resource: SessionFilePreviewResourceRequest =
    isSessionFileGitCommitResource(descriptor)
      ? {
          resourceKind: "git-commit-file",
          sessionId: descriptor.sessionId,
          rootId: descriptor.rootId,
          repositoryId: descriptor.repositoryId,
          commitId: descriptor.commitId,
          relativePath: descriptor.relativePath,
        }
      : {
          sessionId: descriptor.sessionId,
          absolutePath: descriptor.absoluteFilePath,
        };
  while (offset < descriptor.byteLength) {
    const result = await api.readSessionFileChunk({
      ...resource,
      offset,
      length: isSessionFileGitCommitResource(resource)
        ? descriptor.byteLength - offset
        : Math.min(
            SESSION_FILE_READ_CHUNK_BYTES,
            descriptor.byteLength - offset,
          ),
      expectedRevision: descriptor.revision,
    });
    if (!isCurrent()) {
      throw new Error("File load was replaced.");
    }
    if (
      result.offset !== offset ||
      result.totalBytes !== descriptor.byteLength
    ) {
      throw new Error("File contents changed while they were being read.");
    }
    accumulator.append(new Uint8Array(result.data));
    offset = result.nextOffset;
    onProgress?.(offset);
    if (result.done) {
      break;
    }
  }
  return accumulator.finish(descriptor.byteLength);
}

/** 仮想行に表示する全文、検索状態、任意の構文着色とテキスト操作。 */
type VirtualizedTextContentProps = {
  text: string;
  copyText: (text: string) => void;
  quoteText?: (text: string) => void;
  matches: PreviewTextMatch[];
  currentMatchIndex: number;
  variant?: "text" | "diff";
  syntaxTokens?: PreviewSyntaxToken[][] | null;
  surfaceRef?: RefObject<HTMLDivElement | null>;
  scrollToMatch?: boolean;
  pendingScrollRef?: RefObject<{ top: number; left: number } | null>;
  waitingForFormatting?: boolean;
};

/** 行内の検索一致に全文での順位を持たせ、現在位置と照合できるようにする。 */
type IndexedPreviewTextMatch = PreviewTextMatch & { matchIndex: number };

/** 行の文字列を維持しつつ、検索一致に印を付け、現在の一致を区別する。 */
function renderHighlightedLine(
  line: string,
  matches: IndexedPreviewTextMatch[],
  currentMatchIndex: number,
): ReactNode {
  if (matches.length === 0) {
    return line || " ";
  }
  const content: ReactNode[] = [];
  let offset = 0;
  for (const match of matches) {
    if (match.startOffset > offset) {
      content.push(line.slice(offset, match.startOffset));
    }
    content.push(
      <mark
        key={`${match.startOffset}-${match.endOffset}`}
        className={
          match.matchIndex === currentMatchIndex ? "is-current" : undefined
        }
      >
        {line.slice(match.startOffset, match.endOffset)}
      </mark>,
    );
    offset = match.endOffset;
  }
  if (offset < line.length) {
    content.push(line.slice(offset));
  }
  return content;
}

/** トークンの書体ビットをCSSへ変換する。検索の強調色を使う部分ではトークン色を外せる。 */
function syntaxTokenStyle(
  token: PreviewSyntaxToken,
  includeColor: boolean,
): CSSProperties {
  return {
    ...(includeColor && token.color ? { color: token.color } : {}),
    ...(token.fontStyle && (token.fontStyle & 1) !== 0
      ? { fontStyle: "italic" }
      : {}),
    ...(token.fontStyle && (token.fontStyle & 2) !== 0
      ? { fontWeight: 700 }
      : {}),
    ...(token.fontStyle && (token.fontStyle & 4) !== 0
      ? { textDecoration: "underline" }
      : {}),
  };
}

/** 構文トークンを検索境界で分割して両方を表示する。トークンが原文と一致しない場合は検索の強調だけを使う。 */
function renderSyntaxHighlightedLine(
  line: string,
  tokens: PreviewSyntaxToken[],
  matches: IndexedPreviewTextMatch[],
  currentMatchIndex: number,
): ReactNode {
  if (tokens.map((token) => token.content).join("") !== line) {
    return renderHighlightedLine(line, matches, currentMatchIndex);
  }
  const content: ReactNode[] = [];
  let lineOffset = 0;
  let key = 0;
  for (const token of tokens) {
    const tokenStart = lineOffset;
    const tokenEnd = tokenStart + token.content.length;
    const boundaries = new Set([tokenStart, tokenEnd]);
    for (const match of matches) {
      if (match.endOffset > tokenStart && match.startOffset < tokenEnd) {
        boundaries.add(Math.max(tokenStart, match.startOffset));
        boundaries.add(Math.min(tokenEnd, match.endOffset));
      }
    }
    const sortedBoundaries = [...boundaries].sort(
      (left, right) => left - right,
    );
    for (let index = 0; index < sortedBoundaries.length - 1; index += 1) {
      const start = sortedBoundaries[index] ?? tokenStart;
      const end = sortedBoundaries[index + 1] ?? tokenEnd;
      if (end <= start) {
        continue;
      }
      const text = token.content.slice(start - tokenStart, end - tokenStart);
      const match = matches.find(
        (candidate) =>
          candidate.startOffset <= start && candidate.endOffset >= end,
      );
      if (match) {
        content.push(
          <mark
            key={key}
            className={
              match.matchIndex === currentMatchIndex ? "is-current" : undefined
            }
            style={syntaxTokenStyle(token, false)}
          >
            {text}
          </mark>,
        );
      } else {
        content.push(
          <span key={key} style={syntaxTokenStyle(token, true)}>
            {text}
          </span>,
        );
      }
      key += 1;
    }
    lineOffset = tokenEnd;
  }
  return content.length > 0 ? content : " ";
}

/** テキストやインライン差分を行単位で仮想表示し、検索位置への移動と全文の選択操作を提供する。 */
function VirtualizedTextContent({
  text,
  copyText,
  quoteText,
  matches,
  currentMatchIndex,
  variant = "text",
  syntaxTokens = null,
  surfaceRef,
  scrollToMatch = true,
  pendingScrollRef,
  waitingForFormatting = false,
}: VirtualizedTextContentProps) {
  const lines = useMemo(() => splitPreviewLines(text), [text]);
  const matchesByLine = useMemo(() => {
    const grouped = new Map<number, IndexedPreviewTextMatch[]>();
    matches.forEach((match, matchIndex) => {
      const lineMatches = grouped.get(match.lineIndex) ?? [];
      lineMatches.push({ ...match, matchIndex });
      grouped.set(match.lineIndex, lineMatches);
    });
    return grouped;
  }, [matches]);
  const targetLine = matches[currentMatchIndex]?.lineIndex ?? null;
  const localScrollRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = surfaceRef ?? localScrollRef;
  const virtualizer = useVirtualizer({
    count: lines.length,
    /** テキストの仮想行を表示するスクロール要素を返す。 */
    getScrollElement: () => scrollRef.current,
    /** 実測前のテキスト行の高さを見積もる。 */
    estimateSize: () => 23,
    overscan: 24,
    useFlushSync: false,
  });

  useLayoutEffect(() => {
    const surface = scrollRef.current;
    const position = pendingScrollRef?.current;
    if (!surface || !pendingScrollRef || !position || waitingForFormatting) {
      return;
    }
    pendingScrollRef.current = null;
    surface.scrollLeft = position.left;
    if (position.top >= surface.scrollHeight - surface.clientHeight) {
      // 行の実測で高さが変わっても最終行に合わせる。
      virtualizer.scrollToIndex(lines.length - 1, { align: "end" });
    } else {
      virtualizer.scrollToOffset(position.top);
    }
  }, [
    lines.length,
    pendingScrollRef,
    scrollRef,
    text,
    virtualizer,
    waitingForFormatting,
  ]);

  useEffect(() => {
    if (scrollToMatch && targetLine !== null) {
      virtualizer.scrollToIndex(targetLine, { align: "center" });
    }
  }, [scrollToMatch, targetLine, virtualizer]);

  return (
    <SelectionTextActionSurface
      className="session-file-text-scroll"
      onCopyText={copyText}
      onQuoteText={quoteText}
      selectAllText={text}
      surfaceRef={scrollRef}
    >
      <div
        className="session-file-text-lines"
        style={{ height: virtualizer.getTotalSize() }}
      >
        {virtualizer.getVirtualItems().map((virtualLine) => {
          const line = lines[virtualLine.index] ?? "";
          const diffKind =
            variant === "diff"
              ? line.startsWith("+") && !line.startsWith("+++")
                ? " added"
                : line.startsWith("-") && !line.startsWith("---")
                  ? " removed"
                  : line.startsWith("@@")
                    ? " hunk"
                    : ""
              : "";
          return (
            <div
              key={virtualLine.key}
              className={`session-file-text-line${diffKind}`}
              data-index={virtualLine.index}
              ref={virtualizer.measureElement}
              style={{ transform: `translateY(${virtualLine.start}px)` }}
            >
              <span className="session-file-line-number" aria-hidden="true">
                {virtualLine.index + 1}
              </span>
              <code>
                {syntaxTokens?.[virtualLine.index]
                  ? renderSyntaxHighlightedLine(
                      line,
                      syntaxTokens[virtualLine.index] ?? [],
                      matchesByLine.get(virtualLine.index) ?? [],
                      currentMatchIndex,
                    )
                  : renderHighlightedLine(
                      line,
                      matchesByLine.get(virtualLine.index) ?? [],
                      currentMatchIndex,
                    )}
              </code>
            </div>
          );
        })}
      </div>
    </SelectionTextActionSurface>
  );
}

/** 左右差分に投影するパッチ原文と、原文を基準にした検索・選択操作。 */
type VirtualizedSplitDiffContentProps = {
  patch: string;
  copyText: (text: string) => void;
  quoteText?: (text: string) => void;
  matches: PreviewTextMatch[];
  currentMatchIndex: number;
};

/** 元パッチの行番号が、単独表示の行または左右いずれかのセルに対応するかを調べる。 */
function rowContainsPatchLine(
  row: UnifiedDiffDisplayRow,
  patchLineIndex: number,
): boolean {
  if (row.kind === "metadata" || row.kind === "hunk" || row.kind === "note") {
    return row.patchLineIndex === patchLineIndex;
  }
  return (
    row.leftPatchLineIndex === patchLineIndex ||
    row.rightPatchLineIndex === patchLineIndex
  );
}

/** unified diffを左右の仮想行へ投影し、パッチ原文の検索一致と対応するセルを強調する。 */
function VirtualizedSplitDiffContent({
  patch,
  copyText,
  quoteText,
  matches,
  currentMatchIndex,
}: VirtualizedSplitDiffContentProps) {
  const parsed = useMemo(() => parseUnifiedDiff(patch), [patch]);
  const matchesByLine = useMemo(() => {
    const grouped = new Map<number, IndexedPreviewTextMatch[]>();
    matches.forEach((match, matchIndex) => {
      const lineMatches = grouped.get(match.lineIndex) ?? [];
      lineMatches.push({ ...match, matchIndex });
      grouped.set(match.lineIndex, lineMatches);
    });
    return grouped;
  }, [matches]);
  const activePatchLineIndex = matches[currentMatchIndex]?.lineIndex ?? null;
  const activeRowIndex = useMemo(
    () =>
      activePatchLineIndex === null
        ? null
        : parsed.rows.findIndex((row) =>
            rowContainsPatchLine(row, activePatchLineIndex),
          ),
    [activePatchLineIndex, parsed.rows],
  );
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const virtualizer = useVirtualizer({
    count: parsed.rows.length,
    /** 左右差分の仮想行を表示する共通スクロール要素を返す。 */
    getScrollElement: () => scrollRef.current,
    /** 実測前の左右差分行の高さを見積もる。 */
    estimateSize: () => 25,
    overscan: 24,
    useFlushSync: false,
  });

  useEffect(() => {
    if (activeRowIndex !== null && activeRowIndex >= 0) {
      virtualizer.scrollToIndex(activeRowIndex, { align: "center" });
    }
  }, [activeRowIndex, virtualizer]);

  /** 指定側の本文と行番号を描画し、その側の元パッチ行に対応する一致だけを強調する。 */
  const renderContentCell = (
    row: UnifiedDiffContentRow,
    side: "left" | "right",
  ) => {
    const patchLineIndex =
      side === "left" ? row.leftPatchLineIndex : row.rightPatchLineIndex;
    const text = side === "left" ? row.leftText : row.rightText;
    return (
      <>
        <span className="session-live-diff-line-number" aria-hidden="true">
          {side === "left" ? (row.leftNumber ?? "") : (row.rightNumber ?? "")}
        </span>
        <code className={`session-live-diff-code ${side}`}>
          {renderHighlightedLine(
            text ?? "",
            patchLineIndex === undefined
              ? []
              : (matchesByLine.get(patchLineIndex) ?? []),
            currentMatchIndex,
          )}
        </code>
      </>
    );
  };

  return (
    <div className="session-live-diff-split">
      <div className="session-live-diff-split-header" aria-hidden="true">
        <span />
        <strong>Before</strong>
        <span />
        <strong>After</strong>
      </div>
      <SelectionTextActionSurface
        className="session-live-diff-split-scroll"
        onCopyText={copyText}
        onQuoteText={quoteText}
        selectAllText={patch}
        surfaceRef={scrollRef}
      >
        <div
          className="session-live-diff-split-rows"
          style={{ height: virtualizer.getTotalSize() }}
        >
          {virtualizer.getVirtualItems().map((virtualRow) => {
            const row = parsed.rows[virtualRow.index];
            if (!row) {
              return null;
            }
            const isActive = activeRowIndex === virtualRow.index;
            if (
              row.kind === "metadata" ||
              row.kind === "hunk" ||
              row.kind === "note"
            ) {
              return (
                <div
                  key={virtualRow.key}
                  className={`session-live-diff-split-row ${row.kind}${isActive ? " is-current" : ""}`}
                  data-index={virtualRow.index}
                  ref={virtualizer.measureElement}
                  style={{ transform: `translateY(${virtualRow.start}px)` }}
                >
                  <code>
                    {renderHighlightedLine(
                      row.text,
                      matchesByLine.get(row.patchLineIndex) ?? [],
                      currentMatchIndex,
                    )}
                  </code>
                </div>
              );
            }
            return (
              <div
                key={virtualRow.key}
                className={`session-live-diff-split-row change ${row.kind}${isActive ? " is-current" : ""}`}
                data-index={virtualRow.index}
                ref={virtualizer.measureElement}
                style={{ transform: `translateY(${virtualRow.start}px)` }}
              >
                {renderContentCell(row, "left")}
                {renderContentCell(row, "right")}
              </div>
            );
          })}
        </div>
      </SelectionTextActionSurface>
    </div>
  );
}

/** セッションの現在ファイルまたはコミット内のファイルを検査・読み込みし、形式に応じた表示と操作を提供する。 */
export function SessionFilePreview({
  api,
  request: sourceRequest,
  backNavigation,
  onCopyText,
  onQuoteText,
  diffScopes = [],
  onOpenDiff,
  diffLoadingScope = null,
  diffAvailabilityMessage = "",
}: SessionFilePreviewProps) {
  const targetRef = useRef({ source: sourceRequest, resource: sourceRequest });
  if (!areSessionFileResourcesEqual(targetRef.current.source, sourceRequest)) {
    targetRef.current = { source: sourceRequest, resource: sourceRequest };
  }
  const source = targetRef.current.source;
  const request = targetRef.current.resource;
  const appearance = usePreviewColorMode(source);
  const fileObjectCopyAvailable =
    api?.isSessionFileObjectCopyAvailable?.() ?? false;
  const currentFileActionsAvailable = !isSessionFileGitCommitResource(request);
  const markdownLinkFileContext = useMemo(
    () =>
      isSessionFileGitCommitResource(request)
        ? undefined
        : {
            sessionId: request.sessionId,
            baseResource: request,
          },
    [request],
  );
  const keyboardShortcuts = useShortcutSettings();
  const loadRevisionRef = useRef(0);
  const activePreviewAccumulatorRef = useRef<PreviewByteAccumulator | null>(
    null,
  );
  const [loadState, setLoadState] = useState<FileLoadState>({
    status: "inspecting",
  });
  const [encoding, setEncoding] =
    useState<SessionFileEncodingSelection>("auto");
  const [markdownMode, setMarkdownMode] = useState<"preview" | "source">(
    "preview",
  );
  const [structuredTextMode, setStructuredTextMode] = useState<
    "formatted" | "raw"
  >("formatted");
  const [structuredTextProjection, setStructuredTextProjection] =
    useState<StructuredTextProjectionState>({
      status: "idle",
    });
  const [imageObjectUrl, setImageObjectUrl] = useState("");
  const [feedback, setFeedback] = useState("");
  const [copyFeedback, setCopyFeedback] = useState<AppNotificationState | null>(
    null,
  );
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [currentMatch, setCurrentMatch] = useState(0);
  const [reloadRevision, setReloadRevision] = useState(0);
  const imageContext = useMemo(
    () => ({ sessionId: request.sessionId, baseResource: request }),
    [request],
  );
  const resolveMarkdownImageSource = useMarkdownImageResolver(
    api,
    imageContext,
    `${reloadRevision}:${encoding}:${markdownMode}`,
  );
  const [reloadToolbar, setReloadToolbar] = useState<ReloadToolbar | null>(
    null,
  );
  const reloadPending = reloadToolbar?.source === source;
  const [busyAction, setBusyAction] = useState<PreviewAction | null>(null);
  const actionRevisionRef = useRef(0);
  const busyActionRef = useRef<PreviewAction | null>(null);
  const contentScrollRef = useRef<HTMLDivElement | null>(null);
  const pendingScrollRef = useRef<{ top: number; left: number } | null>(null);
  const [scrollToFindMatch, setScrollToFindMatch] = useState(true);
  const pdfPreviewRef = useRef<PdfFilePreviewHandle>(null);
  const [pdfActionsContainer, setPdfActionsContainer] =
    useState<HTMLSpanElement | null>(null);
  const imageViewport = useImageViewport(imageObjectUrl);
  const renderedMarkdownIndexRef = useRef<RenderedTextSearchIndex | null>(null);
  const renderedMarkdownMatchesRef = useRef<RenderedTextMatchOffsets>({
    offsets: new Uint32Array(0),
    normalizedQueryLength: 0,
  });
  const [renderedMarkdownIndexRevision, setRenderedMarkdownIndexRevision] =
    useState(0);
  const [renderedMarkdownMatchCount, setRenderedMarkdownMatchCount] =
    useState(0);

  const beginAction = useCallback((action: PreviewAction): number | null => {
    if (busyActionRef.current !== null) {
      return null;
    }
    const revision = actionRevisionRef.current + 1;
    actionRevisionRef.current = revision;
    busyActionRef.current = action;
    setBusyAction(action);
    return revision;
  }, []);
  const finishAction = useCallback((revision: number) => {
    if (actionRevisionRef.current === revision) {
      busyActionRef.current = null;
      setBusyAction(null);
    }
  }, []);

  const loadDescriptor = useCallback(
    async (descriptor: SessionFileDescriptor, revision: number) => {
      if (!api) {
        setLoadState({ status: "error", message: "File API is unavailable." });
        return;
      }
      if (descriptor.kind === "binary") {
        setLoadState({ status: "ready", descriptor, loaded: null });
        return;
      }

      activePreviewAccumulatorRef.current?.release();
      const accumulator = new PreviewByteAccumulator();
      activePreviewAccumulatorRef.current = accumulator;
      setLoadState({ status: "loading", descriptor, loadedBytes: 0 });
      try {
        const bytes = await readWholeResource(
          api,
          descriptor,
          () => loadRevisionRef.current === revision,
          accumulator,
          (loadedBytes) => {
            if (loadRevisionRef.current === revision) {
              setLoadState({ status: "loading", descriptor, loadedBytes });
            }
          },
        );
        if (loadRevisionRef.current === revision) {
          setLoadState({
            status: "ready",
            descriptor,
            loaded: { descriptor, bytes },
          });
        }
      } catch (error) {
        if (loadRevisionRef.current === revision) {
          setLoadState({
            status: "error",
            message:
              error instanceof Error
                ? error.message
                : "File could not be loaded.",
          });
        }
      } finally {
        accumulator.release();
        if (activePreviewAccumulatorRef.current === accumulator) {
          activePreviewAccumulatorRef.current = null;
        }
      }
    },
    [api],
  );

  useEffect(() => {
    setEncoding("auto");
    setMarkdownMode("preview");
    setStructuredTextMode("formatted");
    setFindOpen(false);
    setFindQuery("");
    setCurrentMatch(0);
    pendingScrollRef.current = null;
    setScrollToFindMatch(true);
  }, [source]);

  useEffect(() => {
    const revision = loadRevisionRef.current + 1;
    loadRevisionRef.current = revision;
    activePreviewAccumulatorRef.current?.release();
    activePreviewAccumulatorRef.current = null;
    setLoadState({ status: "inspecting" });
    setStructuredTextProjection({ status: "idle" });
    setImageObjectUrl("");
    setFeedback("");
    setCopyFeedback(null);
    actionRevisionRef.current += 1;
    busyActionRef.current = null;
    setBusyAction(null);

    if (!api) {
      setLoadState({ status: "error", message: "File API is unavailable." });
      setReloadToolbar(null);
      return () => {
        loadRevisionRef.current += 1;
      };
    }

    void api
      .inspectSessionFile(request)
      .then(async (descriptor) => {
        if (loadRevisionRef.current !== revision) {
          return;
        }
        if (!isSessionFileGitCommitResource(descriptor)) {
          targetRef.current.resource = {
            sessionId: descriptor.sessionId,
            absolutePath: descriptor.absoluteFilePath,
          };
        }
        if (
          descriptor.kind !== "binary" &&
          descriptor.byteLength >= SESSION_FILE_LARGE_WARNING_BYTES
        ) {
          setLoadState({ status: "large-warning", descriptor });
        } else {
          await loadDescriptor(descriptor, revision);
        }
      })
      .catch((error) => {
        if (loadRevisionRef.current === revision) {
          setLoadState({
            status: "error",
            message:
              error instanceof Error
                ? error.message
                : "File could not be inspected.",
          });
        }
      })
      .finally(() => {
        if (loadRevisionRef.current === revision) {
          setReloadToolbar(null);
        }
      });

    return () => {
      loadRevisionRef.current += 1;
      activePreviewAccumulatorRef.current?.release();
      activePreviewAccumulatorRef.current = null;
    };
  }, [api, loadDescriptor, reloadRevision, source]);

  const descriptor =
    loadState.status === "inspecting" || loadState.status === "error"
      ? null
      : loadState.descriptor;
  const loaded = loadState.status === "ready" ? loadState.loaded : null;
  const loadedTextIsBinary = Boolean(
    loaded &&
    (loaded.descriptor.kind === "text" ||
      loaded.descriptor.kind === "markdown") &&
    isLikelyBinarySessionFile(loaded.bytes),
  );
  const previewKind = loadedTextIsBinary
    ? "binary"
    : descriptor?.kind === "text" &&
        descriptor.name.toLocaleLowerCase("en-US").endsWith(".mmd")
      ? "mermaid"
      : descriptor?.kind === "text" && /\.html?$/i.test(descriptor.name)
        ? "html"
        : descriptor?.kind;
  const isRichPreview = previewKind === "markdown" || previewKind === "mermaid";
  const isDocumentPreview = isRichPreview || previewKind === "html";
  const decodedText = useMemo(() => {
    if (
      !loaded ||
      (loaded.descriptor.kind !== "text" &&
        loaded.descriptor.kind !== "markdown")
    ) {
      return "";
    }
    return decodeSessionFileBytes(
      loaded.bytes,
      encoding,
      loaded.descriptor.suggestedEncoding,
    );
  }, [encoding, loaded]);
  const structuredTextFormat =
    previewKind === "text" && descriptor
      ? resolveStructuredTextFormat(descriptor.name)
      : null;
  const structuredTextEligible = Boolean(
    loaded &&
    structuredTextFormat &&
    canProjectStructuredText(loaded.bytes.byteLength),
  );
  const documentSourceFormat: DocumentSourceFormat | null =
    previewKind === "html" ||
    previewKind === "markdown" ||
    previewKind === "mermaid"
      ? previewKind
      : null;
  const [sourceHighlight, setSourceHighlight] = useState<{
    text: string;
    format: DocumentSourceFormat;
    tokens: PreviewSyntaxToken[][];
  } | null>(null);

  useEffect(() => {
    if (
      !loaded ||
      !documentSourceFormat ||
      !canProjectStructuredText(loaded.bytes.byteLength)
    ) {
      setSourceHighlight(null);
      return;
    }
    if (markdownMode !== "source") return;
    let canceled = false;
    void highlightPreviewSource(decodedText, documentSourceFormat).then(
      (tokens) => {
        if (!canceled)
          setSourceHighlight({
            text: decodedText,
            format: documentSourceFormat,
            tokens,
          });
      },
      () => {
        if (!canceled) setSourceHighlight(null);
      },
    );
    return () => {
      canceled = true;
    };
  }, [loaded, decodedText, documentSourceFormat, markdownMode]);

  useEffect(() => {
    if (!structuredTextFormat || !structuredTextEligible) {
      setStructuredTextProjection({ status: "idle" });
      return;
    }
    let current = true;
    setStructuredTextProjection({ status: "loading" });
    void projectStructuredText(decodedText, structuredTextFormat)
      .then((projection) => {
        if (current) {
          setStructuredTextProjection({
            status: "ready",
            sourceText: decodedText,
            format: structuredTextFormat,
            projection,
          });
        }
      })
      .catch(async (error) => {
        const message =
          error instanceof Error
            ? error.message
            : "Structured text could not be formatted.";
        let rawTokens: PreviewSyntaxToken[][] | null = null;
        try {
          rawTokens = await highlightPreviewSource(
            decodedText,
            structuredTextFormat,
          );
        } catch {
          rawTokens = null;
        }
        if (current) {
          setStructuredTextMode("raw");
          setStructuredTextProjection({
            status: "error",
            sourceText: decodedText,
            format: structuredTextFormat,
            message,
            rawTokens,
          });
        }
      });
    return () => {
      current = false;
    };
  }, [decodedText, structuredTextEligible, structuredTextFormat]);

  const currentStructuredTextProjection =
    structuredTextProjection.status === "ready" &&
    structuredTextProjection.sourceText === decodedText &&
    structuredTextProjection.format === structuredTextFormat
      ? structuredTextProjection.projection
      : null;
  const currentStructuredTextError =
    structuredTextProjection.status === "error" &&
    structuredTextProjection.sourceText === decodedText &&
    structuredTextProjection.format === structuredTextFormat
      ? structuredTextProjection
      : null;
  const displayedText =
    currentStructuredTextProjection && structuredTextMode === "formatted"
      ? currentStructuredTextProjection.formattedText
      : decodedText;
  const displayedSyntaxTokens = currentStructuredTextProjection
    ? structuredTextMode === "formatted"
      ? currentStructuredTextProjection.formattedTokens
      : currentStructuredTextProjection.rawTokens
    : currentStructuredTextError
      ? currentStructuredTextError.rawTokens
      : null;

  const waitingForFormatting =
    structuredTextEligible &&
    structuredTextMode === "formatted" &&
    !currentStructuredTextProjection &&
    !currentStructuredTextError;
  useLayoutEffect(() => {
    const position = pendingScrollRef.current;
    if (!loaded || !position || previewKind === "text") {
      return;
    }
    const surface = contentScrollRef.current;
    if (surface) {
      // 新しい本文のスクロール範囲を超えた分はブラウザーが末尾に丸める。
      surface.scrollTop = position.top;
      surface.scrollLeft = position.left;
    }
    pendingScrollRef.current = null;
  }, [loaded, previewKind]);
  const textLines = useMemo(
    () => splitPreviewLines(displayedText),
    [displayedText],
  );
  const findMatches = useMemo(
    () => findPreviewTextMatches(textLines, findQuery),
    [findQuery, textLines],
  );

  useEffect(() => {
    const container =
      contentScrollRef.current?.querySelector<HTMLElement>(
        ".session-file-markdown",
      ) ?? null;
    if (!container || markdownMode !== "preview" || !isRichPreview) {
      renderedMarkdownIndexRef.current = null;
      renderedMarkdownMatchesRef.current = {
        offsets: new Uint32Array(0),
        normalizedQueryLength: 0,
      };
      setRenderedMarkdownMatchCount(0);
      return;
    }
    /** リッチ表示を索引化し、Reload 中は現在の検索結果を維持する。 */
    const rebuildIndex = () => {
      const index = createRenderedTextSearchIndex(
        container,
        (node) =>
          !node.parentElement?.closest(
            previewKind === "mermaid"
              ? ".message-mermaid-controls, svg style, svg defs"
              : ".message-mermaid-controls",
          ),
      );
      if (
        scrollToFindMatch &&
        renderedMarkdownIndexRef.current?.normalizedText !==
          index.normalizedText
      ) {
        setCurrentMatch(0);
      }
      renderedMarkdownIndexRef.current = index;
      setRenderedMarkdownIndexRevision((current) => current + 1);
    };
    rebuildIndex();
    const observer = new MutationObserver(rebuildIndex);
    observer.observe(container, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    return () => observer.disconnect();
  }, [
    decodedText,
    isRichPreview,
    markdownMode,
    previewKind,
    scrollToFindMatch,
  ]);

  useLayoutEffect(() => {
    const index = renderedMarkdownIndexRef.current;
    const matches = index
      ? findRenderedTextMatchOffsets(index, findQuery)
      : { offsets: new Uint32Array(0), normalizedQueryLength: 0 };
    renderedMarkdownMatchesRef.current = matches;
    setRenderedMarkdownMatchCount(matches.offsets.length);
  }, [findQuery, renderedMarkdownIndexRevision]);

  const activeFindMatchCount =
    isRichPreview && markdownMode === "preview"
      ? renderedMarkdownMatchCount
      : findMatches.length;
  const activeCurrentMatch = clampFindMatchIndex(
    currentMatch,
    activeFindMatchCount,
  );

  useLayoutEffect(() => {
    if (!findOpen || markdownMode !== "preview" || !isRichPreview) {
      return;
    }
    const index = renderedMarkdownIndexRef.current;
    const matches = renderedMarkdownMatchesRef.current;
    if (!index) {
      return;
    }
    const resolvedMatches = resolveRenderedTextMatches(index, matches);
    const resolvedCurrentMatch = resolveRenderedTextMatch(
      index,
      matches,
      activeCurrentMatch,
    );
    applyRenderedTextHighlights(
      document,
      resolvedMatches,
      resolvedCurrentMatch,
    );
    if (scrollToFindMatch) {
      scrollRenderedTextMatchIntoView(resolvedCurrentMatch);
    }
    return () => clearRenderedTextHighlights(document);
  }, [
    activeCurrentMatch,
    findOpen,
    findQuery,
    isRichPreview,
    markdownMode,
    renderedMarkdownIndexRevision,
    scrollToFindMatch,
  ]);

  useEffect(() => {
    if (
      !loaded ||
      (loaded.descriptor.kind !== "image" && loaded.descriptor.kind !== "svg")
    ) {
      setImageObjectUrl("");
      return;
    }
    const objectUrl = URL.createObjectURL(
      new Blob([copyBytesToArrayBuffer(loaded.bytes)], {
        type: loaded.descriptor.mimeType,
      }),
    );
    setImageObjectUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [loaded]);

  useShortcutScope("file-preview");
  /** プレビュー内の検索を開く。HTMLの場合は検索対象である原文表示へ切り替える。 */
  const openFind = () => {
    if (previewKind === "html") {
      setMarkdownMode("source");
    }
    setScrollToFindMatch(true);
    setFindOpen(true);
    setFeedback("");
  };
  useShortcutCommandHandler(SHORTCUT_COMMAND_IDS.filePreviewFind, () => {
    if (previewKind === "pdf") {
      pdfPreviewRef.current?.find();
      setFeedback("");
    } else if (previewKind === "text" || isDocumentPreview) {
      openFind();
    } else {
      setFeedback(
        "Find is available for text, Markdown, Mermaid, HTML source, and Git diff previews.",
      );
    }
    return true;
  });
  useShortcutCommandHandler(SHORTCUT_COMMAND_IDS.filePreviewClose, () => {
    if (findOpen) {
      setFindOpen(false);
      return true;
    }
    if (backNavigation) {
      backNavigation.onBack();
      return true;
    }
    return false;
  });

  const navigateMatch = useCallback(
    (direction: 1 | -1) => {
      setScrollToFindMatch(true);
      if (isRichPreview && markdownMode === "preview") {
        const matches = renderedMarkdownMatchesRef.current;
        const index = renderedMarkdownIndexRef.current;
        if (!index || matches.offsets.length === 0) {
          return;
        }
        setCurrentMatch((current) => {
          const next =
            (clampFindMatchIndex(current, matches.offsets.length) +
              direction +
              matches.offsets.length) %
            matches.offsets.length;
          return next;
        });
        return;
      }
      if (findMatches.length === 0) {
        return;
      }
      setCurrentMatch(
        (current) =>
          (clampFindMatchIndex(current, findMatches.length) +
            direction +
            findMatches.length) %
          findMatches.length,
      );
    },
    [findMatches.length, isRichPreview, markdownMode],
  );
  const openCurrentFile = useCallback(async () => {
    if (!api || busyAction !== null) {
      return;
    }
    const actionRevision = beginAction("open");
    if (actionRevision === null) {
      return;
    }
    const revision = loadRevisionRef.current;
    try {
      const result = await api.openSessionFile(request);
      if (loadRevisionRef.current === revision) {
        setFeedback(result.status === "opened" ? "" : result.message);
      }
    } catch (error) {
      if (loadRevisionRef.current === revision) {
        setFeedback(
          error instanceof Error
            ? error.message
            : "The file could not be opened.",
        );
      }
    } finally {
      finishAction(actionRevision);
    }
  }, [api, beginAction, busyAction, finishAction, request]);

  const revealCurrentFile = useCallback(async () => {
    if (!api || busyAction !== null) {
      return;
    }
    const actionRevision = beginAction("reveal");
    if (actionRevision === null) {
      return;
    }
    const revision = loadRevisionRef.current;
    try {
      const result = await api.openSessionFile({ ...request, reveal: true });
      if (loadRevisionRef.current === revision) {
        setFeedback(
          result.status === "revealed" || result.status === "opened"
            ? ""
            : result.message,
        );
      }
    } catch (error) {
      if (loadRevisionRef.current === revision) {
        setFeedback(
          error instanceof Error
            ? error.message
            : "The file could not be revealed.",
        );
      }
    } finally {
      finishAction(actionRevision);
    }
  }, [api, beginAction, busyAction, finishAction, request]);

  const copyCurrentFile = useCallback(async () => {
    if (!api || !fileObjectCopyAvailable || busyAction !== null) {
      return;
    }
    const actionRevision = beginAction("copy-file");
    if (actionRevision === null) {
      return;
    }
    const revision = loadRevisionRef.current;
    try {
      const result = await api.copySessionFileObject({ resource: request });
      if (loadRevisionRef.current === revision) {
        setCopyFeedback({
          message: result.message,
          tone: getSessionFileObjectCopyFeedbackTone(result),
        });
      }
    } catch {
      if (loadRevisionRef.current === revision) {
        setCopyFeedback({
          message: "File could not be copied.",
          tone: "error",
        });
      }
    } finally {
      finishAction(actionRevision);
    }
  }, [
    api,
    beginAction,
    busyAction,
    fileObjectCopyAvailable,
    finishAction,
    request,
  ]);

  const copyPreviewImage = useCallback(async () => {
    if (
      !api ||
      !imageViewport.imageRef.current ||
      !imageViewport.viewportRef.current ||
      busyAction !== null
    ) {
      return;
    }
    const point = resolveVisibleImageCopyPoint(
      imageViewport.imageRef.current,
      imageViewport.viewportRef.current,
    );
    if (!point) {
      setCopyFeedback({
        message: "The image is not currently visible.",
        tone: "error",
      });
      return;
    }
    const actionRevision = beginAction("copy-image");
    if (actionRevision === null) {
      return;
    }
    const revision = loadRevisionRef.current;
    try {
      const result = await api.copySessionFilePreviewImage({
        sessionId: request.sessionId,
        point,
      });
      if (loadRevisionRef.current === revision) {
        setCopyFeedback({
          message:
            result.status === "copied" ? "Image copied." : result.message,
          tone: result.status === "copied" ? "success" : "error",
        });
      }
    } catch {
      if (loadRevisionRef.current === revision) {
        setCopyFeedback({
          message: "Image could not be copied.",
          tone: "error",
        });
      }
    } finally {
      finishAction(actionRevision);
    }
  }, [
    api,
    beginAction,
    busyAction,
    finishAction,
    imageViewport.imageRef,
    imageViewport.viewportRef,
    request.sessionId,
  ]);

  const showPreviewImageContextMenu = useCallback(
    async (event: ReactMouseEvent<HTMLImageElement>) => {
      event.preventDefault();
      if (!api || busyAction !== null) {
        return;
      }
      const actionRevision = beginAction("context-menu");
      if (actionRevision === null) {
        return;
      }
      const revision = loadRevisionRef.current;
      try {
        const result = await api.showSessionFilePreviewImageContextMenu({
          sessionId: request.sessionId,
          point: {
            x: Math.max(0, Math.round(event.clientX)),
            y: Math.max(0, Math.round(event.clientY)),
          },
        });
        if (
          loadRevisionRef.current === revision &&
          result.status !== "dismissed"
        ) {
          setCopyFeedback({
            message:
              result.status === "copied"
                ? "Image copied."
                : result.status === "copied-path"
                  ? "Path copied."
                  : result.message,
            tone: result.status === "failed" ? "error" : "success",
          });
        }
      } catch {
        if (loadRevisionRef.current === revision) {
          setCopyFeedback({
            message: "Image context menu could not be opened.",
            tone: "error",
          });
        }
      } finally {
        finishAction(actionRevision);
      }
    },
    [api, beginAction, busyAction, finishAction, request.sessionId],
  );

  const handleOpenMarkdownPath = useCallback(
    (target: string) => {
      if (!api || busyAction !== null) {
        return;
      }
      const trimmedTarget = target.trim();
      if (!trimmedTarget || trimmedTarget.startsWith("#")) {
        return;
      }
      const actionRevision = beginAction("open-path");
      if (actionRevision === null) {
        return;
      }
      const revision = loadRevisionRef.current;
      void openMarkdownPathTarget(
        trimmedTarget,
        { sessionId: request.sessionId, baseResource: request },
        api,
      )
        .then((result) => {
          if (loadRevisionRef.current === revision) {
            setFeedback(result.status === "opened" ? "" : result.message);
          }
        })
        .finally(() => {
          finishAction(actionRevision);
        });
    },
    [api, beginAction, busyAction, finishAction, request],
  );

  const openDiff = useCallback(
    async (scope: FileRootGitDiffScope) => {
      if (!onOpenDiff || busyAction !== null) {
        return;
      }
      const actionRevision = beginAction("open-diff");
      if (actionRevision === null) {
        return;
      }
      const revision = loadRevisionRef.current;
      try {
        const message = await onOpenDiff(scope);
        if (loadRevisionRef.current === revision) {
          setFeedback(message ?? "");
        }
      } catch (error) {
        if (loadRevisionRef.current === revision) {
          setFeedback(
            error instanceof Error ? error.message : "Git diff failed.",
          );
        }
      } finally {
        finishAction(actionRevision);
      }
    },
    [beginAction, busyAction, finishAction, onOpenDiff],
  );

  const structuredTextFeedback = currentStructuredTextError
    ? "Formatted preview is unavailable. Showing raw content."
    : loaded &&
        structuredTextFormat &&
        loaded.bytes.byteLength > STRUCTURED_TEXT_PREVIEW_MAX_BYTES
      ? `Formatted preview is skipped for files larger than ${formatFileByteLength(STRUCTURED_TEXT_PREVIEW_MAX_BYTES)}.`
      : "";
  const previewFeedback = [
    feedback,
    diffAvailabilityMessage,
    structuredTextFeedback,
  ].filter(Boolean);
  const contentLoading =
    loadState.status === "inspecting" || loadState.status === "loading";
  const toolbarKind = reloadPending ? reloadToolbar.kind : previewKind;
  const toolbarDocument =
    toolbarKind === "html" ||
    toolbarKind === "markdown" ||
    toolbarKind === "mermaid";
  const toolbarStructuredText = reloadPending
    ? reloadToolbar.structuredText
    : structuredTextEligible;

  return (
    <section
      className={`session-file-preview session-file-preview-with-path ${appearance.className}`}
      aria-label="File preview"
      aria-busy={
        contentLoading ||
        reloadPending ||
        Boolean(busyAction) ||
        diffLoadingScope !== null ||
        undefined
      }
    >
      <header className="session-file-preview-header session-file-preview-file-header">
        {backNavigation ? (
          <BackNavigationButton
            label={backNavigation.label}
            onBack={backNavigation.onBack}
          />
        ) : null}
        <div className="session-file-preview-title">
          <strong>
            {(reloadPending ? reloadToolbar.name : descriptor?.name) ??
              getSessionFileResourceDisplayPath(request).split(/[\\/]/).at(-1)}
          </strong>
          {isSessionFileGitCommitResource(request) ? (
            <span>Commit {request.commitId.slice(0, 7)}</span>
          ) : null}
        </div>
        <div className="session-file-preview-actions">
          {toolbarKind && toolbarKind !== "binary" ? (
            <PreviewColorToggle
              mode={appearance.mode}
              onToggle={appearance.toggle}
              disabled={contentLoading || reloadPending}
            />
          ) : null}
          {toolbarKind === "pdf" ? (
            <span
              ref={setPdfActionsContainer}
              className="session-pdf-selection-actions"
              role="group"
              aria-label="Selected PDF Text"
            >
              {reloadPending ? (
                <PdfPreviewSelectionActions
                  disabled
                  showQuote={Boolean(onQuoteText)}
                />
              ) : null}
            </span>
          ) : null}
          {toolbarKind === "text" || toolbarDocument ? (
            <select
              aria-label="Text encoding"
              value={encoding}
              disabled={reloadPending}
              onChange={(event) => {
                setScrollToFindMatch(true);
                setStructuredTextMode("formatted");
                setEncoding(
                  event.currentTarget.value as SessionFileEncodingSelection,
                );
              }}
            >
              {ENCODING_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          ) : null}
          {toolbarDocument ? (
            <div
              className="session-file-preview-segmented"
              role="group"
              aria-label={`${toolbarKind === "html" ? "HTML" : toolbarKind === "mermaid" ? "Mermaid" : "Markdown"} display mode`}
            >
              <button
                type="button"
                className={markdownMode === "preview" ? "is-active" : ""}
                aria-pressed={markdownMode === "preview"}
                disabled={reloadPending}
                onClick={() => {
                  setScrollToFindMatch(true);
                  if (previewKind === "html") {
                    setFindOpen(false);
                  }
                  setMarkdownMode("preview");
                }}
              >
                Preview
              </button>
              <button
                type="button"
                className={markdownMode === "source" ? "is-active" : ""}
                aria-pressed={markdownMode === "source"}
                disabled={reloadPending}
                onClick={() => {
                  setScrollToFindMatch(true);
                  setMarkdownMode("source");
                }}
              >
                Source
              </button>
            </div>
          ) : null}
          {toolbarStructuredText ? (
            <div
              className="session-file-preview-segmented"
              role="group"
              aria-label="Structured text display mode"
            >
              <button
                type="button"
                className={
                  structuredTextMode === "formatted" ? "is-active" : ""
                }
                aria-pressed={structuredTextMode === "formatted"}
                disabled={reloadPending || !currentStructuredTextProjection}
                onClick={() => setStructuredTextMode("formatted")}
              >
                Formatted
              </button>
              <button
                type="button"
                className={structuredTextMode === "raw" ? "is-active" : ""}
                aria-pressed={structuredTextMode === "raw"}
                disabled={reloadPending}
                onClick={() => setStructuredTextMode("raw")}
              >
                Raw
              </button>
            </div>
          ) : null}
          {toolbarKind === "image" || toolbarKind === "svg" ? (
            <>
              <button
                type="button"
                aria-busy={busyAction === "copy-image" || undefined}
                disabled={
                  reloadPending || !imageObjectUrl || busyAction !== null
                }
                onClick={() => void copyPreviewImage()}
              >
                <ButtonContent
                  busy={busyAction === "copy-image"}
                  busyLabel="Copying image"
                >
                  Copy Image
                </ButtonContent>
              </button>
              <ImageZoomControls
                controller={
                  reloadPending
                    ? { ...imageViewport, ...reloadToolbar.imageZoom }
                    : imageViewport
                }
                disabled={reloadPending}
                className="session-file-preview-segmented"
                fitAriaLabel="Fit image to preview"
              />
            </>
          ) : null}
          {onOpenDiff && diffScopes.length > 0
            ? diffScopes.map((scope) => (
                <button
                  key={scope}
                  type="button"
                  aria-busy={diffLoadingScope === scope || undefined}
                  disabled={diffLoadingScope !== null || busyAction !== null}
                  onClick={() => void openDiff(scope)}
                >
                  <ButtonContent
                    busy={diffLoadingScope === scope}
                    busyLabel="Loading diff"
                  >
                    {diffScopes.length === 1
                      ? "Open Diff"
                      : scope === "staged"
                        ? "Staged Diff"
                        : "Working Tree Diff"}
                  </ButtonContent>
                </button>
              ))
            : null}
          {currentFileActionsAvailable && fileObjectCopyAvailable ? (
            <button
              type="button"
              aria-busy={busyAction === "copy-file" || undefined}
              disabled={busyAction !== null}
              onClick={() => void copyCurrentFile()}
            >
              <ButtonContent
                busy={busyAction === "copy-file"}
                busyLabel="Copying file"
              >
                Copy File
              </ButtonContent>
            </button>
          ) : null}
          {toolbarKind === "text" || toolbarDocument ? (
            <button
              type="button"
              disabled={reloadPending}
              onClick={openFind}
              title={getShortcutTooltip(
                SHORTCUT_COMMAND_IDS.filePreviewFind,
                undefined,
                keyboardShortcuts,
              )}
            >
              Find
            </button>
          ) : null}
          <button
            type="button"
            aria-busy={reloadPending || undefined}
            disabled={contentLoading || reloadPending || Boolean(busyAction)}
            onClick={() => {
              if (contentLoading || reloadPending || busyAction) {
                return;
              }
              const surface = contentScrollRef.current;
              if (surface) {
                pendingScrollRef.current = {
                  top: surface.scrollTop,
                  left: surface.scrollLeft,
                };
                setScrollToFindMatch(false);
                setCurrentMatch(activeCurrentMatch);
              }
              setReloadToolbar({
                source,
                name: descriptor?.name,
                kind: previewKind,
                structuredText: structuredTextEligible,
                imageZoom: {
                  effectiveZoom: imageViewport.effectiveZoom,
                  zoom: imageViewport.zoom,
                },
              });
              setReloadRevision((current) => current + 1);
            }}
          >
            <ButtonContent busy={reloadPending} busyLabel="Reloading">
              Reload
            </ButtonContent>
          </button>
          {currentFileActionsAvailable ? (
            <>
              <button
                type="button"
                aria-busy={busyAction === "open" || undefined}
                disabled={busyAction !== null}
                onClick={() => void openCurrentFile()}
              >
                <ButtonContent
                  busy={busyAction === "open"}
                  busyLabel="Opening file"
                >
                  Open
                </ButtonContent>
              </button>
              <button
                type="button"
                aria-busy={busyAction === "reveal" || undefined}
                disabled={busyAction !== null}
                onClick={() => void revealCurrentFile()}
              >
                <ButtonContent
                  busy={busyAction === "reveal"}
                  busyLabel="Showing file in Explorer"
                >
                  Show In Explorer
                </ButtonContent>
              </button>
            </>
          ) : null}
        </div>
        {copyFeedback ? (
          <div className="session-file-preview-notification-layer">
            <AppNotification
              notification={copyFeedback}
              className="session-file-preview-copy-feedback"
            />
          </div>
        ) : null}
      </header>

      {descriptor ? (
        <div className="session-file-preview-path-region">
          <textarea
            className="session-file-preview-path"
            aria-label="Absolute file path"
            readOnly
            rows={1}
            value={descriptor.absoluteFilePath}
          />
        </div>
      ) : null}

      {findOpen &&
      descriptor &&
      (previewKind === "text" || isDocumentPreview) ? (
        <SessionContentFindBar
          open
          query={findQuery}
          currentMatch={activeCurrentMatch}
          matchCount={activeFindMatchCount}
          onQueryChange={(query) => {
            setCurrentMatch(0);
            setScrollToFindMatch(true);
            setFindQuery(query);
          }}
          onPrevious={() => navigateMatch(-1)}
          onNext={() => navigateMatch(1)}
          onClose={() => setFindOpen(false)}
        />
      ) : null}

      {loadState.status === "inspecting" ? (
        <div className="session-file-preview-loading">
          <LoadingIndicator label="Inspecting file" />
        </div>
      ) : null}
      {loadState.status === "loading" ? (
        loadState.descriptor.byteLength >= SESSION_FILE_LARGE_WARNING_BYTES ? (
          <div
            className="session-file-preview-loading"
            role="status"
            aria-live="polite"
            aria-label="Loading file content"
          >
            <progress
              aria-label="Loading file content"
              max={loadState.descriptor.byteLength}
              value={loadState.loadedBytes}
            />
            <span>
              {formatFileByteLength(loadState.loadedBytes)} /{" "}
              {formatFileByteLength(loadState.descriptor.byteLength)}
            </span>
          </div>
        ) : (
          <div className="session-file-preview-loading">
            <LoadingIndicator label="Loading file content" />
          </div>
        )
      ) : null}
      {loadState.status === "large-warning" ? (
        <div className="session-file-preview-large-warning">
          <strong>
            Large file: {formatFileByteLength(loadState.descriptor.byteLength)}
          </strong>
          <p>
            {isSessionFileGitCommitResource(request)
              ? "The file can still be opened. Loading materializes the selected commit blob in memory and replaces the previous preview."
              : "The file can still be opened. It is read in chunks and replaces the previous preview."}
          </p>
          <button
            type="button"
            aria-busy={busyAction === "load" || undefined}
            disabled={busyAction !== null}
            onClick={() => {
              if (busyAction) {
                return;
              }
              const actionRevision = beginAction("load");
              if (actionRevision === null) {
                return;
              }
              void loadDescriptor(
                loadState.descriptor,
                loadRevisionRef.current,
              ).finally(() => finishAction(actionRevision));
            }}
          >
            <ButtonContent
              busy={busyAction === "load"}
              busyLabel="Loading file"
            >
              Load Anyway
            </ButtonContent>
          </button>
        </div>
      ) : null}
      {loadState.status === "error" ? (
        <div className="session-file-preview-error" role="alert">
          {loadState.message}
        </div>
      ) : null}

      {loadState.status === "ready" &&
      descriptor &&
      previewKind === "binary" ? (
        <div className="session-file-preview-metadata">
          <strong>Preview is not available for this binary file.</strong>
          <dl>
            <div>
              <dt>Type</dt>
              <dd>{descriptor.mimeType}</dd>
            </div>
            <div>
              <dt>Size</dt>
              <dd>{formatFileByteLength(descriptor.byteLength)}</dd>
            </div>
            <div>
              <dt>Modified</dt>
              <dd>{descriptor.modifiedAt}</dd>
            </div>
          </dl>
          {currentFileActionsAvailable ? (
            <>
              <button
                type="button"
                aria-busy={busyAction === "open" || undefined}
                disabled={busyAction !== null}
                onClick={() => void openCurrentFile()}
              >
                <ButtonContent
                  busy={busyAction === "open"}
                  busyLabel="Opening file"
                >
                  Open In Default App
                </ButtonContent>
              </button>
              <button
                type="button"
                aria-busy={busyAction === "reveal" || undefined}
                disabled={busyAction !== null}
                onClick={() => void revealCurrentFile()}
              >
                <ButtonContent
                  busy={busyAction === "reveal"}
                  busyLabel="Showing file in Explorer"
                >
                  Show In Explorer
                </ButtonContent>
              </button>
            </>
          ) : null}
        </div>
      ) : null}

      {!reloadPending &&
      loadState.status === "ready" &&
      loaded &&
      previewKind === "pdf" ? (
        <PdfFilePreview
          ref={pdfPreviewRef}
          key={`${loadRevisionRef.current}:${descriptor?.revision}`}
          bytes={loaded.bytes}
          name={loaded.descriptor.name}
          actionsContainer={pdfActionsContainer}
          onCopyText={onCopyText}
          onQuoteText={onQuoteText}
          onOpenLink={handleOpenMarkdownPath}
        />
      ) : null}
      {loadState.status === "ready" && loaded && previewKind === "text" ? (
        <VirtualizedTextContent
          text={displayedText}
          copyText={onCopyText}
          quoteText={onQuoteText}
          matches={findMatches}
          currentMatchIndex={activeCurrentMatch}
          syntaxTokens={displayedSyntaxTokens}
          surfaceRef={contentScrollRef}
          scrollToMatch={scrollToFindMatch}
          pendingScrollRef={pendingScrollRef}
          waitingForFormatting={waitingForFormatting}
        />
      ) : null}
      {loadState.status === "ready" && loaded && isDocumentPreview ? (
        markdownMode === "preview" ? (
          previewKind === "html" ? (
            <HtmlPreview
              key={reloadRevision}
              html={decodedText}
              source={{ kind: "resource", resource: request }}
              title={descriptor?.name ?? "HTML Preview"}
              className="session-file-html"
              colorMode={appearance.mode}
              onFind={openFind}
            />
          ) : (
            <SelectionTextActionSurface
              className="session-file-markdown-scroll"
              onCopyText={onCopyText}
              onQuoteText={onQuoteText}
              surfaceRef={contentScrollRef}
            >
              <PreviewColorContext.Provider value={appearance.mode}>
                {previewKind === "mermaid" ? (
                  <div className="session-file-markdown session-file-mermaid">
                    <MermaidDiagram
                      source={decodedText}
                      onOpenPath={handleOpenMarkdownPath}
                      resolveImageSource={resolveMarkdownImageSource}
                    />
                  </div>
                ) : (
                  <MessageRichText
                    text={decodedText}
                    className="session-file-markdown"
                    onOpenPath={handleOpenMarkdownPath}
                    resolveImageSource={resolveMarkdownImageSource}
                    markdownLinkFileContext={markdownLinkFileContext}
                    markdownImageContext={imageContext}
                  />
                )}
              </PreviewColorContext.Provider>
            </SelectionTextActionSurface>
          )
        ) : (
          <VirtualizedTextContent
            text={decodedText}
            copyText={onCopyText}
            quoteText={onQuoteText}
            matches={findMatches}
            currentMatchIndex={activeCurrentMatch}
            syntaxTokens={
              sourceHighlight?.text === decodedText &&
              sourceHighlight.format === documentSourceFormat
                ? sourceHighlight.tokens
                : null
            }
            surfaceRef={contentScrollRef}
            scrollToMatch={scrollToFindMatch}
            pendingScrollRef={pendingScrollRef}
          />
        )
      ) : null}
      {loadState.status === "ready" &&
      loaded &&
      descriptor &&
      (previewKind === "image" || previewKind === "svg") ? (
        imageObjectUrl ? (
          <ImageViewport
            controller={imageViewport}
            src={imageObjectUrl}
            alt={descriptor.name}
            viewportClassName="session-file-image-scroll"
            canvasClassName="session-file-image-canvas"
            imageClassName="session-file-image"
            onImageContextMenu={(event) =>
              void showPreviewImageContextMenu(event)
            }
          />
        ) : null
      ) : null}
      {previewFeedback.length > 0 ? (
        <p className="session-file-preview-feedback" role="alert">
          {previewFeedback.map((message, index) => (
            <span key={message}>
              {index > 0 ? <br /> : null}
              {message}
            </span>
          ))}
          {currentStructuredTextError ? (
            <StructuredTextErrorDetails
              message={currentStructuredTextError.message}
            />
          ) : null}
        </p>
      ) : null}
    </section>
  );
}

/** Git差分に表示する原文と世代、および差分からの遷移・再取得を担う親側の処理。 */
export type SessionDiffPreviewProps = {
  title: string;
  previewRevision: number;
  patch: string;
  backNavigation?: {
    label: string;
    onBack: () => void;
  };
  onCopyText: (text: string) => void;
  onQuoteText?: (text: string) => void;
  onOpenPreview?: () => Promise<string | null>;
  onOpenBeforePreview?: () => Promise<string | null>;
  onOpenAfterPreview?: () => Promise<string | null>;
  onReload?: () => Promise<string | null>;
  loading?: boolean;
  reloadPending?: boolean;
  contextLabel?: string;
};

/** Git差分を左右またはインラインで表示し、検索・再取得・比較元や比較先のプレビューへの遷移を扱う。 */
export function SessionDiffPreview({
  title,
  previewRevision,
  patch,
  backNavigation,
  onCopyText,
  onQuoteText,
  onOpenPreview,
  onOpenBeforePreview,
  onOpenAfterPreview,
  onReload,
  loading = false,
  reloadPending = false,
  contextLabel,
}: SessionDiffPreviewProps) {
  const keyboardShortcuts = useShortcutSettings();
  const [viewMode, setViewMode] = useState<"split" | "inline">("split");
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [currentMatch, setCurrentMatch] = useState(0);
  const [feedback, setFeedback] = useState("");
  const [navigationAction, setNavigationAction] = useState<
    "preview" | "before" | "after" | null
  >(null);
  const previewIdentity = `${title}\0${previewRevision}`;
  const previewIdentityRef = useRef(previewIdentity);
  const navigationRevisionRef = useRef(0);
  const reloadRevisionRef = useRef(0);
  if (previewIdentityRef.current !== previewIdentity) {
    previewIdentityRef.current = previewIdentity;
    navigationRevisionRef.current += 1;
    reloadRevisionRef.current += 1;
  }
  const lines = useMemo(() => splitPreviewLines(patch), [patch]);
  const matches = useMemo(
    () => findPreviewTextMatches(lines, query),
    [lines, query],
  );
  const activeCurrentMatch = clampFindMatchIndex(currentMatch, matches.length);

  useEffect(() => {
    setCurrentMatch(0);
  }, [query]);

  useEffect(() => {
    setCurrentMatch((current) => clampFindMatchIndex(current, matches.length));
  }, [matches.length]);

  useEffect(() => {
    setFeedback("");
    setNavigationAction(null);
  }, [previewIdentity]);

  useShortcutScope("file-preview");
  useShortcutCommandHandler(SHORTCUT_COMMAND_IDS.filePreviewFind, () => {
    if (loading || reloadPending || navigationAction !== null) {
      return false;
    }
    setFindOpen(true);
    return true;
  });
  useShortcutCommandHandler(SHORTCUT_COMMAND_IDS.filePreviewClose, () => {
    if (findOpen) {
      setFindOpen(false);
      return true;
    }
    if (backNavigation) {
      backNavigation.onBack();
      return true;
    }
    return false;
  });

  /** 一致があれば指定方向に一件移動し、端に達したら反対端へ循環する。 */
  const navigate = (direction: 1 | -1) => {
    if (matches.length > 0) {
      setCurrentMatch(
        (current) =>
          (clampFindMatchIndex(current, matches.length) +
            direction +
            matches.length) %
          matches.length,
      );
    }
  };

  /** 他の操作や再取得を待っていないときだけ更新を依頼し、同じ差分の最新応答だけを通知する。 */
  const reload = async () => {
    if (!onReload || loading || reloadPending || navigationAction) {
      return;
    }
    const revision = ++reloadRevisionRef.current;
    try {
      const message = await onReload();
      if (
        revision === reloadRevisionRef.current &&
        previewIdentityRef.current === previewIdentity
      ) {
        setFeedback(message ?? "");
      }
    } catch (error) {
      if (
        revision === reloadRevisionRef.current &&
        previewIdentityRef.current === previewIdentity
      ) {
        setFeedback(
          error instanceof Error ? error.message : "Git diff failed.",
        );
      }
    }
  };

  /** 一つずつファイルプレビューを開き、差分や操作が切り替わった後に旧結果を表示しない。 */
  const openPreviewAction = async (
    action: (() => Promise<string | null>) | undefined,
    fallbackMessage: string,
    actionName: "preview" | "before" | "after",
  ) => {
    if (!action || navigationAction) {
      return;
    }
    const revision = ++navigationRevisionRef.current;
    setNavigationAction(actionName);
    try {
      const message = await action();
      if (
        revision === navigationRevisionRef.current &&
        previewIdentityRef.current === previewIdentity
      ) {
        setFeedback(message ?? "");
      }
    } catch (error) {
      if (
        revision === navigationRevisionRef.current &&
        previewIdentityRef.current === previewIdentity
      ) {
        setFeedback(error instanceof Error ? error.message : fallbackMessage);
      }
    } finally {
      if (revision === navigationRevisionRef.current) {
        setNavigationAction(null);
      }
    }
  };

  return (
    <section
      className="session-file-preview session-diff-preview"
      aria-label="Git diff preview"
      aria-busy={
        loading || reloadPending || navigationAction !== null || undefined
      }
    >
      <header className="session-file-preview-header">
        {backNavigation ? (
          <BackNavigationButton
            label={backNavigation.label}
            onBack={backNavigation.onBack}
          />
        ) : null}
        <div className="session-file-preview-title">
          <strong>{title}</strong>
          <span>Git Diff</span>
          {contextLabel ? (
            <span className="session-diff-preview-context">{contextLabel}</span>
          ) : null}
        </div>
        <div className="session-file-preview-actions">
          <div
            className="session-file-preview-segmented"
            role="group"
            aria-label="Git diff display mode"
          >
            <button
              type="button"
              className={viewMode === "split" ? "is-active" : ""}
              aria-pressed={viewMode === "split"}
              disabled={loading || reloadPending}
              onClick={() => setViewMode("split")}
            >
              Split
            </button>
            <button
              type="button"
              className={viewMode === "inline" ? "is-active" : ""}
              aria-pressed={viewMode === "inline"}
              disabled={loading || reloadPending}
              onClick={() => setViewMode("inline")}
            >
              Inline
            </button>
          </div>
          {onOpenPreview ? (
            <button
              type="button"
              aria-busy={navigationAction === "preview" || undefined}
              disabled={navigationAction !== null}
              onClick={() =>
                void openPreviewAction(
                  onOpenPreview,
                  "The file preview could not be opened.",
                  "preview",
                )
              }
            >
              <ButtonContent
                busy={navigationAction === "preview"}
                busyLabel="Opening preview"
              >
                Open Preview
              </ButtonContent>
            </button>
          ) : null}
          {onOpenBeforePreview ? (
            <button
              type="button"
              aria-busy={navigationAction === "before" || undefined}
              disabled={navigationAction !== null}
              onClick={() =>
                void openPreviewAction(
                  onOpenBeforePreview,
                  "The before preview could not be opened.",
                  "before",
                )
              }
            >
              <ButtonContent
                busy={navigationAction === "before"}
                busyLabel="Opening before preview"
              >
                Open Before
              </ButtonContent>
            </button>
          ) : null}
          {onOpenAfterPreview ? (
            <button
              type="button"
              aria-busy={navigationAction === "after" || undefined}
              disabled={navigationAction !== null}
              onClick={() =>
                void openPreviewAction(
                  onOpenAfterPreview,
                  "The after preview could not be opened.",
                  "after",
                )
              }
            >
              <ButtonContent
                busy={navigationAction === "after"}
                busyLabel="Opening after preview"
              >
                Open After
              </ButtonContent>
            </button>
          ) : null}
          <button
            type="button"
            disabled={loading || reloadPending || navigationAction !== null}
            onClick={() => setFindOpen(true)}
            title={getShortcutTooltip(
              SHORTCUT_COMMAND_IDS.filePreviewFind,
              undefined,
              keyboardShortcuts,
            )}
          >
            Find
          </button>
          {onReload ? (
            <button
              type="button"
              aria-busy={(reloadPending && !loading) || undefined}
              disabled={loading || reloadPending || navigationAction !== null}
              onClick={() => void reload()}
            >
              <ButtonContent
                busy={reloadPending && !loading}
                busyLabel="Reloading"
              >
                Reload
              </ButtonContent>
            </button>
          ) : null}
        </div>
      </header>
      <SessionContentFindBar
        open={!loading && !reloadPending && findOpen}
        query={query}
        currentMatch={activeCurrentMatch}
        matchCount={matches.length}
        onQueryChange={setQuery}
        onPrevious={() => navigate(-1)}
        onNext={() => navigate(1)}
        onClose={() => setFindOpen(false)}
      />
      {loading ? (
        <div className="session-file-preview-loading">
          <LoadingIndicator label="Loading Git diff" />
        </div>
      ) : viewMode === "split" ? (
        <VirtualizedSplitDiffContent
          patch={patch}
          copyText={onCopyText}
          quoteText={onQuoteText}
          matches={matches}
          currentMatchIndex={activeCurrentMatch}
        />
      ) : (
        <VirtualizedTextContent
          text={patch}
          copyText={onCopyText}
          quoteText={onQuoteText}
          matches={matches}
          currentMatchIndex={activeCurrentMatch}
          variant="diff"
        />
      )}
      {feedback ? (
        <p className="session-file-preview-feedback" role="alert">
          {feedback}
        </p>
      ) : null}
    </section>
  );
}
