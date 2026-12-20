import type { RelatedSessionRole } from "../../src-shared/session/session-role.js";
import { ManagedSubagentIcon } from "../chat/managed-subagent-icon.js";

/** Session ヘッダーと役割アイコンで共通の呼称。 */
export const SESSION_ROLE_LABELS: Record<RelatedSessionRole, string> = {
  standalone: "Standalone",
  "overall-coordinator": "Overall Coordinator",
  "task-coordinator": "Task Coordinator",
  executor: "Worker",
  auxiliary: "Auxiliary",
  subagent: "Managed Subagent",
};

/** タイトルに添える役割。単独と、役割が記録されていない過去の配送には付けない。 */
export function SessionRoleIcon({
  role,
  size = 16,
  inline = false,
}: {
  role?: RelatedSessionRole;
  size?: number;
  inline?: boolean;
}) {
  if (!role || role === "standalone") return null;
  return (
    <span
      role="img"
      aria-label={SESSION_ROLE_LABELS[role]}
      title={SESSION_ROLE_LABELS[role]}
      className="session-role-icon"
      style={{
        display: "inline-flex",
        verticalAlign: "middle",
        marginRight: inline ? 5 : 0,
      }}
    >
      {role === "subagent" ? (
        <ManagedSubagentIcon size={size} />
      ) : (
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          width={size}
          height={size}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          {role === "overall-coordinator" ? (
            <path d="M2 6l5 4 5-7 5 7 5-4-3 11H5ZM6 21h12" />
          ) : role === "task-coordinator" ? (
            <>
              <rect x="9" y="2" width="6" height="5" rx="1" />
              <path d="M12 7v10m-8 0v-5h16v5" />
              {[2, 10, 18].map((x) => (
                <rect key={x} x={x} y="17" width="4" height="5" rx="1" />
              ))}
            </>
          ) : role === "executor" ? (
            <path d="M21 6.5a6 6 0 0 1-7.6 7.6l-7.1 7.1a2.5 2.5 0 0 1-3.5-3.5l7.1-7.1A6 6 0 0 1 17.5 3l-4 4 3.5 3.5Z" />
          ) : (
            <path d="M6 4h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3h-8l-6 4v-5a3 3 0 0 1-1-2V7a3 3 0 0 1 3-3Z" />
          )}
        </svg>
      )}
    </span>
  );
}
