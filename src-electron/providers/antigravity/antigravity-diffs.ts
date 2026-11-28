import path from "node:path";
import type { ToolCallContent } from "@agentclientprotocol/sdk/unstable";
import type { ChangedFile } from "../../../src-shared/session/runtime-state.js";
import { isPathWithinDirectory } from "../../files/additional-directories.js";
import { buildDiffRows, summarizeChangedFile } from "../provider-artifact.js";

/** 認可済みの表示ルートにある、native が返した編集前後のテキスト。 */
type NativeEdit = { before: string | null; after: string; removed: boolean };

/** ACP が完了済み tool で報告した差分だけを保持する。ローカルファイルは再読取しない。 */
export class AntigravityDiffs {
  private readonly edits = new Map<string, NativeEdit>();

  /** workspace を相対表示の基準にし、追加ルートは絶対パスを保つ。 */
  constructor(
    private readonly workspace: string,
    private readonly additional: readonly string[],
  ) {}

  /** 編集同士が連続している場合だけ一つの前後差分にまとめる。 */
  record(content: ToolCallContent[], toolKind: string): void {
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
      this.edits.set(displayPath, {
        before:
          previous && (previous.removed ? null : previous.after) === before
            ? previous.before
            : before,
        after: item.newText,
        removed: toolKind === "delete" && item.newText === "",
      });
    }
  }

  /** 真に差のあるファイルを共通 Details と差分表示へ渡す。 */
  changedFiles(): ChangedFile[] {
    return [...this.edits].flatMap(([relative, { before, after, removed }]) => {
      const next = removed ? null : after;
      if (next === before) return [];
      const kind = removed ? "delete" : before === null ? "add" : "edit";
      return [
        {
          path: relative,
          kind,
          summary: summarizeChangedFile(kind, relative),
          diffRows: buildDiffRows(before, next),
        },
      ];
    });
  }
}
