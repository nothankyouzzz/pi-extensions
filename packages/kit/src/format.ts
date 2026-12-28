import { homedir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";

export function shortPath(dir: string, home = homedir()) {
	if (!dir) return dir;
	const path = relative(home, dir);
	if (isAbsolute(path) || path === ".." || path.startsWith(".." + sep)) return dir;
	return path ? "~" + sep + path : "~";
}

/** Compact amounts are for display. Keep the underlying measurements numeric. */
export function tokens(count: number): string {
	if (!Number.isFinite(count) || count < 0) return "-";
	if (count < 1_000) return String(Math.round(count));
	const unit = count < 1_000_000 ? 1_000 : 1_000_000;
	return (count / unit).toFixed(count < unit * 10 ? 1 : 0) + (unit === 1_000 ? "k" : "M");
}

export function duration(ms?: number): string {
	if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "-";
	if (ms < 1_000) return `${Math.round(ms)}ms`;
	return `${Number((ms / 1_000).toFixed(ms < 10_000 ? 2 : 1))}s`;
}

export function money(cost: number, precision: 2 | 3 | 4 = cost < 10 ? 3 : 2): string {
	return Number.isFinite(cost) ? "$" + cost.toFixed(precision) : "-";
}
