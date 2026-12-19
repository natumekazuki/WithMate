import { useCallback, useEffect, useRef, useState } from "react";

/** 入力欄を即時に更新し、検索は入力確定後にまとめる。IME 変換中は検索せず、空欄への戻しは即時反映する。 */
export function useHomeSearchInput(onEdit?: () => void) {
  const [inputText, setInputText] = useState("");
  const [searchText, setSearchText] = useState("");
  const inputTextRef = useRef("");
  const composingRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const cancelPending = useCallback(() => {
    clearTimeout(timerRef.current);
    timerRef.current = undefined;
  }, []);

  useEffect(() => cancelPending, [cancelPending]);

  const applyAfterInput = useCallback(
    (value: string) => {
      cancelPending();
      if (value === "") {
        setSearchText("");
        return;
      }
      timerRef.current = setTimeout(() => {
        timerRef.current = undefined;
        setSearchText(value);
      }, 300);
    },
    [cancelPending],
  );

  const onChangeInputText = useCallback(
    (value: string) => {
      if (inputTextRef.current === value) return;
      onEdit?.();
      inputTextRef.current = value;
      setInputText(value);
      if (!composingRef.current) applyAfterInput(value);
    },
    [applyAfterInput, onEdit],
  );

  const onCompositionStart = useCallback(() => {
    // IME の最初の入力は、検索語の反映より先に利用者の操作として扱う。
    onEdit?.();
    composingRef.current = true;
    cancelPending();
  }, [cancelPending, onEdit]);

  const onCompositionEnd = useCallback(
    (value: string) => {
      composingRef.current = false;
      if (inputTextRef.current !== value) onEdit?.();
      inputTextRef.current = value;
      setInputText(value);
      applyAfterInput(value);
    },
    [applyAfterInput, onEdit],
  );

  return {
    inputText,
    searchText,
    onChangeInputText,
    onCompositionStart,
    onCompositionEnd,
  };
}
