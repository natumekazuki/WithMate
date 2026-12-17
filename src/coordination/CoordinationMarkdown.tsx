import { useMemo } from "react";
import { showOpenPathFeedback } from "../file-explorer/open-path-result.js";
import {
  MessageRichText,
  type MessageViewMode,
} from "../ui/markdown/MessageRichText.js";
import {
  isExternalMarkdownLink,
  openMarkdownLink,
} from "../ui/markdown/markdown-links.js";

/** 外部リンクは文書の出所に依存しないため、通常の経路で開く。 */
function openPathWithoutFileSource(target: string): void {
  if (isExternalMarkdownLink(target)) {
    openMarkdownLink(target);
    return;
  }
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
      onOpenPath={fileSourceUnresolved ? openPathWithoutFileSource : undefined}
    />
  );
}
