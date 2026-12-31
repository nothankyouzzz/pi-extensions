/** Real Pi CLI, real worker processes, deterministic local model. No user home or keys. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const dir = mkdtempSync(join(tmpdir(), "pi-extensions-rpc-"));
const agent = join(dir, ".pi", "agent");
const cwd = join(dir, "project");
const log = join(dir, "events.jsonl");
const cli = fileURLToPath(new URL("./bundle/cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
const packed = process.argv[2];
const plugins = ["openai", "metrics", "statusline", "clipboard-images", "session-cwd",
	"ask-question", "btw", "context", "subagent", "swarm", "activity", "doctor", "history", "jobs", "diff", "tasks",
	"drafts", "goal", "artifacts", "checks", "workspace-tools", "plan", "rewind", "permissions", "actions", "memory", "settings"];
const env = {
	HOME: dir, PI_CODING_AGENT_DIR: agent, PI_TEST_LOG: log, PI_OFFLINE: "1",
	PI_SKIP_VERSION_CHECK: "1", PI_WORKTREE_ROOT: join(dir, "worktrees"),
	PATH: [dirname(process.execPath), resolve("node_modules/.bin"), "/usr/bin", "/bin"].join(":"),
};
mkdirSync(cwd);
for (const args of [["init", "-q", "-b", "main"], ["-c", "user.name=Fixture", "-c", "user.email=pi@example.invalid",
	"commit", "-qm", "base", "--allow-empty"]]) execFileSync("git", args, { env, cwd });
mkdirSync(join(agent, "extensions"), { recursive: true });
copyFileSync("test-utils/fixture-provider.ts", join(agent, "extensions", "fixture.ts"));
writeFileSync(join(agent, "settings.json"), JSON.stringify({
	packages: plugins.map(p => packed ? join(packed, "node_modules", "@nothankyouzzz", "pi-" + p) : resolve("packages", p)),
	defaultProvider: "fixture", defaultModel: "one", defaultThinkingLevel: "high",
}));
writeFileSync(join(agent, "workers.json"), '{"defaultModel":"fixture/two","defaultThinkingLevel":"low"}');
writeFileSync(log, "");
const host = spawn(process.execPath, [cli, "--mode", "rpc", "--no-mcp", "--no-skills", "--no-context-files"], {
	env, cwd, stdio: ["pipe", "pipe", "pipe"],
});
const exited = once(host, "exit");
host.stdin.on("error", () => { /* An early CLI exit is diagnosed below. */ });
const events = [];
let buffer = "", errors = "";
host.stderr.setEncoding("utf8").on("data", chunk => { errors = (errors + chunk).slice(-4096); });
host.stdout.setEncoding("utf8").on("data", chunk => {
	buffer += chunk;
	const lines = buffer.split("\n");
	buffer = lines.pop();
	for (const line of lines) if (line.trim()) events.push(JSON.parse(line));
});
const trace = () => readFileSync(log, "utf8").split("\n").slice(0, -1).map(s => JSON.parse(s));
async function until(find, what) {
	const start = Date.now();
	while (Date.now() - start < 20000 && host.exitCode === null) {
		const result = find();
		if (result) return result;
		await sleep(40);
	}
	throw new Error(`Failed waiting for ${what} (host exit: ${host.exitCode})`);
}

let next = 0;
async function rpc(command) {
	const id = String(++next);
	host.stdin.write(JSON.stringify({ ...command, id }) + "\n");
	const res = await until(() => events.find(e => e.id === id && e.type === "response"), command.type);
	assert.ok(res.success, res.error);
	return res.data;
}

async function tool(name, args) {
	const cursor = events.length;
	const message = "test:" + JSON.stringify({ name, args });
	await rpc({ type: "prompt", message, streamingBehavior: "followUp" });
	const answer = await until(() => events.slice(cursor).find(e => e.type === "tool_execution_end" && e.toolName === name), name);
	const text = answer.result.content.map(c => c.text).join(" ");
	assert.equal(answer.isError, false, name + ": " + text);
	await until(() => events.slice(events.indexOf(answer) + 1).some(e => e.type === "agent_settled"), name + " settled");
	return text;
}

function alive(pid) {
	try { process.kill(pid, 0); return true; } catch { return false; }
}

let failed = true;
try {
	const started = await until(() => trace().find(t => t.event === "start" && t.kind === "host"), "host startup");
	for (const tool of ["ask_question", "invoke_subagent", "swarm", "pi_diagnostics", "verify", "workspace__read", "artifacts__search"]) assert.ok(started.tools.includes(tool), tool);
	for (const tool of ["memory_propose", "history_search_sessions"]) assert.ok(!started.tools.includes(tool), tool);
	await tool("ask_question", { questions: [{ question: "Offline?", options: [{ label: "Yes" }, { label: "No" }] }] });
	const diagnosis = await tool("pi_diagnostics", { names: ["/history", "context_search", "/metrics", "memory_propose", "/prefs"] });
	assert.match(diagnosis, /\/history: registered \(extension\)/);
	assert.match(diagnosis, /context_search: registered, active/);
	assert.match(diagnosis, /\/metrics: registered \(extension\)/);
	assert.match(diagnosis, /memory_propose: registered, inactive/);
	assert.match(diagnosis, /\/prefs: registered \(extension\)/);
	console.log("Real Pi: Doctor distinguishes registered and active capabilities without enabling tools.");
	assert.ok(started.tools.includes("context_compact"));
	assert.ok(!started.tools.includes("context_usage") && !started.tools.includes("context_checkpoint"));
	const overview = events.length;
	await rpc({ type: "prompt", message: "/context text" });
	await until(() => events.slice(overview).some(e => e.type === "extension_ui_request" &&
		e.method === "notify" && /Pi context/.test(e.message) && /Window.*128,?000/.test(e.message)), "context report");
	console.log("Real Pi: context report available to the user without model budget or checkpoint tools.");
	// RPC can replace an editor but cannot read its current draft.
	const planCursor = events.length;
	const beforePlan = await rpc({ type: "get_messages" });
	await rpc({ type: "prompt", message: "/plan Inspect the fixture" });
	await rpc({ type: "prompt", message: "/plan off" });
	const planUi = events.slice(planCursor).filter(e => e.type === "extension_ui_request");
	assert.ok(planUi.some(e => e.method === "notify" && /Plan mode on/.test(e.message)));
	assert.ok(!planUi.some(e => e.method === "set_editor_text"));
	assert.deepEqual(await rpc({ type: "get_messages" }), beforePlan);
	console.log("Real Pi: Plan left the RPC draft and conversation untouched.");

	const beforeSide = await rpc({ type: "get_messages" });
	const cursor = events.length;
	await rpc({ type: "prompt", message: "/btw What just happened?" });
	await until(() => events.slice(cursor).some(e => e.type === "extension_ui_request" &&
		e.method === "notify" && e.message === "Done (host/one)"), "BTW reply");
	assert.deepEqual(await rpc({ type: "get_messages" }), beforeSide);
	console.log("Real Pi: BTW returned a side answer without changing the parent messages.");

	await tool("define_subagent", { name: "observer", description: "Read only.", system_prompt: "Observe." });
	const from = trace().length;
	await tool("invoke_subagent", { type_name: "observer", role: "Observer", prompt: "check-message" });
	const activity = trace().slice(from);
	assert.ok(activity.some(t => t.event === "reports-ready" && t.ready), "reports arrived while the tool was active");
	const requests = activity.filter(t => t.kind === "host" && t.event === "model");
	assert.equal(requests.length, 2, "one tool call plus one answer, no queued follow-up requests");
	assert.ok(requests[1].reports, "the very next model request sees both worker reports");
	console.log("Real Pi: in-flight worker messages joined the next request without extra turns.");
	const sub = await until(() => trace().find(t => t.kind === "subagent" && t.event === "model"), "subagent model");
	assert.equal(sub.model, "two", "worker model differs from host");
	assert.equal(sub.thinking, "low", "worker effort differs from host");
	assert.ok(sub.offered.includes("send_message"));
	assert.ok(sub.id);
	assert.ok(!sub.offered.some(t => ["write", "edit", "bash", "swarm", "invoke_subagent", "ask_question", "pi_diagnostics"].includes(t)));
	const sent = await until(() => trace().find(t => t.kind === "subagent" && t.tool === "send_message"), "worker to parent");
	assert.ok(!sent.failed, sent.text);
	await tool("manage_subagents", { action: "wait", timeout_ms: 10000 });
	await tool("send_message", { recipient: sub.id, message: "next assignment" });
	await tool("manage_subagents", { action: "wait", timeout_ms: 10000 });
	assert.ok(trace().filter(t => t.event === "model" && t.pid === sub.pid).length >= 3, "reused worker");
	await tool("manage_subagents", { action: "kill_all" });
	await until(() => !alive(sub.pid), "subagent exit");
	console.log("Real Pi: question fallback, child permissions, bidirectional messaging, reuse and kill passed.");

	await tool("define_subagent", { name: "lead", description: "Coordinates readers.", system_prompt: "Delegate.",
		enable_subagent_tools: true });
	await tool("invoke_subagent", { type_name: "lead", role: "Lead", model: "inherit", prompt: "check-nesting", workspace: "branch", fork: true });
	const nested = await until(() => trace().find(t => t.kind === "subagent" && t.tool === "invoke_subagent"), "nested delegation");
	assert.ok(!nested.failed, nested.text);
	await until(() => trace().filter(t => t.kind === "subagent" && t.event === "start").length >= 3, "grandchild");
	const workers = trace().filter(t => t.event === "start" && t.kind === "subagent" && t.pid !== sub.pid);
	assert.equal(workers.length, 2);
	await until(() => workers.every(w => trace().some(t => t.pid === w.pid && t.model === "one" && t.thinking === "high")), "explicit inherit for descendants");
	assert.ok(workers.every(w => w.cwd.startsWith(env.PI_WORKTREE_ROOT) && w.cwd === workers[0].cwd));
	await tool("manage_subagents", { action: "kill_all" });
	await until(() => workers.every(w => !alive(w.pid)), "recursive stop");
	assert.ok(!existsSync(workers[0].cwd));
	console.log("Real Pi: session fork, nested delegation, worktree release and recursive stop passed.");

	const originalCwd = join(dir, "original-project");
	mkdirSync(originalCwd);
	const savedDir = join(agent, "sessions", "--original-project--");
	mkdirSync(savedDir, { recursive: true });
	const source = join(savedDir, "2026-01-01T00-00-00-000Z_saved-fixture.jsonl");
	const original = [
		{ type: "session", id: "saved-fixture", version: 3, cwd: originalCwd },
		{ type: "thinking_level_change", id: "1", parentId: null, thinkingLevel: "medium" },
		{ type: "message", id: "2", parentId: "1", message: { role: "user", content: "saved-only-marker", timestamp: 0 } },
		{ type: "message", id: "3", parentId: "2", message: (await rpc({ type: "get_messages" })).messages.find(m => m.role === "assistant" && m.stopReason === "stop") },
	].map(e => JSON.stringify({ timestamp: new Date().toISOString(), ...e }) + "\n").join("");
	writeFileSync(source, original);
	async function confirmedFork(name, args) {
		const cursor = events.length;
		const approval = until(() => events.slice(cursor).find(e => e.type === "extension_ui_request" && e.method === "confirm" && e.message.includes(source)), "saved session consent")
			.then(e => {
				assert.ok(e.message.includes(`fixture/one → ${args.model ?? "fixture/one"} · thinking: medium → ${args.thinking ?? "medium"}`));
				host.stdin.write(JSON.stringify({ type: "extension_ui_response", id: e.id, confirmed: true }) + "\n");
			});
		const [result] = await Promise.all([tool(name, args), approval]);
		return JSON.parse(result);
	}
	const launch = await confirmedFork("invoke_subagent", { type_name: "observer", role: "Saved", prompt: "first-fork-task", session: "saved-fi" });
	const { started: [copy] } = launch;
	assert.equal(copy.forked_from, "saved-fixture");
	assert.equal(copy.cwd, originalCwd);
	assert.equal(dirname(copy.session_file), join(agent, "worker-sessions"));
	await tool("manage_subagents", { action: "wait", timeout_ms: 10000 });
	const first = trace().find(t => t.id === copy.id && t.event === "model");
	assert.ok(first.saved && first.model === "one" && first.thinking === "medium");
	assert.ok(first.offered.includes("read") && !first.offered.includes("bash"));
	assert.equal(trace().find(t => t.id === copy.id && t.event === "start").cwd, originalCwd);
	process.kill(first.pid, "SIGKILL");
	await until(() => !alive(first.pid), "saved worker exit");
	await tool("send_message", { recipient: copy.id, message: "second-fork-task" });
	await tool("manage_subagents", { action: "wait", timeout_ms: 10000 });
	const resumed = trace().find(t => t.id === copy.id && t.event === "model" && t.pid !== first.pid);
	assert.ok(resumed.saved && resumed.priorTask && resumed.thinking === "medium" && resumed.model === "one");
	await tool("manage_subagents", { action: "kill_all" });
	assert.equal(readFileSync(source, "utf8"), original);
	const privateContents = readFileSync(copy.session_file, "utf8");
	assert.match(privateContents, /second-fork-task/);
	const privateHeader = JSON.parse(privateContents.split("\n", 1)[0]);
	assert.equal(privateHeader.parentSession, source);
	assert.notEqual(privateHeader.id, "saved-fixture");
	console.log("Real Pi: confirmed saved-session fork restored history, cwd, model, effort and worker tools; crash recovery continued only the copy.");
	const { started: [override] } = await confirmedFork("invoke_subagent", { type_name: "observer", role: "Override", prompt: "Check the same project.",
		session: source, model: "fixture/two", thinking: "off" });
	await tool("manage_subagents", { action: "wait", timeout_ms: 10000 });
	const changed = trace().find(t => t.id === override.id && t.event === "model");
	assert.ok(changed.saved && changed.model === "two" && changed.thinking === "off" && !changed.offered.includes("bash"));
	assert.equal(override.cwd, originalCwd);
	await tool("manage_subagents", { action: "kill_all" });
	console.log("Real Pi: confirmed model and effort overrides retained saved history, project and profile.");

	assert.match(await tool("context_search", { query: "Offline?" }), /Offline\?/);
	assert.match(await tool("task_write", { add: [{ name: "Check package" }] }), /Check package/);
	await tool("swarm", { action: "add", name: "reader", brief: "check-board", share_tasks: ["Check package"] });
	const member = await until(() => trace().find(t => t.kind === "swarm" && t.event === "model"), "swarm worker");
	assert.equal(member.model, "two", "same worker default for a swarm");
	assert.equal(member.thinking, "low", "same worker effort for a swarm");
	assert.ok(member.offered.includes("post_message") && !member.offered.includes("invoke_subagent"));
	const posted = await until(() => trace().find(t => t.kind === "swarm" && t.tool === "post_message"), "worker to board");
	assert.ok(!posted.failed, posted.text);
	const settled = JSON.parse(await tool("swarm_wait", { timeout_ms: 10000 }));
	const summary = settled.workers.find(w => w.name === "reader");
	assert.match(summary.result, /^Checks passed/);
	assert.ok(summary.result.length <= 96);
	const report = JSON.parse(await tool("read_board", { id: summary.report }));
	assert.equal(report.messages.length, 1);
	assert.match(report.messages[0].message, /End of retained report\.$/);
	console.log("Real Pi: short Swarm preview and exact retained report retrieval passed.");
	const board = JSON.parse(await tool("read_board", { since: 0, limit: 1 }));
	const ping = board.messages.find(m => m.message.includes("shared ping"));
	assert.ok(ping);
	assert.deepEqual(JSON.parse(await tool("read_board", { id: ping.id })).messages, [ping]);
	assert.ok(trace().some(t => t.event === "result" && t.tool === "swarm" && t.text.includes("@reader") && t.text.includes("completed")));
	assert.doesNotMatch(await tool("task_list", {}), /Check package/);
	assert.ok(!member.offered.some(t => ["task_write", "task_list", "job_start", "job_status", "job_stop", "context_search", "context_usage", "context_checkpoint", "context_compact"].includes(t)));
	console.log("Real Pi: active-branch recall and restricted worker claim/completion passed.");
	await tool("swarm", { action: "model", name: "reader", model: "fixture/one" });
	await tool("post_message", { message: "@reader respond again" });
	await until(() => trace().filter(t => t.event === "model" && t.pid === member.pid).length >= 3, "mention wakes same worker");
	await tool("swarm_wait", { timeout_ms: 10000 });
	assert.ok(trace().some(t => t.pid === member.pid && t.model === "one"), "switched idle worker model");
	assert.equal(JSON.parse(readFileSync(join(agent, "settings.json"), "utf8")).defaultModel, "one");
	await tool("swarm", { action: "channel", op: "create", channel: "review" });
	const receipt = JSON.parse(await tool("swarm", { action: "close", summary: "Review complete" }));
	assert.equal(receipt.summary, "Review complete");
	await until(() => !alive(member.pid), "swarm exit");
	const empty = JSON.parse(await tool("read_board", {}));
	assert.deepEqual(empty.messages, []);
	assert.equal(empty.latest, 0);
	const team = JSON.parse(await tool("swarm", { action: "status" }));
	assert.deepEqual(team.workers, []);
	assert.deepEqual(team.channels, [{ channel: "general", archived: false }]);
	console.log("Real Pi: worker post, board read, idle model change, mention wake and close passed.");
	const { workers: [astra] } = await confirmedFork("swarm", { action: "add", name: "astra", brief: "first-fork-task", session: source, model: "fixture/two", thinking: "minimal", speed: "standard" });
	assert.equal(astra.name, "astra");
	assert.equal(astra.speed, "standard");
	assert.equal(astra.forked_from, "saved-fixture");
	assert.equal(astra.cwd, originalCwd);
	assert.equal(dirname(astra.session_file), join(agent, "worker-sessions"));
	assert.notEqual(astra.session_file, copy.session_file);
	await tool("swarm_wait", { name: "astra", timeout_ms: 10000 });
	await tool("post_message", { message: "@astra second-swarm-task" });
	await tool("swarm_wait", { name: "astra", timeout_ms: 10000 });
	const calls = trace().filter(t => t.id === "astra" && t.event === "model");
	assert.equal(calls.length, 2);
	assert.ok(calls.every(t => t.saved && t.model === "two" && t.thinking === "minimal" && t.offered.includes("post_message")));
	assert.ok(!calls[0].priorTask && calls[1].priorTask && calls[1].pid === calls[0].pid);
	await tool("swarm", { action: "close" });
	assert.equal(readFileSync(source, "utf8"), original);
	assert.match(readFileSync(astra.session_file, "utf8"), /second-swarm-task/);
	assert.doesNotMatch(readFileSync(copy.session_file, "utf8"), /second-swarm-task/);
	console.log("Real Pi: Swarm forked the same source independently and an @mention continued only the named copy.");
	// A native checkpoint on another route cannot be converted in an RPC
	// child. Pi reports 'handled'; the host must not announce an empty success.
	const checkpoint = { type: "compaction", id: "4", parentId: "3", timestamp: new Date().toISOString(),
		tokensBefore: 100, firstKeptEntryId: "2", fromHook: true, summary: "Native Codex checkpoint · fixture",
		details: { nativeCompact: { version: 1, provider: "openai-codex", model: "gpt-fixture",
			item: { type: "compaction", encrypted_content: "opaque-fixture" } } } };
	const incompatible = original + JSON.stringify(checkpoint) + "\n";
	writeFileSync(source, incompatible);
	const { workers: [refused] } = await confirmedFork("swarm", { action: "add", name: "incompatible", brief: "Do not run", session: source });
	assert.match(refused.error, /Codex checkpoint/);
	assert.ok(!trace().some(t => t.id === "incompatible" && t.event === "model"));
	assert.equal(readFileSync(source, "utf8"), incompatible);
	await tool("swarm", { action: "close" });
	console.log("Real Pi: explicit checkpoint refusal is an error, not a handled success.");
	const { workers: [denied] } = JSON.parse(await tool("swarm", { action: "add", name: "denied", brief: "Unavailable tier",
		model: "fixture/one", speed: "ultrafast" }));
	assert.match(denied.error, /ultrafast is unavailable/);
	assert.ok(!trace().some(t => t.id === "denied" && t.event === "model"));
	await tool("swarm", { action: "close" });
	assert.ok(!existsSync(join(agent, "speed.json")));
	console.log("Real Pi: refused acceleration on a provider without worker speed support before prompting.");
	// Exercise the real child process twice against the same requirement.
	// Only the fixture owner changes the input, never the verifier.
	const evidence = join(cwd, "observed.txt");
	const probe = "Verify the observed port is 2048. check-verifier";
	writeFileSync(evidence, "port=1024");
	const { started: [verifier] } = JSON.parse(await tool("invoke_subagent",
		{ type_name: "verifier", role: "Acceptance", prompt: probe }));
	const check = async expected => {
		await tool("manage_subagents", { action: "wait", conversation_ids: [verifier.id], timeout_ms: 10000 });
		const data = trace().filter(t => t.id === verifier.id);
		const calls = data.filter(t => t.event === "model");
		assert.ok(calls.length >= 2 && calls.every(c => c.offered.includes("read") &&
			!c.offered.some(name => ["bash", "edit", "write", "powershell", "invoke_subagent", "codemode"].includes(name))));
		assert.equal(data.findLast(t => t.event === "check")?.verdict, expected);
	};
	await check("mismatch");
	assert.equal(readFileSync(evidence, "utf8"), "port=1024");
	writeFileSync(evidence, "port=2048");
	await tool("send_message", { recipient: verifier.id, message: probe });
	await check("pass");
	await tool("manage_subagents", { action: "kill_all" });
	console.log("Real Pi: read-only verifier compared the same requirement before and after the fix.");
	assert.deepEqual(events.filter(e => e.type === "extension_error"), []);
	failed = false;
} finally {
	host.stdin.end();
	const timer = setTimeout(() => host.kill("SIGKILL"), 12000);
	const [code] = await exited;
	clearTimeout(timer);
	if (failed || code !== 0) {
		console.error(errors, trace().slice(-9).map(({ event, kind, tool, call, failed, text }) => ({ event, kind, tool, call, failed, text })),
			events.filter(e => e.type === "extension_error").slice(-3));
	}
	rmSync(dir, { force: true, recursive: true });
	if (!failed) assert.equal(code, 0);
}
