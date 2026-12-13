import { parseDocument } from "yaml";
import { z } from "zod";
import type { LocalPrCiDefinition } from "../../src-shared/local-pr/local-pr-ci-contract.js";
import { gitLine, localPrGit, verifyLocalPrCommit } from "./local-pr-git.js";

const definitionPath = ".withmate/ci.yml";
const maxBytes = 64 * 1024;
const schema = z.strictObject({
  timeoutSeconds: z.number().int().min(1).max(3600).default(600),
  commands: z
    .array(
      z
        .string()
        .max(4096)
        .refine(
          (command) =>
            !!command.trim() &&
            !/[\u0000-\u0008\u000a-\u001f\u007f\u0085\u2028\u2029]/u.test(
              command,
            ),
        ),
    )
    .min(1)
    .max(100),
});

/** 保存済み head の通常ファイルだけを読み、未設定と不正な定義を区別する。 */
export async function readLocalPrCiDefinition(
  root: string,
  headCommit: string,
): Promise<{
  definition: LocalPrCiDefinition;
  config?: z.infer<typeof schema>;
  blobId?: string;
}> {
  await verifyLocalPrCommit(root, headCommit);
  const entry = (
    await localPrGit(root, [
      "ls-tree",
      "--full-tree",
      "-z",
      headCommit,
      "--",
      definitionPath,
    ])
  ).toString("utf8");
  if (!entry)
    return { definition: { state: "unconfigured", source: null, error: null } };
  const object =
    /^100(?:644|755) blob ([0-9a-f]{40}|[0-9a-f]{64})\t\.withmate\/ci\.yml\0$/u.exec(
      entry,
    )?.[1];
  const length = object
    ? Number(gitLine(await localPrGit(root, ["cat-file", "-s", object])))
    : 0;
  const bytes =
    object && length <= maxBytes
      ? await localPrGit(root, ["cat-file", "blob", object])
      : null;
  let source: string | null = null;
  try {
    if (!object)
      throw new Error("The CI definition must be an ordinary Git file.");
    if (!bytes) throw new Error("The CI definition exceeds 64 KiB.");
    source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const document = parseDocument(source, { uniqueKeys: true, merge: false });
    if (document.errors.length || document.warnings.length)
      throw new Error((document.errors[0] ?? document.warnings[0]).message);
    const config = schema.parse(document.toJS({ maxAliasCount: 0 }));
    return {
      definition: { state: "valid", source, error: null },
      config,
      blobId: object,
    };
  } catch (error) {
    return { definition: { state: "invalid", source, error: String(error) } };
  }
}
