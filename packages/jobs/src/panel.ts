import type { Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, type Component, type KeybindingsManager, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { cell, navigation, navStep, panel, plainLine, quitPanel, viewport } from "@nothankyouzzz/pi-kit/extension";
import { duration } from "@nothankyouzzz/pi-kit/format";
import { exitDescription, jobTitle, statusColor, statusLabel } from "./format.ts";
import type { JobManager, JobSummary } from "./manager.ts";

interface Controls {
	theme: Theme;
	keys: Pick<KeybindingsManager, "matches">;
	height(): number;
	redraw(): void;
	close(): void;
}

type View = "list" | "log";

export function createJobsPanel(manager: JobManager, initial: { view?: View; id?: string }, controls: Controls): Component & { dispose(): void } {
	const { theme, keys } = controls;
	let view: View = initial.view ?? "list";
	let selectedId = initial.id;
	let logId = initial.id;
	let listOffset = 0;
	let logOffset = 0;
	let logFollow = true;
	let confirmingId: string | undefined;
	let notice = "";
	let stoppingId: string | undefined;
	let closed = false;
	let pageHeight = 1;
	let innerWidth = 1;
	let logTotal = 0;
	let lastLogPage = 1;
	let timer: ReturnType<typeof setInterval> | undefined;
	let lastRevision = manager.revision;

	function makeLive() {
		if (timer || closed) return;
		timer = setInterval(() => {
			if (closed) return;
			const revision = manager.revision;
			if (revision !== lastRevision || manager.hasRunning()) {
				lastRevision = revision;
				controls.redraw();
			}
		}, 200);
		timer.unref?.();
	}
	makeLive();

	function redraw() {
		if (!closed) controls.redraw();
	}

	function close() {
		if (closed) return;
		closed = true;
		clearInterval(timer);
		timer = undefined;
		controls.close();
	}

	function selected(jobs: readonly JobSummary[]): JobSummary | undefined {
		if (!jobs.length) return undefined;
		const found = jobs.find(job => job.id === selectedId);
		return found ?? jobs[Math.min(listOffset, jobs.length - 1)];
	}

	function selectIndex(jobs: readonly JobSummary[], index: number) {
		if (!jobs.length) return;
		const clamped = Math.max(0, Math.min(jobs.length - 1, index));
		selectedId = jobs[clamped].id;
		if (clamped < listOffset) listOffset = clamped;
		else if (clamped >= listOffset + pageHeight) listOffset = clamped - pageHeight + 1;
		listOffset = Math.max(0, Math.min(listOffset, Math.max(0, jobs.length - pageHeight)));
	}

	function moveSelection(step: number) {
		const jobs = manager.list();
		if (!jobs.length) return;
		const current = Math.max(0, jobs.findIndex(job => job.id === selected(jobs)?.id));
		selectIndex(jobs, current + step);
	}

	function startStop(id: string) {
		const job = manager.get(id);
		if (!job) {
			notice = "That job no longer exists.";
			return;
		}
		if (job.status !== "running") {
			notice = `Job ${job.id} is already ${statusLabel(job)}.`;
			return;
		}
		if (job.stopping) {
			notice = `Job ${job.id} is already stopping.`;
			return;
		}
		confirmingId = id;
		notice = "";
	}

	function confirmStop() {
		const id = confirmingId;
		confirmingId = undefined;
		if (!id) return;
		const job = manager.get(id);
		if (!job || job.status !== "running") {
			notice = id ? `Job ${id} is no longer running.` : "";
			return;
		}
		void manager.stop(id, "user");
		stoppingId = id;
		notice = `Stopping job ${id}…`;
	}

	function enterLog() {
		if (view !== "list") return;
		const job = selected(manager.list());
		if (!job) return;
		logId = job.id;
		view = "log";
		logFollow = true;
		logOffset = 0;
		confirmingId = undefined;
	}

	function backToList() {
		view = "list";
		confirmingId = undefined;
		logOffset = 0;
		logFollow = true;
		if (logId) selectedId = logId;
	}

	function logJob(): JobSummary | undefined {
		return logId ? manager.get(logId) : undefined;
	}

	function currentLogLines(job: JobSummary): string[] {
		const read = manager.read(job.id);
		if (!read) return [];
		const lines = read.lines.slice();
		if (read.omittedLines > 0) lines.unshift(`[${read.omittedLines} earlier lines omitted]`);
		if (!lines.length) lines.push(job.status === "running" ? "(no output yet)" : "(no output)");
		return lines;
	}

	function scrollLog(step: number) {
		const job = logJob();
		if (!job) return;
		const total = currentLogLines(job).length;
		const page = Math.max(1, lastLogPage || 1);
		const start = viewport(total, logFollow ? Infinity : logOffset, page).start;
		const next = viewport(total, start + step, page).start;
		if (step > 0 && next + page >= total) {
			logFollow = true;
			logOffset = next;
		} else {
			logFollow = false;
			logOffset = next;
		}
	}

	function headerLines(job: JobSummary, width: number): string[] {
		const command = theme.fg("muted", "command ") + theme.fg("text", cell(plainLine(job.command), Math.max(1, width - 8)));
		const dir = theme.fg("muted", "folder  ") + theme.fg("muted", cell(plainLine(job.cwd), Math.max(1, width - 8)));
		const exit = job.status === "running" ? "" : exitDescription(job);
		const detail = exit && exit !== statusLabel(job) ? " · " + exit : "";
		const status = theme.fg(statusColor(job), statusLabel(job)) +
			theme.fg("muted", ` · ${duration(job.durationMs)}${detail}`);
		return [command, dir, status].map(line => cell(line, width));
	}

	function listRow(job: JobSummary, isSelected: boolean, width: number): string {
		const marker = isSelected ? "› " : "  ";
		const status = statusLabel(job);
		const color = statusColor(job);
		const command = plainLine(job.command);
		if (width < 30) {
			return cell(
				theme.fg(isSelected ? "accent" : "text", marker + job.id) + " " +
				theme.fg(color, status) + " " + theme.fg("muted", command),
				width,
			);
		}
		const idWidth = Math.min(6, Math.max(2, ...manager.list().map(item => item.id.length)));
		const showDuration = width >= 44;
		const durationWidth = showDuration ? 8 : 0;
		const commandWidth = Math.max(1, width - 2 - idWidth - 1 - 10 - 1 - (showDuration ? durationWidth + 1 : 0));
		const row = marker +
			cell(theme.fg(isSelected ? "accent" : "muted", job.id), idWidth) + " " +
			cell(theme.fg(color, status), 10) +
			(showDuration ? " " + cell(theme.fg("muted", duration(job.durationMs)), durationWidth) : "") +
			" " + cell(theme.fg(isSelected ? "text" : "muted", command), commandWidth);
		return cell(row, width);
	}

	function renderList(width: number): string[] {
		const jobs = manager.list();
		if (!jobs.length) return [theme.fg("muted", "No background jobs. Ask Pi to start one with monitor_start.")];
		let index = jobs.findIndex(job => job.id === selected(jobs)?.id);
		if (index < 0) index = 0;
		selectedId = jobs[index].id;
		if (index < listOffset) listOffset = index;
		else if (index >= listOffset + pageHeight) listOffset = index - pageHeight + 1;
		listOffset = Math.max(0, Math.min(listOffset, Math.max(0, jobs.length - pageHeight)));
		const { start, end } = viewport(jobs.length, listOffset, pageHeight);
		listOffset = start;
		return jobs.slice(start, end).map((job, offset) => listRow(job, start + offset === index, width));
	}

	function renderLog(width: number): string[] {
		const job = logJob();
		if (!job) return [theme.fg("warning", logId ? `Job ${plainLine(logId)} is no longer available.` : "No job selected.")];
		const showHeader = pageHeight >= 4;
		const header = showHeader ? headerLines(job, width) : [];
		const logPage = Math.max(1, pageHeight - header.length);
		const lines = currentLogLines(job);
		logTotal = lines.length;
		lastLogPage = logPage;
		const { start, end } = viewport(lines.length, logFollow ? Infinity : logOffset, logPage);
		logOffset = start;
		const body = lines.slice(start, end).map(line =>
			plainLine(line) === line && line.startsWith("[") && line.endsWith("omitted]")
				? theme.fg("warning", line)
				: line.startsWith("(no output") ? theme.fg("muted", line) : line,
		);
		return [...header, ...body];
	}

	function controlsHint(width: number): string {
		if (confirmingId) return `Stop job ${confirmingId}? y stop · n cancel`;
		if (view === "log") {
			const more = logTotal > lastLogPage;
			return width >= 52
				? `${more ? "↑↓ PgUp/PgDn scroll · End follow · " : ""}s stop · Esc list · q close`
				: `${more ? "↑↓ " : ""}s stop · Esc list`;
		}
		return width >= 40 ? "↑↓ select · Enter log · s stop · Esc close" : "↑↓ Enter s Esc";
	}

	return {
		invalidate() {},
		dispose() {
			closed = true;
			clearInterval(timer);
			timer = undefined;
		},
		handleInput(data) {
			if (closed) return;
			notice = "";
			if (confirmingId) {
				if (matchesKey(data, "y") || navigation(data, keys) === "confirm") {
					confirmStop();
					redraw();
					return;
				}
				if (matchesKey(data, "n") || navigation(data, keys) === "cancel" || matchesKey(data, "q")) {
					notice = "Stop cancelled.";
					confirmingId = undefined;
					redraw();
				}
				return;
			}
			if (view === "list") {
				const cmd = navigation(data, keys);
				if (cmd === "cancel" || quitPanel(data)) return close();
				if (cmd === "confirm") return enterLog();
				if (cmd) return (moveSelection(navStep(cmd, pageHeight)), redraw());
				if (matchesKey(data, "home")) return (selectIndex(manager.list(), 0), redraw());
				if (matchesKey(data, "end")) return (selectIndex(manager.list(), manager.list().length - 1), redraw());
				if (matchesKey(data, "s") || matchesKey(data, "x")) {
					const job = selected(manager.list());
					if (job) startStop(job.id);
					redraw();
				}
				return;
			}
			// Log view
			const cmd = navigation(data, keys);
			if (cmd === "cancel") return (backToList(), redraw());
			if (quitPanel(data)) return close();
			if (cmd && cmd !== "confirm") return (scrollLog(navStep(cmd, Math.max(1, lastLogPage - 1))), redraw());
			if (matchesKey(data, "home")) { logFollow = false; logOffset = 0; return redraw(); }
			if (matchesKey(data, "end")) { logFollow = true; return redraw(); }
			if (matchesKey(data, "s") || matchesKey(data, "x")) {
				if (logId) startStop(logId);
				return redraw();
			}
		},
		handleMouse(event: TuiMouseEvent) {
			if (closed || event.type !== "wheel" || !event.wheelDelta) return;
			if (confirmingId) return { handled: true };
			if (view === "list") {
				moveSelection(event.wheelDelta);
				redraw();
				return { handled: true };
			}
			scrollLog(event.wheelDelta);
			redraw();
			return { handled: true };
		},
		render(width) {
			if (width <= 0 || closed) return [];
			if (stoppingId && manager.get(stoppingId)?.status !== "running") {
				stoppingId = undefined;
				if (notice.startsWith("Stopping job ")) notice = "";
			}
			const height = Math.max(1, controls.height());
			const framed = height >= 4 && width >= 24;
			const inner = framed ? width - 4 : width;
			if (inner < 1) return [];
			innerWidth = inner;
			pageHeight = Math.max(1, height - (framed ? 3 : 0));
			let body: string[];
			let titleText: string;
			if (view === "list") {
				const jobs = manager.list();
				const running = jobs.filter(job => job.status === "running").length;
				body = renderList(inner);
				titleText = `Jobs · ${running} running · ${jobs.length} tracked`;
				if (jobs.length > pageHeight) {
					const { start, end } = viewport(jobs.length, listOffset, pageHeight);
					titleText += ` · ${start + 1}–${end}/${jobs.length}`;
				}
			} else {
				const job = logJob();
				titleText = job ? jobTitle(job) : "Job";
				body = renderLog(inner);
				if (job && logTotal > lastLogPage) {
					const { start, end } = viewport(logTotal, logFollow ? Infinity : logOffset, lastLogPage);
					titleText += ` · ${start + 1}–${end}/${logTotal}`;
					if (logFollow) titleText += " live";
				}
			}
			if (body.length > pageHeight) body = body.slice(0, pageHeight);
			const hint = notice || controlsHint(innerWidth);
			if (!framed) return body.map(line => cell(line, inner));
			return panel({ theme, width, title: titleText, body: body.map(line => cell(line, inner)), hint });
		},
	};
}
