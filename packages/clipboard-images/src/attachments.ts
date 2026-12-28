import { constants, lstatSync, type BigIntStats } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import { detectSupportedImageMimeTypeFromFile } from "@earendil-works/pi-coding-agent";

// Pi writes the clipboard to a fresh temporary file before calling insertTextAtCursor.
// Never scan submitted text for file paths: mentioning a file isn't consent to upload it.
export type Attachment = { path: string; stat: BigIntStats };

function unchanged(stat: BigIntStats, now: BigIntStats) {
	return now.isFile() && now.dev === stat.dev && now.ino === stat.ino &&
		now.ctimeNs === stat.ctimeNs && now.size === stat.size;
}

export function clipboardImage(path: string, since: number): Attachment | undefined {
	if (dirname(path) !== tmpdir() || !/^pi-clipboard-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\.(png|jpg|webp|gif)$/.test(basename(path))) return;
	const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	if (stat?.isFile() && Math.ceil(Number(stat.ctimeNs) / 1e6) >= since) return { path, stat };
}

export function matchesAttachment({ path, stat }: Attachment) {
	const now = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	return !!now && unchanged(stat, now);
}

export async function inspectAttachment({ path, stat }: Attachment, withData: boolean): Promise<{ mimeType: string; data?: string } | undefined> {
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		if (!unchanged(stat, await file.stat({ bigint: true }))) return;
		const mimeType = await detectSupportedImageMimeTypeFromFile(path);
		if (!mimeType) return;
		if (!withData) return unchanged(stat, await file.stat({ bigint: true })) ? { mimeType } : undefined;
		const data = await file.readFile("base64");
		if (!unchanged(stat, await file.stat({ bigint: true }))) return;
		return { mimeType, data };
	} finally {
		await file.close();
	}
}

// A draft can outlive its temporary file. Only send the file the user pasted.
export async function readAttachment(attachment: Attachment) {
	const info = await inspectAttachment(attachment, true);
	return info?.data ? { type: "image" as const, mimeType: info.mimeType, data: info.data } : undefined;
}
