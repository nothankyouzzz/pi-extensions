import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { OAuthCredential } from "@earendil-works/pi-ai";
import { record } from "../routes.ts";
import type { parseCatalog } from "./models.ts";

const maxAge = 24 * 60 * 60_000;

export function scopeOf(token: string) {
	return createHash("sha256").update(token).digest("hex");
}

// A workspace ID may be shared by multiple users. Require the exact login,
// client and endpoint, and invalidate conservatively on credential rotation.
export function catalogKey(endpoint: string, credential: OAuthCredential) {
	return scopeOf(JSON.stringify([endpoint, credential.accountId, credential.clientId, credential.access]));
}

function cacheFile(provider: string) {
	return join(getAgentDir(), "cache", "pi-openai", provider + ".json");
}

export async function readCache(provider: string, scope: string, signal: AbortSignal) {
	try {
		const raw: unknown = JSON.parse(await readFile(cacheFile(provider), { encoding: "utf8", signal }));
		if (!record(raw) || raw.version !== 1 || raw.scope !== scope || typeof raw.checked !== "number") return;
		const age = Date.now() - raw.checked;
		if (age >= 0 && age < maxAge) return raw;
	} catch {
		signal.throwIfAborted(); // A missing or unreadable cache is just a miss.
	}
}

export async function saveCache(
	provider: string, scope: string, checked: number,
	models: ReturnType<typeof parseCatalog>["offers"], signal: AbortSignal,
) {
	const file = cacheFile(provider);
	const tmp = `${file}.${randomUUID()}.tmp`;
	try {
		await mkdir(dirname(file), { recursive: true, mode: 0o700 });
		await writeFile(tmp, JSON.stringify({ version: 1, scope, checked, models }), { flag: "wx", mode: 0o600, signal });
		signal.throwIfAborted();
		await rename(tmp, file);
	} catch {
		await rm(tmp, { force: true }).catch(() => {});
		signal.throwIfAborted(); // Read-only installs still use the in-memory catalog.
	}
}
