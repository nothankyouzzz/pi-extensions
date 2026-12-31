import type { Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, visibleWidth, wrapTextWithAnsi, type Component, type KeybindingsManager } from "@earendil-works/pi-tui";
import { cell, meter, navigation, navStep, pair, panel, plainLine, tabs, quitPanel, viewport } from "@nothankyouzzz/pi-kit/extension";
import {
	FILTERS, FILTER_LABELS, filterTasks, isBlocked, progress, taskMap, taskView,
	type Task, type TaskFilter, type TaskStatus,
} from "./model.ts";

export interface TasksPanelControls {
	theme: Theme;
	keys: Pick<KeybindingsManager, "matches">;
	height(): number;
	redraw(): void;
	close(): void;
	tasks(): readonly Task[];
	archives?(): ReadonlyMap<string, number>;
	updateStatus(id: string, status: TaskStatus): { ok: true } | { ok: false; message: string };
}

function statusLabel(status: TaskStatus): string {
	return status === "in_progress" ? "In progress" : status === "completed" ? "Completed" : "Pending";
}

function statusMark(status: TaskStatus, theme: Theme): string {
	if (status === "completed") return theme.fg("success", "[x]");
	if (status === "in_progress") return theme.fg("accent", "[~]");
	return theme.fg("muted", "[ ]");
}

function filterLabels(inner: number): string[] {
	if (inner >= 56) return FILTERS.map(filter => FILTER_LABELS[filter]);
	if (inner >= 42) return ["All", "Pending", "Active", "Done", "Blocked"];
	return ["All", "Pend", "Active", "Done", "Block"];
}

function pickHint(inner: number, full: string, short: string, tiny: string): string {
	if (visibleWidth(full) <= inner) return full;
	if (visibleWidth(short) <= inner) return short;
	return tiny;
}

function renderTaskRow(task: Task, selected: boolean, inner: number, theme: Theme, byId: ReadonlyMap<string, Task>): string {
	const pointer = selected ? theme.fg("accent", "›") : " ";
	const mark = statusMark(task.status, theme);
	const rawTitle = plainLine(task.title);
	const title = task.status === "completed" ? theme.fg("muted", rawTitle)
		: selected ? theme.bold(rawTitle) : rawTitle;
	const left = `${pointer} ${mark} ${title}`;
	const meta: string[] = [];
	if (task.owner) meta.push("owner " + plainLine(task.owner));
	if (isBlocked(task, byId)) {
		const blockers = task.dependencies.filter(dep => byId.get(dep)?.status !== "completed");
		meta.push("blocked by " + blockers.map(id => byId.get(id)?.title ?? "(missing)").join(", "));
	}
	if (!meta.length || inner < 24) return cell(left, inner);
	const maxMeta = Math.max(0, Math.min(32, inner - 13));
	if (maxMeta < 4) return cell(left, inner);
	return pair(left, theme.fg("dim", cell(meta.join(" · "), maxMeta)), inner, 12);
}

function fieldRows(label: string, value: string, inner: number, theme: Theme): string[] {
	const prefix = inner >= 18 ? theme.fg("muted", cell(label, 10)) + " " : theme.fg("muted", label + ": ");
	return wrapTextWithAnsi(prefix + plainLine(value), inner).map(line => cell(line, inner));
}

function detailRows(task: Task, tasks: readonly Task[], inner: number, theme: Theme): string[] {
	const byId = taskMap(tasks);
	const rows: string[] = [];
	const title = task.status === "completed" ? theme.fg("muted", plainLine(task.title)) : theme.bold(plainLine(task.title));
	const heading = `${statusMark(task.status, theme)} ${title}`;
	for (const line of wrapTextWithAnsi(heading, inner)) rows.push(cell(line, inner));
	rows.push(...fieldRows("Status", task.status, inner, theme));
	rows.push(...fieldRows("Owner", task.owner ?? "none", inner, theme));

	const indent = inner >= 10 ? "  " : "";
	const itemWidth = Math.max(1, inner - indent.length);
	const item = (content: string) => {
		for (const line of wrapTextWithAnsi(content, itemWidth)) rows.push(cell(indent + line, inner));
	};

	if (task.dependencies.length) {
		rows.push(cell(theme.fg("muted", "Blocked by:"), inner));
		for (const id of task.dependencies) {
			const dependency = byId.get(id);
			item(dependency
				? `${statusMark(dependency.status, theme)} ${plainLine(dependency.title)}`
				: theme.fg("warning", "(missing)"));
		}
	} else {
		rows.push(...fieldRows("Blocked by", "none", inner, theme));
	}

	const dependents = tasks.filter(other => other.dependencies.includes(task.id));
	if (dependents.length) {
		rows.push(cell(theme.fg("muted", "Blocks:"), inner));
		for (const dependent of dependents) {
			item(`${statusMark(dependent.status, theme)} ${plainLine(dependent.title)}`);
		}
	} else {
		rows.push(...fieldRows("Blocks", "none", inner, theme));
	}

	if (task.notes) {
		rows.push(cell(theme.fg("muted", "Notes:"), inner));
		for (const line of task.notes.split("\n")) {
			const safe = plainLine(line);
			if (!safe) {
				rows.push("");
				continue;
			}
			for (const wrapped of wrapTextWithAnsi(safe, itemWidth)) rows.push(cell(indent + wrapped, inner));
		}
	} else {
		rows.push(...fieldRows("Notes", "none", inner, theme));
	}
	return rows;
}

export function createTasksPanel(controls: TasksPanelControls, initial: TaskFilter = "all", taskId?: string, archived = false): Component & { dispose(): void } {
	const { theme, keys } = controls;
	let filter: TaskFilter = initial;
	function visible() {
		const batches = controls.archives?.();
		return batches ? taskView({ tasks: controls.tasks(), archived: batches }, archived) : controls.tasks();
	}
	let selected = taskId ? visible().findIndex(task => task.id === taskId) : 0;
	let offset = 0;
	let detail = !!taskId && selected >= 0;
	selected = Math.max(0, selected);
	let detailOffset = 0;
	let notice = "";
	let closed = false;
	let pageRows = 1;
	let detailPage = 1;

	function list(): Task[] {
		return filterTasks(visible(), filter, controls.tasks());
	}

	function moveSelection(delta: number) {
		const items = list();
		if (!items.length) {
			selected = 0;
		} else {
			selected = Math.max(0, Math.min(items.length - 1, selected + delta));
		}
		if (detail) detailOffset = 0;
		notice = "";
		controls.redraw();
	}

	function cycleFilter() {
		const index = FILTERS.indexOf(filter);
		filter = FILTERS[(index + 1) % FILTERS.length];
		selected = 0;
		offset = 0;
		detail = false;
		detailOffset = 0;
		notice = "";
		controls.redraw();
	}

	function cycleStatus() {
		if (archived) return;
		const items = list();
		const task = items[selected];
		if (!task) {
			notice = "No task selected.";
			controls.redraw();
			return;
		}
		const next: TaskStatus = task.status === "pending" ? "in_progress"
			: task.status === "in_progress" ? "completed" : "pending";
		const result = controls.updateStatus(task.id, next);
		if (!result.ok) {
			notice = result.message;
			controls.redraw();
			return;
		}
		notice = `${task.title} → ${statusLabel(next).toLowerCase()}`;
		const after = list();
		if (!after.length) {
			selected = 0;
			offset = 0;
			detail = false;
			detailOffset = 0;
		} else {
			const index = after.findIndex(item => item.id === task.id);
			if (index >= 0) selected = index;
			else {
				selected = Math.min(selected, after.length - 1);
				if (detail) {
					detail = false;
					detailOffset = 0;
				}
			}
		}
		controls.redraw();
	}

	function toggleDetails() {
		if (detail) {
			detail = false;
			detailOffset = 0;
			notice = "";
		} else if (!list().length) {
			notice = "No task selected.";
		} else {
			detail = true;
			detailOffset = 0;
			notice = "";
		}
		controls.redraw();
	}

	return {
		invalidate() {},
		dispose() { closed = true; },
		handleInput(data) {
			if (closed) return;
			const nav = navigation(data, keys);
			if (detail && nav === "cancel" && !quitPanel(data)) return toggleDetails();
			if (nav === "cancel" || quitPanel(data)) {
				closed = true;
				controls.close();
				return;
			}
			if (nav) {
				if (detail) {
					if (nav === "confirm") return toggleDetails();
					if (nav === "up" || nav === "down") {
						moveSelection(navStep(nav, 1));
					} else if (nav === "pageUp") {
						detailOffset = Math.max(0, detailOffset - Math.max(1, detailPage));
						controls.redraw();
					} else if (nav === "pageDown") {
						detailOffset += Math.max(1, detailPage);
						controls.redraw();
					}
				} else if (nav === "confirm") {
					toggleDetails();
				} else {
					const step = navStep(nav, Math.max(1, pageRows));
					if (step) moveSelection(step);
				}
				return;
			}
			if (matchesKey(data, "d")) toggleDetails();
			else if (matchesKey(data, "a") && controls.archives) {
				archived = !archived;
				filter = "all";
				selected = offset = detailOffset = 0;
				detail = false;
				notice = "";
				controls.redraw();
			} else if (matchesKey(data, "f")) cycleFilter();
			else if (matchesKey(data, "s")) cycleStatus();
			else if (matchesKey(data, "home")) {
				if (detail) detailOffset = 0;
				else {
					selected = 0;
					notice = "";
				}
				controls.redraw();
			} else if (matchesKey(data, "end")) {
				if (detail) detailOffset = Infinity;
				else {
					const items = list();
					if (items.length) selected = items.length - 1;
					notice = "";
				}
				controls.redraw();
			}
		},
		handleMouse(event) {
			if (closed || event.type !== "wheel" || !event.wheelDelta) return;
			if (detail) {
				detailOffset = Math.max(0, detailOffset + event.wheelDelta);
			} else {
				const items = list();
				if (items.length) {
					selected = Math.max(0, Math.min(items.length - 1, selected + event.wheelDelta));
					notice = "";
				}
			}
			controls.redraw();
			return { handled: true };
		},
		render(width) {
			if (closed || width <= 0) return [];
			const rawHeight = controls.height();
			const height = Number.isFinite(rawHeight) ? Math.max(1, Math.floor(rawHeight)) : 1;
			const framed = width >= 22 && height >= 6;
			const inner = Math.max(1, width - (framed ? 4 : 0));
			const capacity = Math.max(1, height - (framed ? 3 : 0));
			const tasks = controls.tasks();
			const viewTasks = visible();
			const items = filterTasks(viewTasks, filter, tasks);
			if (selected >= items.length) selected = Math.max(0, items.length - 1);
			const p = progress(viewTasks, tasks);

			if (detail && !items[selected]) {
				detail = false;
				detailOffset = 0;
			}

			if (detail) {
				const task = items[selected]!;
				const rows = detailRows(task, tasks, inner, theme);
				detailPage = capacity;
				const view = viewport(rows.length, detailOffset, capacity);
				detailOffset = view.start;
				const body = rows.slice(view.start, view.end);
				const more = rows.length > capacity;
				const range = more ? `${view.start + 1}–${view.end}/${rows.length}` : "";
				const full = [range, "↑↓ task", ...(more ? ["PgUp/PgDn scroll"] : []), "Enter/Esc back", archived ? "" : "s status", "q close"]
					.filter(Boolean).join("   ");
				const short = [range, "↑↓", ...(more ? ["PgDn"] : []), "Enter", archived ? "" : "s", "Esc"]
					.filter(Boolean).join(" · ");
				const tiny = ["↑↓", ...(more ? ["PgDn"] : []), "Enter", archived ? "" : "s", "Esc"].join(" ");
				const hint = notice ? theme.fg("warning", notice) : pickHint(inner, full, short, tiny);
				const title = `Tasks · ${statusLabel(task.status)}` +
					(archived ? " · Archived batch " + controls.archives?.().get(task.id) : "");
				return framed ? panel({ theme, width, title, body, hint }) : body;
			}

			const header: string[] = [];
			const showTabs = inner >= 26;
			const filterLine = showTabs ? cell(tabs(theme, filterLabels(inner), FILTERS.indexOf(filter)), inner) : "";
			const countParts = [`${p.completed}/${p.total} done`];
			if (p.inProgress) countParts.push(`${p.inProgress} active`);
			if (p.blocked) countParts.push(`${p.blocked} blocked`);
			const fullCounts = (!showTabs && filter !== "all" ? FILTER_LABELS[filter].toLowerCase() + " · " : "")
				+ countParts.join(" · ");

			if (p.total > 0) {
				const remaining = inner - visibleWidth(fullCounts) - 1;
				const barWidth = Math.min(20, remaining);
				const progressLine = barWidth >= 8
					? theme.fg(p.completed === p.total ? "success" : "accent", meter(p.completed / p.total, barWidth))
						+ " " + theme.fg("muted", fullCounts)
					: theme.fg("muted", cell(fullCounts, inner));
				const push = (line: string) => {
					if (header.length + 1 < capacity) header.push(line);
				};
				if (showTabs) push(filterLine);
				push(progressLine);
			}

			const title = archived ? `Archived · ${p.total} tasks` : p.total > 0
				? `Tasks · ${p.completed}/${p.total} done${filter !== "all" ? " · " + FILTER_LABELS[filter] : ""}`
				: "Tasks";
			let body: string[];
			let visibleCount = 0;

			if (!p.total) {
				const n = controls.archives?.().size;
				const empty = archived ? "No archived tasks. Press a for current work."
					: n ? `No current tasks. ${n} archived · Press a to review.` : "No tasks yet. Use /tasks add <name>.";
				const lines = wrapTextWithAnsi(theme.fg("muted", empty), inner);
				body = lines.slice(0, capacity).map(line => cell(line, inner));
				const hint = notice ? theme.fg("warning", notice) : "Esc close";
				return framed ? panel({ theme, width, title, body, hint }) : body;
			}

			if (!items.length) {
				const message = `No tasks match "${FILTER_LABELS[filter]}". Press f to change the filter.`;
				const room = Math.max(1, capacity - header.length);
				const lines = wrapTextWithAnsi(theme.fg("muted", message), inner).slice(0, room)
					.map(line => cell(line, inner));
				body = [...header, ...lines];
			} else {
				pageRows = Math.max(1, capacity - header.length);
				if (selected < offset) offset = selected;
				if (selected >= offset + pageRows) offset = selected - pageRows + 1;
				offset = Math.max(0, Math.min(offset, Math.max(0, items.length - pageRows)));
				const view = viewport(items.length, offset, pageRows);
				offset = view.start;
				const byId = taskMap(tasks);
				const visible = items.slice(view.start, view.end).map((task, index) =>
					renderTaskRow(task, view.start + index === selected, inner, theme, byId));
				visibleCount = visible.length;
				body = [...header, ...visible];
			}

			const range = items.length > pageRows ? `${offset + 1}–${offset + visibleCount}/${items.length}` : "";
			const full = [range, "↑↓ select", "f filter", "Enter details", archived ? "" : "s status",
				controls.archives ? (archived ? "a current" : "a archived") : "", "Esc close"]
				.filter(Boolean).join("   ");
			const short = [range, "↑↓", "f filter", "Enter", archived ? "" : "s", controls.archives ? "a" : "", "Esc"]
				.filter(Boolean).join(" · ");
			const tiny = [range, "↑↓", "f", "Enter", archived ? "" : "s", "Esc"].filter(Boolean).join(" ");
			const hint = notice ? theme.fg("warning", notice) : pickHint(inner, full, short, tiny);
			return framed ? panel({ theme, width, title, body, hint }) : body;
		},
	};
}
