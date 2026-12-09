import path from "node:path";

import type {
  ComposerAttachment,
  ComposerAttachmentInput,
  ComposerAttachmentKind,
  ComposerPreview,
} from "../../src-shared/session/runtime-state.js";
import type { Session } from "../../src-shared/session/session-state.js";
import { extractComposerAttachmentReferenceCandidates } from "../../src-shared/files/path-reference.js";
import {
  isPathWithinDirectory,
  normalizeAllowedAdditionalDirectories,
} from "./additional-directories.js";
import { physicalFs } from "./physical-fs.js";

/** 添付検証で使うファイルシステム操作の境界。 */
export type ComposerAttachmentFsOps = Pick<
  typeof physicalFs,
  "stat" | "realpath"
>;

/** 添付検証で確定した不正理由と、確認不能な一時的 I/O 障害を区別する理由。 */
export type ComposerAttachmentValidationFailureReason =
  | "empty"
  | "not-absolute"
  | "missing"
  | "not-directory"
  | "not-file"
  | "outside-workspace"
  | "unavailable";

/** 添付検証の失敗理由を構造化したまま伝えるエラー。 */
export class ComposerAttachmentValidationError extends Error {
  /** 失敗理由と利用者向けメッセージを保持する。 */
  constructor(
    readonly reason: ComposerAttachmentValidationFailureReason,
    message: string,
  ) {
    super(message);
    this.name = "ComposerAttachmentValidationError";
  }
}

/** 対象の不在を示すエラーだけを、権限や一時的 I/O 障害と区別する。 */
function isMissingPathError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  return error.code === "ENOENT" || error.code === "ENOTDIR";
}

const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".svg",
]);
const TRAILING_PATH_PUNCTUATION = /[),.;:!?]+$/;

/** 添付先を解決し許可された作業範囲を確認するために必要な Session の項目。 */
type ComposerPreviewSessionContext = Pick<
  Session,
  "workspacePath" | "allowedAdditionalDirectories"
>;

/** 添付の表示と識別子に使う区切り文字をスラッシュへ統一する。 */
function normalizeSlash(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

/** 文中から抽出された候補の空白と、パス末尾に付いた句読点を除く。 */
function trimCandidatePath(value: string): string {
  return value.trim().replace(TRAILING_PATH_PUNCTUATION, "");
}

/** 空でないパス候補を、相対指定ならワークスペースを基準にして絶対化する。 */
function resolveCandidatePath(workspacePath: string, rawPath: string): string {
  const trimmedPath = trimCandidatePath(rawPath);
  if (!trimmedPath) {
    return "";
  }

  return path.isAbsolute(trimmedPath)
    ? path.normalize(trimmedPath)
    : path.resolve(workspacePath, trimmedPath);
}

/** ワークスペース自身はドット、配下は相対パス、それ以外は null を返す。 */
function toWorkspaceRelativePath(
  workspacePath: string,
  absolutePath: string,
): string | null {
  const relativePath = path.relative(workspacePath, absolutePath);
  if (relativePath === "") {
    return ".";
  }

  if (relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
    return null;
  }

  return normalizeSlash(relativePath);
}

/** 拡張子が対象の画像形式なら image、それ以外なら file と分類する。 */
function inferFileKindFromPath(filePath: string): ComposerAttachmentKind {
  return IMAGE_EXTENSIONS.has(path.extname(filePath).toLowerCase())
    ? "image"
    : "file";
}

/** 配下はワークスペースからの相対表示、そうでなければ絶対パス表示にする。 */
function toDisplayPath(workspacePath: string, absolutePath: string): string {
  return (
    toWorkspaceRelativePath(workspacePath, absolutePath) ??
    normalizeSlash(absolutePath)
  );
}

/** 添付の存在と種類を調べ、リンクを解決した実パスが現在許可された範囲にある場合だけ取り込む。 */
async function resolveAttachmentCandidate(
  session: ComposerPreviewSessionContext,
  candidate: ComposerAttachmentInput,
  capturedAbsolutePath?: string,
  fsOps: ComposerAttachmentFsOps = physicalFs,
): Promise<ComposerAttachment> {
  const absolutePath =
    capturedAbsolutePath ??
    resolveCandidatePath(session.workspacePath, candidate.path);
  if (!absolutePath) {
    throw new ComposerAttachmentValidationError(
      "empty",
      "Attachment path is empty.",
    );
  }

  let stats;
  try {
    stats = await fsOps.stat(absolutePath);
  } catch (error) {
    if (isMissingPathError(error)) {
      throw new ComposerAttachmentValidationError(
        "missing",
        `Path not found: ${candidate.path}`,
      );
    }
    throw new ComposerAttachmentValidationError(
      "unavailable",
      `Path is temporarily unavailable: ${candidate.path}`,
    );
  }

  const kind =
    candidate.kind ??
    (stats.isDirectory() ? "folder" : inferFileKindFromPath(absolutePath));

  if (kind === "folder" && !stats.isDirectory()) {
    throw new ComposerAttachmentValidationError(
      "not-directory",
      `Expected a directory: ${candidate.path}`,
    );
  }

  if ((kind === "file" || kind === "image") && !stats.isFile()) {
    throw new ComposerAttachmentValidationError(
      "not-file",
      `Expected a file: ${candidate.path}`,
    );
  }

  let targetRealPath: string;
  try {
    targetRealPath = await fsOps.realpath(absolutePath);
  } catch (error) {
    if (isMissingPathError(error)) {
      throw new ComposerAttachmentValidationError(
        "missing",
        `Path not found: ${candidate.path}`,
      );
    }
    throw new ComposerAttachmentValidationError(
      "unavailable",
      `Path is temporarily unavailable: ${candidate.path}`,
    );
  }
  const directories = [
    session.workspacePath,
    ...normalizeAllowedAdditionalDirectories(
      session.workspacePath,
      session.allowedAdditionalDirectories,
    ),
  ];
  let withinWorkScope = false;
  let hasUnavailableDirectory = false;
  for (const directory of directories) {
    let directoryRealPath: string | null = null;
    try {
      directoryRealPath = await fsOps.realpath(directory);
    } catch (error) {
      if (!isMissingPathError(error)) {
        hasUnavailableDirectory = true;
      }
    }
    if (
      directoryRealPath &&
      isPathWithinDirectory(targetRealPath, directoryRealPath)
    ) {
      withinWorkScope = true;
      break;
    }
  }
  if (!withinWorkScope) {
    if (hasUnavailableDirectory) {
      throw new ComposerAttachmentValidationError(
        "unavailable",
        `Path is temporarily unavailable: ${candidate.path}`,
      );
    }
    throw new ComposerAttachmentValidationError(
      "outside-workspace",
      `Path is outside the workspace. Add its directory before attaching: ${candidate.path}`,
    );
  }
  const workspaceRelativePath = toWorkspaceRelativePath(
    session.workspacePath,
    absolutePath,
  );
  const displayPath = toDisplayPath(session.workspacePath, absolutePath);

  return {
    id: `${kind}:${normalizeSlash(absolutePath).toLowerCase()}`,
    kind,
    source: candidate.source,
    absolutePath,
    displayPath,
    workspaceRelativePath,
    isOutsideWorkspace: workspaceRelativePath === null,
  };
}

/** 複数の失敗理由から、既知の不正入力があればそれを優先して投げ直す。 */
function throwClassifiedAttachmentFailure(errors: readonly unknown[]): never {
  const knownInvalid = errors.find(
    (error) =>
      error instanceof ComposerAttachmentValidationError &&
      error.reason !== "unavailable",
  );
  if (knownInvalid) throw knownInvalid;
  throw errors[0];
}

/** 保存した各添付が絶対パスで、現在も同じ種類・許可範囲で利用できることを再確認する。 */
export async function assertCapturedComposerAttachmentsAvailable(
  session: ComposerPreviewSessionContext,
  attachments: readonly ComposerAttachment[],
  fsOps: ComposerAttachmentFsOps = physicalFs,
): Promise<void> {
  const results = await Promise.allSettled(
    attachments.map(async (attachment) => {
      if (!path.isAbsolute(attachment.absolutePath))
        throw new ComposerAttachmentValidationError(
          "not-absolute",
          "Captured attachment path must be absolute.",
        );
      await resolveAttachmentCandidate(
        session,
        {
          path: attachment.absolutePath,
          kind: attachment.kind,
          source: attachment.source,
        },
        attachment.absolutePath,
        fsOps,
      );
    }),
  );
  const rejected = results
    .filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    )
    .map((result) => result.reason);
  if (rejected.length) throwClassifiedAttachmentFailure(rejected);
}

/** 本文中の参照候補を解決し、重複を除いた添付一覧と構造化された失敗一覧を返す。 */
async function resolveComposerPreviewEntries(
  session: ComposerPreviewSessionContext,
  userMessage: string,
  fsOps: ComposerAttachmentFsOps = physicalFs,
): Promise<{
  attachments: ComposerAttachment[];
  failures: Array<{ error: unknown; message: string }>;
}> {
  const candidates = extractComposerAttachmentReferenceCandidates(userMessage);
  const attachments: ComposerAttachment[] = [];
  const failures: Array<{ error: unknown; message: string }> = [];
  const seenIds = new Set<string>();

  const resolvedCandidates = await Promise.all(
    candidates.map(async (candidate) => {
      try {
        return {
          attachment: await resolveAttachmentCandidate(
            session,
            candidate,
            undefined,
            fsOps,
          ),
        } as const;
      } catch (error) {
        return {
          error,
          message:
            error instanceof Error
              ? error.message
              : "Failed to resolve attachment.",
        } as const;
      }
    }),
  );

  for (const resolved of resolvedCandidates) {
    if ("error" in resolved) {
      failures.push({
        error: resolved.error,
        message: resolved.message ?? "Failed to resolve attachment.",
      });
      continue;
    }

    if (seenIds.has(resolved.attachment.id)) {
      continue;
    }

    seenIds.add(resolved.attachment.id);
    attachments.push(resolved.attachment);
  }

  return { attachments, failures };
}

/** 本文中の添付参照を解決して返す。既知の不正入力と一時的 I/O 障害を構造化エラーで区別して投げる。 */
export async function resolveComposerAttachmentsForDelivery(
  session: ComposerPreviewSessionContext,
  userMessage: string,
  fsOps: ComposerAttachmentFsOps = physicalFs,
): Promise<ComposerAttachment[]> {
  const { attachments, failures } = await resolveComposerPreviewEntries(
    session,
    userMessage,
    fsOps,
  );
  if (failures.length) {
    throwClassifiedAttachmentFailure(failures.map((item) => item.error));
  }
  return attachments;
}

/** 本文中の参照候補を解決して重複を除き、個別の失敗は利用できる添付と分けて返す。 */
export async function resolveComposerPreview(
  session: ComposerPreviewSessionContext,
  userMessage: string,
  fsOps: ComposerAttachmentFsOps = physicalFs,
): Promise<ComposerPreview> {
  const { attachments, failures } = await resolveComposerPreviewEntries(
    session,
    userMessage,
    fsOps,
  );
  return {
    attachments,
    errors: failures.map((item) => item.message),
  };
}
