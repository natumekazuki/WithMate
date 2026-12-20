import path from "node:path";
import type { ToolCallContent } from "@agentclientprotocol/sdk/unstable";
import type { ChangedFile } from "../../../src-shared/session/runtime-state.js";
import { isPathWithinDirectory } from "../../files/additional-directories.js";
import { buildDiffRows } from "../../../src-shared/file-explorer/line-diff.js";
import { summarizeChangedFile } from "../provider-artifact.js";

/** 認可済みの表示ルートにある、native が返した編集前後のテキスト。 */
type NativeEdit = { before: string | null; after: string; removed: boolean };
/** 許可された表示パスと差分本文だけ。本文を保留できない場合も、判明しているパスは残す。 */
type PendingChange =
  { path: string; before: string | null; after: string } | { path: string };
/** Tool の先行通知は確定まで隔離する。パスも保持できない場合は定数一つだけで表す。 */
export type PendingAntigravityDiff =
  { changes: PendingChange[]; bytes: number } | "unknown-paths";
const MAX_FILES = 200;
const MAX_BYTES = 1024 * 1024;
const MAX_EDIT_BYTES = 128 * 1024;
const MAX_ROWS = 5_000;

/** 前後テキストを配列化する前に、展開され得る行数の上限を数える。 */
function lineCount(text: string | null): number {
  if (!text) return 0;
  let lines = 1;
  for (const char of text) {
    if (char === "\n" && ++lines > MAX_ROWS) break;
  }
  return lines;
}

/** UTF-8 の保存予算に対して、前後の全文の合計を数える。 */
function editBytes(before: string | null, after: string): number {
  return Buffer.byteLength(before ?? "") + Buffer.byteLength(after);
}

/** ACP が完了済み tool で報告した差分だけを保持する。ローカルファイルは再読取しない。 */
export class AntigravityDiffs {
  private readonly edits = new Map<string, NativeEdit>();
  private pendingCount = 0;
  private pendingBytes = 0;
  private retainedBytes = 0;
  partial = false;

  /** workspace を相対表示の基準にし、追加ルートは絶対パスを保つ。 */
  constructor(
    private readonly workspace: string,
    private readonly additional: readonly string[],
  ) {}

  /** 実行途中の通知からは少量の差分だけを保持し、完了時にのみ確定済みの編集へ渡す。 */
  update(
    previous: PendingAntigravityDiff | undefined,
    content: ToolCallContent[] | null | undefined,
    toolKind: string,
    status: string,
  ): PendingAntigravityDiff | undefined {
    if (content == null && status !== "completed" && status !== "failed")
      return previous;
    // 先行通知の置換・終端で予算を返す。失敗時は確定済み差分と Partial に影響させない。
    if (previous && previous !== "unknown-paths") {
      this.pendingBytes -= previous.bytes;
      this.pendingCount -= previous.changes.length;
    }
    if (status === "failed") return;
    if (status === "completed") {
      // 終端に明示された content が正本。省略時だけ先行通知を確定する。
      if (content != null) {
        for (const item of content) {
          if (item.type !== "diff") continue;
          const displayPath = this.displayPath(item.path);
          if (displayPath)
            this.record(
              displayPath,
              item.oldText ?? null,
              item.newText,
              toolKind,
            );
        }
      } else if (previous === "unknown-paths") {
        // 対象を特定できないまま成功した場合は、古い結果を最終結果として提示しない。
        this.edits.clear();
        this.retainedBytes = 0;
        this.partial = true;
      } else if (previous) {
        for (const change of previous.changes) {
          if ("after" in change)
            this.record(change.path, change.before, change.after, toolKind);
          else this.omit(change.path);
        }
      }
      return;
    }
    if (!content) return;
    const changes: PendingChange[] = [];
    let bytes = 0;
    // 全ツールで保留上限を共有し、描画に不要な ACP メタデータや領域外の差分は保持しない。
    for (const item of content) {
      if (item.type !== "diff") continue;
      const displayPath = this.displayPath(item.path);
      if (!displayPath) continue;
      const pathBytes = Buffer.byteLength(displayPath);
      const available = MAX_BYTES - this.pendingBytes - bytes;
      if (
        this.pendingCount + changes.length >= MAX_FILES ||
        pathBytes > Math.min(MAX_EDIT_BYTES, available)
      )
        return "unknown-paths";
      const before = item.oldText ?? null;
      const size = pathBytes + editBytes(before, item.newText);
      if (size > Math.min(MAX_EDIT_BYTES, available)) {
        changes.push({ path: displayPath });
        bytes += pathBytes;
      } else {
        changes.push({ path: displayPath, before, after: item.newText });
        bytes += size;
      }
    }
    if (!changes.length) return;
    this.pendingCount += changes.length;
    this.pendingBytes += bytes;
    return { changes, bytes };
  }

  /** 認可済みのファイルだけを表示用のパスに変換し、新しいファイル読取は行わない。 */
  private displayPath(filename: string): string | null {
    // Windows の agy が返す /C:/... を比較前にドライブ付きパスへ戻す。
    const nativePath =
      process.platform === "win32" && /^\/[a-z]:[\\/]/i.test(filename)
        ? filename.slice(1)
        : filename;
    if (!path.isAbsolute(nativePath)) return null;
    const absolute = path.resolve(nativePath);
    if (isPathWithinDirectory(absolute, this.workspace))
      return path.relative(this.workspace, absolute) || null;
    return this.additional.some((directory) =>
      isPathWithinDirectory(absolute, directory),
    )
      ? absolute
      : null;
  }

  /** 省略が確定したパスの古い差分を破棄し、他パスの確定結果は保持する。 */
  private omit(displayPath: string): void {
    this.removeEdit(displayPath);
    this.partial = true;
  }

  /** 以前の差分とその使用量を取り除く。 */
  private removeEdit(displayPath: string): void {
    const previous = this.edits.get(displayPath);
    if (previous) {
      this.retainedBytes -=
        Buffer.byteLength(displayPath) +
        editBytes(previous.before, previous.after);
      this.edits.delete(displayPath);
    }
  }

  /** 連続した確定編集だけをまとめ、保持予算を超えたパスの過去値は使わない。 */
  private record(
    displayPath: string,
    before: string | null,
    after: string,
    toolKind: string,
  ): void {
    const previous = this.edits.get(displayPath);
    const first =
      previous && (previous.removed ? null : previous.after) === before
        ? previous.before
        : before;
    const bytes = Buffer.byteLength(displayPath) + editBytes(first, after);
    // Map の既存キーは位置を維持し、確定ファイルの表示順を変えない。
    const previousBytes = previous
      ? Buffer.byteLength(displayPath) +
        editBytes(previous.before, previous.after)
      : 0;
    const retained = this.retainedBytes - previousBytes + bytes;
    if (
      (!previous && this.edits.size >= MAX_FILES) ||
      bytes > MAX_EDIT_BYTES ||
      retained > MAX_BYTES
    ) {
      this.omit(displayPath);
      return;
    }
    this.retainedBytes = retained;
    this.edits.set(displayPath, {
      before: first,
      after,
      removed: toolKind === "delete" && after === "",
    });
  }

  /** 真に差のあるファイルを共通 Details と差分表示へ渡す。 */
  changedFiles(): ChangedFile[] {
    let remainingRows = MAX_ROWS;
    return [...this.edits].flatMap(([relative, { before, after, removed }]) => {
      const next = removed ? null : after;
      if (next === before) return [];
      const kind = removed ? "delete" : before === null ? "add" : "edit";
      const canExpand = lineCount(before) + lineCount(next) <= remainingRows;
      const diffRows = canExpand ? buildDiffRows(before, next) : [];
      if (!canExpand) this.partial = true;
      remainingRows -= diffRows.length;
      return [
        {
          path: relative,
          kind,
          summary: summarizeChangedFile(kind, relative),
          diffRows,
        },
      ];
    });
  }
}
