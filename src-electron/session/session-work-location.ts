import {
  getSessionIncarnationId,
  isReadOnlySession,
  type SessionSummary,
} from "../../src-shared/session/session-state.js";
import type { SessionWorkLocation } from "../../src-shared/window/session-share-menu.js";
import { isPathWithinAnyDirectory } from "../files/additional-directories.js";
import {
  resolveCrewFilesDirectory,
  resolveSessionFilesDirectory,
} from "../files/session-files.js";

/** 自動付与のフォルダーは元の Session に紐付くため、新規起動用のパスには含めない。 */
export function resolveSessionWorkLocation(
  session: SessionSummary | null,
  incarnationId: string,
  userDataPath: string,
): SessionWorkLocation | null {
  if (
    !session ||
    getSessionIncarnationId(session) !== incarnationId ||
    session.sessionKind !== "default" ||
    isReadOnlySession(session) ||
    session.parentSessionId ||
    (session.sessionRole !== undefined &&
      session.sessionRole !== "standalone" &&
      session.sessionRole !== "overall-coordinator")
  )
    return null;

  const managedPaths = [
    resolveSessionFilesDirectory(userDataPath, session.id),
    resolveCrewFilesDirectory(userDataPath, session.id),
  ];
  return {
    workspace: isPathWithinAnyDirectory(session.workspacePath, managedPaths)
      ? { kind: "session-folder" }
      : { kind: "directory", path: session.workspacePath },
    additionalDirectories: session.allowedAdditionalDirectories.filter(
      (directory) => !isPathWithinAnyDirectory(directory, managedPaths),
    ),
  };
}
