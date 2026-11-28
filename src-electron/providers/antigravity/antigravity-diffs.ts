import path from "node:path";
import type { ToolCallContent } from "@agentclientprotocol/sdk/unstable";
import type { ChangedFile } from "../../../src-shared/session/runtime-state.js";
import { isPathWithinDirectory } from "../../files/additional-directories.js";
import { buildDiffRows, summarizeChangedFile } from "../provider-artifact.js";

/** 認可済みの表示ルートにある、native が返した編集前後のテキスト。 */
type NativeEdit = { before: string | null; after: string; removed: boolean };
/** ACP の本文や端末情報を除き、保持上限の対象となる差分 block だけを取り出す。 */
type DiffContent = Extract<ToolCallContent, { type: "diff" }>;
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
  private readonly pending = new Map<
    string,
    { items: DiffContent[]; size: number }
  >();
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
    toolCallId: string,
    content: ToolCallContent[] | null | undefined,
    toolKind: string,
    status: string,
  ): void {
    const previous = this.pending.get(toolCallId);
    if (content || status === "completed" || status === "failed") {
      this.pending.delete(toolCallId);
      this.pendingBytes -= previous?.size ?? 0;
    }
    if (status === "failed") return;
    if (status === "completed") {
      this.record(content ?? previous?.items ?? [], toolKind);
      return;
    }
    if (!content) return;
    const items: DiffContent[] = [];
    let size = 0;
    // 生の通知を Turn 全体で握らず、保留中の差分の量も制限する。
    for (const item of content) {
      if (item.type !== "diff") continue;
      const bytes =
        Buffer.byteLength(item.path) +
        editBytes(item.oldText ?? null, item.newText);
      if (
        items.length >= MAX_FILES ||
        this.pending.size >= MAX_FILES ||
        bytes > MAX_EDIT_BYTES ||
        this.pendingBytes + size + bytes > MAX_BYTES
      ) {
        this.partial = true;
        continue;
      }
      size += bytes;
      items.push(item);
    }
    if (items.length) {
      this.pending.set(toolCallId, { items, size });
      this.pendingBytes += size;
    }
  }

  /** 編集同士が連続している場合だけ一つの前後差分にまとめ、保持予算を超えたパスの過去値は使わない。 */
  private record(content: ToolCallContent[], toolKind: string): void {
    for (const item of content) {
      // 表示を作るために、外部のパスを新しい読取対象にはしない。
      if (item.type !== "diff" || !path.isAbsolute(item.path)) continue;
      const absolute = path.resolve(item.path);
      const displayPath = isPathWithinDirectory(absolute, this.workspace)
        ? path.relative(this.workspace, absolute)
        : this.additional.some((directory) =>
              isPathWithinDirectory(absolute, directory),
            )
          ? absolute
          : null;
      if (!displayPath) continue;
      const previous = this.edits.get(displayPath);
      const before = item.oldText ?? null;
      const first =
        previous && (previous.removed ? null : previous.after) === before
          ? previous.before
          : before;
      const previousBytes = previous
        ? Buffer.byteLength(displayPath) +
          editBytes(previous.before, previous.after)
        : 0;
      const bytes =
        Buffer.byteLength(displayPath) + editBytes(first, item.newText);
      this.retainedBytes -= previousBytes;
      if (
        (!previous && this.edits.size >= MAX_FILES) ||
        bytes > MAX_EDIT_BYTES ||
        this.retainedBytes + bytes > MAX_BYTES
      ) {
        this.edits.delete(displayPath);
        this.partial = true;
        continue;
      }
      this.retainedBytes += bytes;
      this.edits.set(displayPath, {
        before: first,
        after: item.newText,
        removed: toolKind === "delete" && item.newText === "",
      });
    }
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
