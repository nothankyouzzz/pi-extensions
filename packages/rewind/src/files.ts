export {
	MAX_FILE_BYTES, WorkspaceFileError as RewindFileError, type TrackedPath,
	isSensitivePath, readTrackedFile, resolveTrackedPath, writeTempCopy, writeTrackedFile,
} from "@nothankyouzzz/pi-workspace/extension";

// Retention belongs to Rewind, not the shared file primitives.
export const MAX_HISTORY_RECORDS = 32;
export const MAX_HISTORY_BYTES = 2 * 1024 * 1024;
export const MAX_PENDING = 64;
