import { useEffect, useState } from "react";
import { isSessionCommandWindowPage } from "./command-run-actions.js";
import {
  invokeScheduleOperation,
  type HomeSchedulesApi,
} from "./use-home-schedules.js";

/** Home 全体の印は、右ペインの表示やフィルターに依存させない。 */
export function useScheduleErrorIndicator(
  api: HomeSchedulesApi | null,
): boolean {
  const [hasError, setHasError] = useState(false);
  useEffect(() => {
    if (!api?.executeSessionSchedule) return;
    let generation = 0;
    /** 片方の読み取りが失敗しても、どちらかの未確認を見つけたら印を出す。 */
    const read = () => {
      const current = ++generation;
      void Promise.allSettled([
        invokeScheduleOperation(api, "list", {
          unconfirmedOnly: true,
          limit: 1,
        }),
        api.executeScheduledCommand?.({
          operation: "list",
          unconfirmedOnly: true,
        }),
      ]).then(([schedules, commands]) => {
        if (current !== generation) return;
        const scheduleResult =
          schedules.status === "fulfilled" ? schedules.value : null;
        const commandResult =
          commands.status === "fulfilled" ? commands.value : null;
        const scheduleFound = scheduleResult?.ok
          ? scheduleResult.data.total > 0
          : undefined;
        const commandFound =
          commandResult?.ok && isSessionCommandWindowPage(commandResult.data)
            ? commandResult.data.items.length > 0
            : undefined;
        if (scheduleFound || commandFound) setHasError(true);
        else if (
          scheduleFound === false &&
          (commandFound === false || !api.executeScheduledCommand)
        )
          setHasError(false);
      });
    };
    const unsubscribe = api.subscribeSessionSchedulesChanged?.(read);
    const unsubscribeSessions = api.subscribeSessionInvalidation?.(read);
    read();
    return () => {
      generation += 1;
      unsubscribe?.();
      unsubscribeSessions?.();
    };
  }, [api]);
  return hasError;
}
