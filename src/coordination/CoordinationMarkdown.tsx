import { useMemo } from "react";
import { showOpenPathFeedback } from "../file-explorer/open-path-result.js";
import {
  MessageRichText,
  type MessageViewMode,
} from "../ui/markdown/MessageRichText.js";

/** 出所を確認できない回答からローカルパスを開かない。 */
function showUnavailableFileSource(): void {
  showOpenPathFeedback(
    "The file source for this Coordination answer is unavailable.",
  );
}

/** 渡された文書の所属だけを使い、表示先の Session のファイルを代わりに解決しない。 */
export function CoordinationMarkdown({
  text,
  ownerSessionId,
  displayMode,
  fileSourceUnresolved,
}: {
  text: string;
  ownerSessionId?: string;
  displayMode?: MessageViewMode;
  fileSourceUnresolved?: boolean;
}) {
  const fileContext = useMemo(
    () => (ownerSessionId ? { sessionId: ownerSessionId } : undefined),
    [ownerSessionId],
  );
  return (
    <MessageRichText
      text={text}
      displayMode={displayMode}
      markdownLinkFileContext={fileContext}
      onOpenPath={fileSourceUnresolved ? showUnavailableFileSource : undefined}
    />
  );
}
