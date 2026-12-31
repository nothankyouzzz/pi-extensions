import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { agent } from "../../../test-utils/agent.ts";
import permissions from "../../permissions/src/index.ts";
import workspace from "../src/index.ts";

test("QuickJS helpers are opt-in, preserve @options and don't expand the transcript", async t => {
	const h = await agent(t, [workspace]);
	await h.session.prompt("direct");
	assert.equal(h.scriptTools(), undefined);
	h.codemode();
	const ordinary = await h.script('const shell = 123;\n// @helpers\nreturn [shell, typeof fs, typeof parallel].join(":")');
	assert.match(ordinary.text, /123:undefined:undefined/);
	assert.match(h.scriptTools()!, /\/\/ @helpers/);
	const source = '// @options: {"timeout_ms":10000}\r\n// @helpers\r\n"use strict";\nreturn (await shell("printf hello")).toUpperCase()';
	const result = await h.script(source);
	assert.match(result.text, /HELLO/);
	const calls = h.session.state.messages.flatMap(m => m.role === "assistant" ? m.content.filter(p => p.type === "toolCall") : []);
	assert.equal(calls.at(-1)?.arguments.code, source);
	assert.ok(h.results.some(e => e.toolName === "bash" && e.parentToolCallId));
	const badOptions = await h.script('// @options: {"timeout_ms":0}\n// @helpers\nreturn await shell("touch unexpected")');
	assert.equal(badOptions.error, true);
	assert.equal(existsSync(join(h.cwd, "unexpected")), false);
});

test("readMany keeps order, ranges and per-file errors, including disabled tools", async t => {
	const h = await agent(t, [workspace]);
	h.codemode();
	writeFileSync(join(h.cwd, "two.txt"), "a\nb\nc\n");
	const code = `// @helpers
		const [a, missing, b, again] = await fs.readMany([
			"source.txt", "missing.txt", {path: "two.txt", offset: 2, limit: 1}, "source.txt"
		]);
		return [a.path, a.content.trim(), missing.path, missing.ok, !!missing.error,
			b.ok, b.content.startsWith("b"), again.content === a.content].join(":")`;
	const call = await h.script(code);
	assert.match(call.text, /source.txt:first:missing.txt:false:true:true:true:true/);
	h.session.setActiveToolsByName(h.session.getActiveToolNames().filter(n => n !== "read"));
	const unavailable = await h.script('// @helpers\nconst [row] = await fs.readMany(["source.txt"]); return [row.ok, !!row.error].join(":")');
	assert.match(unavailable.text, /false:true/);
	assert.doesNotMatch(h.scriptTools()!, /fs\.readMany/);
});

test("parallel leaves application records alone even when a field resembles a tool result", async t => {
	const h = await agent(t, [workspace]);
	h.codemode();
	const call = await h.script(`// @helpers
		const {stats, report} = await parallel({
			stats: () => ({exit_code: 7, count: 3}),
			report: () => ({isError: true, label: "historical"})
		});
		return [stats.ok, stats.value.count, report.ok, report.value.label].join(":")`);
	assert.match(call.text, /true:3:true:historical/);
});

test("parallel preserves names and failures including fulfilled Bash and MCP errors", async t => {
	const h = await agent(t, [workspace]);
	h.codemode();
	const call = await h.script(`// @helpers
		const rows = await parallel({
			hello: () => shell("printf hello"),
			bad: () => shell("printf problem; exit 7"),
			raw: () => tools.bash({command:"exit 2"}),
			mcp: () => ({isError:true, content:[{type:"text",text:"no"}]}),
			long: () => ({exit_code:0, truncated:true, full_output_path:"full.log"}),
			boom: () => { throw new Error("oops") },
			["__proto__"]: () => 42
		});
		const {hello,bad,raw,mcp,long,boom} = rows;
		return [hello.ok, hello.value, bad.ok, bad.value.exit_code, bad.value.output.trim(),
			raw.ok, raw.value.exit_code, mcp.ok, mcp.value.content[0].text, long.ok,
			long.error.includes("full.log"), boom.error, rows.__proto__.value].join(":")`);
	assert.match(call.text, /true:hello:false:7:problem:false:2:false:no:false:true:oops:42/);
	const failed = await h.script('// @helpers\nreturn await shell("printf oops; exit 9")');
	assert.equal(failed.error, true);
	assert.match(failed.text, /exit 9: oops/);
});

test("parallel validates before dispatch and bounds concurrent callbacks", async t => {
	const h = await agent(t, [workspace]);
	h.codemode();
	const call = await h.script(`// @helpers
		let active = 0, peak = 0, count = 0;
		const run = async () => {
			peak = Math.max(peak, ++active);
			await Promise.resolve();
			active--;
			return ++count;
		};
		try { await parallel({good:run, bad:1}) } catch {}
		const tasks = Object.fromEntries(Array.from({length:10}, (_,i) => ["t"+i, run]));
		const rows = await parallel(tasks);
		return [count, peak, Object.keys(rows).join(",")].join(":")`);
	assert.match(call.text, /10:4:t0,t1,t2,t3,t4,t5,t6,t7,t8,t9/);
});

test("helper calls still go through nested Pi permissions", async t => {
	const h = await agent(t, [workspace, permissions]);
	h.codemode();
	await h.command("permissions", "add deny read");
	await h.command("permissions", "add deny bash");
	const call = await h.script(`// @helpers
		const [file] = await fs.readMany(["source.txt"]);
		const {write} = await parallel({write: () => shell("touch unexpected")});
		return [file.ok, file.error, write.ok, write.error].join(":")`);
	assert.match(call.text, /false:.*Blocked by permissions[\s\S]*false:.*Blocked by permissions/);
	assert.doesNotMatch(call.text, /first/);
	assert.equal(existsSync(join(h.cwd, "unexpected")), false);
});
