import { plainLine } from "@nothankyouzzz/pi-kit/extension";
import { MAX_FILES, formatCounts, safeDiffText, type ChangedFile, type ModeChanges } from "./git.ts";

const MAX_QUESTION_CHARS = 4000;
const MAX_QUESTION_LINES = 120;
const MAX_PATH_LABEL = 240;

function pathLabel(path: string): string {
	const clean = plainLine(path) || "(unnamed)";
	return clean.length > MAX_PATH_LABEL ? clean.slice(0, MAX_PATH_LABEL - 1) + "…" : clean;
}

function statusLabel(file: ChangedFile): string {
	const raw = file.untracked ? "?" : plainLine(file.status || "M").slice(0, 2) || "M";
	return raw;
}

export function fileCountText(file: ChangedFile): string {
	if (file.untracked) return "untracked";
	if (file.binary) return "binary";
	if (file.additions === null || file.deletions === null) return "changed";
	return `+${file.additions} -${file.deletions}`;
}

/** One sanitized line per file, used in text summaries. */
export function fileLine(file: ChangedFile): string {
	return `${statusLabel(file)} ${pathLabel(file.path)}  ${fileCountText(file)}`;
}

export function modeSummaryText(mode: ModeChanges): string {
	if (!mode.available) {
		return `${plainLine(mode.label)}\n${plainLine(mode.reason ?? "Unavailable.")}`;
	}
	const lines = [plainLine(mode.label)];
	const count = mode.complete ? String(mode.total) : `${mode.total}+`;
	const counts = formatCounts(mode);
	lines.push(`${count} file${mode.total === 1 ? "" : "s"}${counts ? ` · ${counts}` : ""}`);
	if (mode.note) lines.push(plainLine(mode.note));
	if (!mode.files.length) {
		lines.push(mode.reason ? plainLine(mode.reason) : "No changes.");
	} else {
		for (const file of mode.files) lines.push(fileLine(file));
	}
	if (mode.omitted > 0) lines.push(`… ${mode.omitted} more file${mode.omitted === 1 ? "" : "s"} not shown (limit ${MAX_FILES}).`);
	if (!mode.complete) lines.push("… output limit reached; some changes may be missing.");
	return lines.join("\n");
}

function excerptForQuestion(patchText: string, alreadyTruncated: boolean): string {
	const text = safeDiffText(patchText);
	if (!text.trim()) return "(No textual diff.)";
	let truncated = alreadyTruncated;
	let lines = text.split("\n");
	if (lines.length > MAX_QUESTION_LINES) {
		lines = lines.slice(0, MAX_QUESTION_LINES);
		truncated = true;
	}
	let excerpt = lines.join("\n");
	if (excerpt.length > MAX_QUESTION_CHARS) {
		excerpt = excerpt.slice(0, MAX_QUESTION_CHARS);
		truncated = true;
	}
	return truncated ? excerpt + "\n… diff truncated …" : excerpt;
}

/** A concise review question plus a bounded, sanitized excerpt for the main editor draft. */
export function buildDraftQuestion(
	mode: Pick<ModeChanges, "label">,
	file: Pick<ChangedFile, "path">,
	patch: { text: string; truncated?: boolean },
): string {
	const label = plainLine(mode.label) || "Current changes";
	const path = pathLabel(file.path);
	const excerpt = excerptForQuestion(patch.text, patch.truncated === true);
	return [
		`Please review this change in ${path} (${label}):`,
		"",
		"```diff",
		excerpt,
		"```",
		"",
		"What looks risky or wrong, and what should I check?",
	].join("\n");
}

/** Bound model-facing output by both bytes and lines without cutting a UTF-8 sequence. */
export function boundOutput(text: string, maxBytes = 48_000, maxLines = 1_900): string {
	const lines = text.split("\n");
	if (lines.length <= maxLines && Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	const kept = lines.slice(0, maxLines - 1);
	let joined = kept.join("\n");
	if (Buffer.byteLength(joined, "utf8") > maxBytes) {
		const buffer = Buffer.alloc(maxBytes);
		const written = buffer.write(joined, 0, maxBytes, "utf8");
		joined = buffer.toString("utf8", 0, written);
		const cut = joined.lastIndexOf("\n");
		if (cut > 0) joined = joined.slice(0, cut);
	}
	return joined + "\n… output truncated …";
}
