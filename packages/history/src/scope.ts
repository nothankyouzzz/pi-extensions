import type { ExtensionContext, SessionInfo } from "@earendil-works/pi-coding-agent";
import { sameProject } from "@nothankyouzzz/pi-kit/session-files";

/** Default session directory names can collide across unrelated projects. */
export function projectSessions<T extends Pick<SessionInfo, "cwd">>(sessions: readonly T[], cwd: string) {
	return sessions.filter(item => !!item.cwd && sameProject(item.cwd, cwd));
}

/** Some Pi versions expose the custom root only on the concrete manager. */
export function customRoot(manager: ExtensionContext["sessionManager"] & { getCustomSessionDir?(): string | undefined }) {
	return manager.getCustomSessionDir?.();
}
