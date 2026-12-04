import path from "node:path";
import type { FileDiffInfo } from "@opencode/client";
import { parseUnifiedDiff } from "../../../src-shared/file-explorer/unified-diff.js";
import type {
  ChangedFile,
  DiffRow,
} from "../../../src-shared/session/runtime-state.js";
import { isPathWithinDirectory } from "../../files/additional-directories.js";
import { summarizeChangedFile } from "../provider-artifact.js";

/** Native の Turn 差分だけを既存 artifact へ変換し、許可領域や保存上限を超えた結果を区別する。 */
export function projectOpenCodeTurnDiff(
  files: readonly FileDiffInfo[],
  workspace: string,
  additionalDirectories: readonly string[],
) {
  const changedFiles: ChangedFile[] = [];
  let partial = false;
  let remaining = 1024 * 1024;
  const seen = new Set<string>();
  for (const file of files) {
    const absolute = path.resolve(workspace, file.file);
    const name = isPathWithinDirectory(absolute, workspace)
      ? path.relative(workspace, absolute)
      : additionalDirectories.some((directory) =>
            isPathWithinDirectory(absolute, directory),
          )
        ? absolute
        : null;
    if (!name || seen.has(name) || changedFiles.length >= 200) {
      partial = true;
      continue;
    }
    seen.add(name);
    const size = Buffer.byteLength(file.patch);
    const canStorePatch = size <= remaining && size <= 128 * 1024;
    const diffRows: DiffRow[] = [];
    if (canStorePatch) {
      remaining -= size;
      for (const row of parseUnifiedDiff(file.patch).rows) {
        if (
          row.kind === "metadata" ||
          row.kind === "hunk" ||
          row.kind === "note"
        )
          continue;
        if (diffRows.length >= 5_000) {
          partial = true;
          break;
        }
        const { kind, leftNumber, rightNumber, leftText, rightText } = row;
        diffRows.push({ kind, leftNumber, rightNumber, leftText, rightText });
      }
    }
    if (!canStorePatch || file.more) partial = true;
    const kind =
      file.status === "added"
        ? "add"
        : file.status === "deleted"
          ? "delete"
          : "edit";
    changedFiles.push({
      kind,
      path: name,
      summary: summarizeChangedFile(kind, name),
      diffRows,
    });
  }
  return { changedFiles, partial };
}
