import { fromMarkdown } from "mdast-util-from-markdown";
import { frontmatterFromMarkdown } from "mdast-util-frontmatter";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { mathFromMarkdown } from "mdast-util-math";
import { frontmatter } from "micromark-extension-frontmatter";
import { gfm } from "micromark-extension-gfm";
import { math } from "micromark-extension-math";
import type { Root, RootContent } from "mdast";
import {
  findLocalMarkdownImageReferences,
  type MarkdownImageReferenceMatch,
} from "../files/composer-image-reference.js";

/** 実際に画像として書かれたローカル添付だけを扱い、コード中やエスケープ済みの例はそのまま残す。 */
export function findLocalPrCommentImages(
  text: string,
  includePosix = false,
): MarkdownImageReferenceMatch[] {
  if (!text.includes("![")) return [];
  const images: MarkdownImageReferenceMatch[] = [];
  /** 構文木に現れた画像の原文範囲から、既存の添付パス形式を取り出す。 */
  function collect(node: Root | RootContent) {
    if (node.type === "image") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) return;
      const [image] = findLocalMarkdownImageReferences(
        text.slice(start, end),
        includePosix,
      );
      if (image?.start === 0 && image.end === end - start)
        images.push({ path: image.path, start, end });
    } else if ("children" in node) {
      node.children.forEach(collect);
    }
  }
  collect(
    fromMarkdown(text, {
      extensions: [frontmatter(), gfm(), math({ singleDollarTextMath: false })],
      mdastExtensions: [
        frontmatterFromMarkdown(),
        gfmFromMarkdown(),
        mathFromMarkdown(),
      ],
    }),
  );
  return images;
}
