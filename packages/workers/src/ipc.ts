import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { type PoolOptions, record } from "./types.ts";

// There is only one upstream IPC channel per worker process. Listen only
// while a call is outstanding: a permanent message listener pins Node's IPC fd.
const channel = "pi-workers/v1";
export const speedReady = "pi-workers:speed-ready";
export const inputRefused = "pi-workers:input-refused";
const pending = new Map<string, (error?: unknown, value?: unknown) => void>();

function receive(message: unknown) {
	if (!record(message) || message.channel !== channel || message.type !== "reply" || typeof message.id !== "string") return;
	const finish = pending.get(message.id);
	if (message.ok === true) finish?.(undefined, message.value);
	if (message.ok === false && typeof message.error === "string") finish?.(new Error(message.error));
}

function disconnect() {
	for (const finish of pending.values()) finish(new Error("Worker host disconnected"));
}

export async function callHost(action: string, payload: unknown, signal?: AbortSignal): Promise<unknown> {
	signal?.throwIfAborted();
	if (!process.send || !process.connected) throw new Error("No worker host connected");
	const id = randomUUID();
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => cancel(new Error("Worker host request timed out")), 15 * 60_000);
		const abort = () => cancel(signal!.reason);
		function finish(error?: unknown, value?: unknown) {
			if (!pending.delete(id)) return;
			clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
			if (!pending.size) {
				process.off("message", receive);
				process.off("disconnect", disconnect);
			}
			if (error !== undefined) reject(error);
			else resolve(value);
		}
		function cancel(reason: unknown) {
			finish(reason);
			if (process.connected) process.send?.({ channel, type: "cancel", id }, () => {});
		}
		if (!pending.size) {
			process.on("message", receive);
			process.on("disconnect", disconnect);
		}
		pending.set(id, finish);
		signal?.addEventListener("abort", abort, { once: true });
		try {
			process.send!({ channel, type: "request", id, action, payload }, (error: Error | null) => {
				if (error) finish(error);
			});
		} catch (error) {
			finish(error);
		}
	});
}

// Keep the identity, request namespace and cancellation scope on this side
// of the child boundary. No field supplied by a worker selects the caller.
export function bindHost(child: ChildProcess, from: string, dispatch: PoolOptions["onRequest"]) {
	const active = new Map<string, AbortController>();
	async function handle(message: unknown) {
		if (!record(message) || message.channel !== channel || typeof message.id !== "string") return;
		const { type, id, action, payload } = message;
		if (type === "cancel") {
			active.get(id)?.abort();
			active.delete(id);
			return;
		}
		if (type !== "request" || typeof action !== "string" || !id || active.has(id)) return;
		const controller = new AbortController();
		active.set(id, controller);
		const reply = (result: object) => {
			if (controller.signal.aborted || !child.connected) return;
			child.send({ channel, type: "reply", id, ...result }, () => {});
		};
		try {
			const value = await dispatch(from, action, payload, controller.signal);
			try {
				reply({ ok: true, value });
			} catch {
				reply({ ok: false, error: "Host result is not JSON-serializable" });
			}
		} catch (error) {
			reply({ ok: false, error: error instanceof Error ? error.message.slice(0, 1000) : "Host request failed" });
		} finally {
			if (active.get(id) === controller) active.delete(id);
		}
	}
	function stop() {
		child.off("message", handle);
		child.off("disconnect", stop);
		for (const controller of active.values()) controller.abort();
		active.clear();
	}
	child.on("message", handle);
	child.once("disconnect", stop);
	return stop;
}
