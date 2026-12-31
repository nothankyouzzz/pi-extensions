import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import type { ArtifactRef, ArtifactSink, ArtifactSource } from "@nothankyouzzz/pi-contracts";

type StoredArtifact = ArtifactRef & { source: ArtifactSource; job?: string; text: string };
const fileLimit = 2 * 1024 * 1024;
const sessionLimit = 8 * 1024 * 1024;

// Capture at the producer, before its tail buffer drops lines. No session file,
// shared temp path, or cross-branch identifier is a source of log contents.
export class ArtifactStore {
	private records = new Map<string, StoredArtifact>();
	private generation = 0;
	private used = 0;

	reset() {
		this.generation++;
		this.records.clear();
		this.used = 0;
	}

	source(id: string) { return this.records.get(id)?.source; }

	begin(source: ArtifactSource, job?: string): ArtifactSink {
		const generation = this.generation;
		let text = "", bytes = 0, closed = false, truncated = false;
		const discard = () => { closed = true; text = ""; };
		return {
			append(chunk) {
				if (closed || truncated) return;
				const size = Buffer.byteLength(chunk);
				if (bytes + size <= fileLimit) {
					text += chunk;
					bytes += size;
				} else {
					const tail = Buffer.alloc(fileLimit - bytes);
					const end = tail.write(chunk);
					text += tail.toString("utf8", 0, end);
					truncated = true;
				}
			},
			discard,
			finish: (partial = false) => {
				if (closed || generation !== this.generation) return;
				const clean = stripVTControlCharacters(text).replace(/\r\n?/g, "\n")
					.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\p{Bidi_Control}\u2028\u2029]/gu, " ");
				discard();
				bytes = Buffer.byteLength(clean);
				if (bytes <= 2000 && clean.split("\n", 121).length <= 120 && !truncated) return;
				while (this.records.size >= 20 || this.used + bytes > sessionLimit) {
					const oldest = this.records.values().next().value!;
					this.used -= oldest.bytes;
					this.records.delete(oldest.id);
				}
				const ref = { id: "a-" + randomUUID(), bytes, truncated: partial || truncated };
				this.records.set(ref.id, { ...ref, source, ...(job && { job }), text: clean });
				this.used += bytes;
				return ref;
			},
		};
	}

	list() {
		return [...this.records.values()].map(({ id, source, job, bytes, truncated }) => ({ id, source, job, bytes, truncated }));
	}

	private get(id: string) {
		const record = this.records.get(id);
		if (!record) throw new Error("Artifact unavailable (expired or not on this branch).");
		return record;
	}

	read(id: string, offset = 0, limit = 4000) {
		const { text, ...ref } = this.get(id);
		const end = Math.min(text.length, offset + limit);
		return { ...ref, text: text.slice(offset, end), offset, chars: text.length,
			...(end < text.length && { nextOffset: end }) };
	}

	search(id: string, query: string, offset = 0, limit = 10) {
		if (!query.length) throw new Error("Provide literal text to search for.");
		const { text, ...ref } = this.get(id);
		const hits = [];
		let pos = text.indexOf(query, offset);
		while (pos >= 0 && hits.length < limit) {
			hits.push({ offset: pos, snippet: text.slice(Math.max(0, pos - 80), pos + query.length + 80) });
			pos = text.indexOf(query, pos + query.length);
		}
		return { ...ref, hits, ...(pos >= 0 && { nextOffset: pos }) };
	}
}
