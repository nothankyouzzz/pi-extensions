import { stripTerminalSequences } from "@earendil-works/pi-tui";

export interface OutputLimits {
	maxBytes: number;
	maxLines: number;
	maxLineLength: number;
}

export const defaultOutputLimits: OutputLimits = {
	maxBytes: 48 * 1024,
	maxLines: 800,
	maxLineLength: 2_000,
};

// Terminal control characters, bidi overrides, and line separators are never
// useful in log output. Keep readable text and spaces only.
const unsafeLine = /[\x00-\x1f\x7f-\x9f\p{Bidi_Control}\u2028\u2029]/gu;
const unsafeBlock = /[\x00-\x09\x0b-\x1f\x7f-\x9f\p{Bidi_Control}\u2028\u2029]/gu;

/** One physical output line, safe to show in a terminal or return to the model. */
export function sanitizeLine(text: string): string {
	return stripTerminalSequences(text).replace(unsafeLine, " ");
}

/** Multi-line text shown in a dialog. Newlines stay, every other control is neutralized. */
export function sanitizeBlock(text: string): string {
	return stripTerminalSequences(text).replace(unsafeBlock, " ");
}

export interface OutputSnapshot {
	lines: string[];
	omittedLines: number;
	truncated: boolean;
}

/** Fixed-size line ring. Old output is dropped; incoming bytes are always consumed. */
export class OutputBuffer {
	readonly limits: OutputLimits;
	private stored: string[] = [];
	private bytes = 0;
	private pending = "";
	private dropping = false;
	private dropped = 0;
	private truncatedLine = false;
	private ended = false;

	constructor(limits: Partial<OutputLimits> = {}) {
		this.limits = { ...defaultOutputLimits, ...limits };
		if (this.limits.maxBytes < 64 || this.limits.maxLines < 1 || this.limits.maxLineLength < 16) {
			throw new RangeError("Invalid output limits.");
		}
	}

	append(chunk: string, observe?: (text: string) => void): void {
		if (!chunk || this.ended) return;
		let position = 0;
		while (position < chunk.length) {
			const newline = chunk.indexOf("\n", position);
			if (newline === -1) {
				this.addPartial(chunk.slice(position), observe);
				if (observe && !this.dropping) observe(sanitizeLine(this.pending));
				return;
			}
			if (this.dropping) {
				// The rest of this overlong line was already discarded.
				this.dropping = false;
			} else {
				this.addPartial(chunk.slice(position, newline), observe);
				if (this.dropping) {
					// addPartial already stored the truncated line.
					this.dropping = false;
				} else {
					this.push(this.pending, observe);
				}
			}
			this.pending = "";
			position = newline + 1;
		}
	}

	/** Flush a final line without a trailing newline. */
	end(): void {
		if (this.ended) return;
		this.ended = true;
		if (!this.dropping && this.pending) this.push(this.pending);
		this.pending = "";
		this.dropping = false;
	}

	info(): { lines: number; truncated: boolean } {
		return {
			lines: this.stored.length + (!this.ended && !this.dropping && this.pending ? 1 : 0),
			truncated: this.dropped > 0 || this.truncatedLine,
		};
	}

	snapshot(): OutputSnapshot {
		const lines = this.stored.slice();
		if (!this.ended && !this.dropping && this.pending) {
			lines.push(sanitizeLine(this.pending));
		}
		return {
			lines,
			omittedLines: this.dropped,
			truncated: this.dropped > 0 || this.truncatedLine,
		};
	}

	private addPartial(text: string, observe?: (text: string) => void): void {
		if (!text || this.dropping) return;
		const room = this.limits.maxLineLength - this.pending.length;
		if (text.length <= room) {
			this.pending += text;
			return;
		}
		if (room > 0) this.pending += text.slice(0, room);
		this.truncatedLine = true;
		this.push(this.pending + "…", observe);
		this.pending = "";
		this.dropping = true;
	}

	private push(raw: string, observe?: (text: string) => void): void {
		const line = sanitizeLine(raw);
		observe?.(line);
		this.stored.push(line);
		this.bytes += Buffer.byteLength(line, "utf8") + 1;
		while (this.stored.length > this.limits.maxLines || (this.bytes > this.limits.maxBytes && this.stored.length > 0)) {
			const removed = this.stored.shift();
			if (removed === undefined) break;
			this.bytes -= Buffer.byteLength(removed, "utf8") + 1;
			this.dropped++;
		}
	}
}
