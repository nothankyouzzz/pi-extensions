import type { Snapshot, Source } from "./inspect.ts";

export const pages = ["Overview", "Messages", "Tools", "Heaviest"] as const;
export type Page = typeof pages[number];

export interface Row {
	label: string;
	value?: string;
	fraction?: number;
	style?: "heading" | "note" | "warning";
	source?: Source;
}

const numbers = new Intl.NumberFormat("en-US");
export const amount = (n: number | null) => n === null ? "unknown" : numbers.format(n);

export function share(fraction: number) {
	return fraction > 0 && fraction < 0.001 ? "<0.1%" : (fraction * 100).toFixed(1) + "%";
}

const heading = (label: string): Row => ({ label, style: "heading" });
const note = (label: string): Row => ({ label, style: "note" });

function metric(label: string, value: number | null, base?: number | null): Row {
	const fraction = base && value !== null ? value / base : undefined;
	return { label, value: amount(value), fraction };
}

function overview(s: Snapshot): Row[] {
	const { used, limit, free, enabled, reserve, threshold } = s.usage;
	const percent = used !== null && limit !== null ? ` (${(100 * used / limit).toFixed(1)}%)` : "";
	const rows: Row[] = [
		heading("Pi reported · tokens"),
		metric(`Used${percent}`, used, limit),
		metric("Window", limit),
		free !== null && free < 0 ? { ...metric("Over window", -free), style: "warning" } : metric("Remaining", free),
	];
	if (enabled) {
		rows.push(metric("Auto-compact above", threshold), metric("Reserve", reserve));
		const headroom = threshold === null || used === null ? null : threshold - used;
		rows.push(headroom !== null && headroom < 0
			? { ...metric("Over threshold", -headroom), style: "warning" }
			: metric("Until threshold", headroom));
	} else {
		rows.push({ label: "Auto-compaction", value: enabled === false ? "off" : "unknown" });
	}
	const partial = s.missing > 0;
	const known = s.tools.length - s.missing;
	const count = partial ? `${known}/${s.tools.length}` : known;
	rows.push(
		heading("Estimated tokens · shares of subtotal"),
		metric("System prompt", s.system, s.estimate),
		metric(`Tool definitions (${count})`, partial && !known ? null : s.definitions, s.estimate),
		metric(`Messages (${s.messages.total.count})`, s.messages.total.tokens, s.estimate),
		metric(partial ? "Partial subtotal" : "Estimated subtotal", s.estimate),
		s.gap === null ? metric("Difference", null) : s.gap < 0 ? metric("Overestimate", -s.gap) : metric("Unattributed", s.gap),
	);
	if (partial) rows.push(note(`${s.missing} unavailable tool definition(s) excluded.`));
	if (used === null) rows.push(note("Usage may be unknown after compaction until the next reply."));
	rows.push(note("Pi may estimate usage. Provider formatting and request hooks can change totals."));
	return rows;
}

function messages({ messages: m }: Snapshot): Row[] {
	const rows = [
		heading("Estimated tokens by role · active context"),
		...m.roles.map(({ label, count, tokens }) => metric(`${label} (${count})`, tokens, m.total.tokens)),
		metric(`All messages (${m.total.count})`, m.total.tokens),
		heading("Included blocks · not additional tokens"),
		metric(`Tool calls (${m.calls.count})`, m.calls.tokens),
		metric(`Reasoning (${m.thinking.count})`, m.thinking.tokens),
		metric(`Images (${m.images.count})${m.blockImages ? " · blocked" : ""}`, m.images.tokens),
	];
	if (m.redacted) rows.push(note(`${m.redacted} redacted reasoning block(s) · hidden sizes unknown.`));
	rows.push(note("Image cost and reasoning replay vary by provider. Signatures are not counted."));
	return rows;
}

export function report(snapshot: Snapshot, page: Page): Row[] {
	switch (page) {
		case "Overview": return overview(snapshot);
		case "Messages": return messages(snapshot);
		case "Tools": {
			const { tools, messages: { results } } = snapshot;
			const total = results.reduce((sum, group) => sum + group.tokens, 0);
			return [
				heading(`Declared tools (${tools.length}) · estimated tokens`),
				...tools.map(item => metric(item.label, item.tokens, snapshot.definitions)),
				...(!tools.length ? [note("No active declarations.")] : []),
				heading("Tool results · included in messages"),
				...results.map(({ label, count, tokens }) => metric(`${label} (${count})`, tokens, total)),
				...(!results.length ? [note("No tool results in context.")] : []),
			];
		}
		case "Heaviest": return [
			heading("Largest items · estimated tokens"),
			note("# = message position in active context, excluding system records."),
			note("Enter opens a visible message in History; estimates, tools and other items are unavailable."),
			...snapshot.heaviest.map(item => ({ ...metric(item.label, item.tokens, snapshot.estimate), source: item.source })),
		];
	}
}

function plain(rows: Row[]) {
	return rows.map(row => row.value === undefined ? row.label : `${row.label}: ${row.value}`).join("\n");
}

// Deliberate allowlist: only fixed labels, counts and estimates. Never serialize the panel or session.
export function summary(s: Snapshot) {
	return ["Pi context", plain(overview(s)), plain(messages(s))].join("\n\n");
}

export function textReport(s: Snapshot, page: Page) {
	if (page === "Overview" || page === "Messages") return summary(s);
	return `${plain(overview(s))}\n\n${plain(report(s, page))}`;
}
