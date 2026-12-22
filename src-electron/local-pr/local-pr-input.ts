import {
  localPrAgentInput,
  localPrGuiInput,
  type LocalPrInput,
  type LocalPrOperation,
} from "../../src-shared/local-pr/local-pr-contract.js";

/** GUI と Agent では、同じ操作名でも受け付けるフィールドが異なる。 */
export type LocalPrOrigin = "gui" | "agent";

/** Main 内で同じ呼び出し元と操作に渡す本文だけ、検証結果を引き継ぐ。 */
class CheckedInput<T extends LocalPrOperation> {
  readonly #operation: LocalPrOperation;
  readonly #origin: LocalPrOrigin;

  /** モジュールの入力検証からだけ、本文と検証に使った操作をまとめて保持する。 */
  constructor(
    origin: LocalPrOrigin,
    operation: T,
    readonly value: LocalPrInput<T>,
  ) {
    this.#origin = origin;
    this.#operation = operation;
  }

  /** IPC や HTTP の本文に同じ名前のプロパティがあっても、検証済みとは扱わない。 */
  static matches<T extends LocalPrOperation>(
    input: unknown,
    origin: LocalPrOrigin,
    operation: T,
  ): input is CheckedInput<T> {
    return (
      typeof input === "object" &&
      input !== null &&
      #operation in input &&
      input.#operation === operation &&
      input.#origin === origin
    );
  }
}

export type { CheckedInput };

/** 直接呼出しは従来どおりスキーマで検証し、内部で受け取った本文だけ再検証を省く。 */
export function checkLocalPrInput<T extends LocalPrOperation>(
  origin: LocalPrOrigin,
  operation: T,
  input: unknown,
) {
  if (CheckedInput.matches(input, origin, operation))
    return { success: true as const, data: input };
  const operations = origin === "agent" ? localPrAgentInput : localPrGuiInput;
  const parsed =
    operations[operation as keyof typeof operations].safeParse(input);
  return parsed.success
    ? {
        success: true as const,
        data: new CheckedInput(
          origin,
          operation,
          parsed.data as LocalPrInput<T>,
        ),
      }
    : parsed;
}
