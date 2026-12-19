import type { Root } from "mdast";
import type { Plugin } from "unified";
import type {} from "remark-parse";

import {
  assistantFileReferencesFromMarkdown,
  assistantFileReferencesSyntax,
} from "./assistant-file-references.js";
import { OPERATING_POLICY_PROVIDERS } from "../session/session-operating-policy.js";

/** 新しいプレビュー構文に加え、保存された Codex 応答だけで旧トークンを認識する。 */
function markdownFileReferenceExtensions(provider?: string) {
  return {
    extensions: [assistantFileReferencesSyntax(provider === "codex")],
    mdastExtensions: [assistantFileReferencesFromMarkdown()],
  };
}

/** 保存済み応答の検索用投影は、従来のProvider別の解析を維持する。 */
export function providerResponseMarkdownExtensions(provider?: string) {
  return OPERATING_POLICY_PROVIDERS.some((id) => id === provider)
    ? markdownFileReferenceExtensions(provider)
    : { extensions: [], mdastExtensions: [] };
}

/** 共通プレビュー構文はすべての本文で扱い、Codexの保存済み応答では旧構文も読む。 */
export const remarkMarkdownFileReferences: Plugin<[string?], Root> = function (
  provider,
) {
  const data = this.data();
  const extensions = markdownFileReferenceExtensions(provider);
  (data.micromarkExtensions ??= []).push(...extensions.extensions);
  (data.fromMarkdownExtensions ??= []).push(...extensions.mdastExtensions);
};
