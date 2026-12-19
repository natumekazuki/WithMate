import { useRef } from "react";
import { focusRovingItemByKey } from "../ui/a11y.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import { LaunchDialogError } from "./launch-dialog-shell.js";
import { LAUNCH_EMPTY_PROVIDER_MESSAGE } from "./launch-feedback.js";

/** 起動時の選択肢を識別する Provider ID と画面上の表示名。 */
type Provider = {
  id: string;
  label: string;
};

/** 候補の取得中・取得済み・取得失敗を区別し、取得済みの空一覧と失敗を混同しない。 */
export type ProviderLaunchLoadStatus = "loading" | "loaded" | "error";

/** 候補と選択を外から管理し、必要なら取得失敗時の再試行も提供する。 */
type ProviderLaunchPickerProps = {
  providers: Array<Provider>;
  selectedProviderId: string | null;
  onSelectProvider: (providerId: string) => void;
  loadStatus?: ProviderLaunchLoadStatus;
  loadError?: string;
  onRetryLoad?: () => void;
  showFeedback?: boolean;
  disabled?: boolean;
};

/** Provider の横方向の選択肢を表示し、取得済みで操作可能なときだけ選択を受け付ける。 */
export function ProviderLaunchPicker({
  providers,
  selectedProviderId,
  onSelectProvider,
  loadStatus = "loaded",
  loadError = "",
  onRetryLoad,
  showFeedback = true,
  disabled = false,
}: ProviderLaunchPickerProps) {
  const pickerRef = useRef<HTMLDivElement>(null);
  const loading = loadStatus === "loading";
  const selectionDisabled = disabled || loadStatus !== "loaded";
  const selectedProvider = providers.find(
    ({ id }) => id === selectedProviderId,
  );
  const tabEntryId = (selectedProvider ?? providers[0])?.id;
  return (
    <div className="launch-provider-picker" ref={pickerRef} tabIndex={-1}>
      <div
        className="launch-provider-options"
        data-loading={loading || undefined}
      >
        <div
          className="choice-list launch-provider-list"
          role="listbox"
          aria-label="Coding Provider"
          aria-orientation="horizontal"
          aria-disabled={selectionDisabled || undefined}
          onKeyDown={(event) => {
            if (!selectionDisabled) {
              focusRovingItemByKey(event, {
                orientation: "horizontal",
                activateOnFocus: selectedProvider !== undefined,
              });
            }
          }}
        >
          {providers.map((provider) => (
            <button
              key={provider.id}
              className={`choice-chip${provider.id === selectedProviderId ? " active" : ""}`}
              type="button"
              role="option"
              aria-selected={provider.id === selectedProviderId}
              tabIndex={
                !selectionDisabled && provider.id === tabEntryId ? 0 : -1
              }
              disabled={selectionDisabled}
              onClick={() => onSelectProvider(provider.id)}
            >
              {provider.label}
            </button>
          ))}
        </div>
        {loading ? (
          <LoadingIndicator label="Loading coding providers" inline />
        ) : null}
        {loadStatus === "loaded" && providers.length === 0 ? (
          <span className="visually-hidden" role="status">
            {LAUNCH_EMPTY_PROVIDER_MESSAGE}
          </span>
        ) : null}
        {showFeedback && loadStatus === "error" ? (
          <div className="launch-provider-error">
            <LaunchDialogError
              message={loadError || "Could not load coding providers."}
              label="Provider Load Error Details"
              announcement="Could not load coding providers."
            />
            {onRetryLoad ? (
              <button
                className="drawer-toggle compact secondary"
                type="button"
                disabled={disabled}
                onClick={() => {
                  pickerRef.current?.focus();
                  onRetryLoad();
                }}
              >
                Retry
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
