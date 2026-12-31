import assert from "node:assert/strict";
import { test } from "node:test";
import {
	blockReason, createHostPolicy, evaluatePermission, makeRule, parseCommand, parseProjectFile,
	serializeProjectFile,
} from "../src/policy.ts";

test("old restrictions survive renames and consolidation without rewriting stored rules", () => {
	const policy = createHostPolicy();
	for (const [current, old] of [["job_start", "monitor_start"], ["job_stop", "monitor_stop"],
		["job_status", "monitor_read"], ["task_write", "task_update"], ["task_list", "task_get"]]) {
		policy.add("project", old, "deny");
		policy.add("project", current, "allow");
		assert.equal(policy.evaluate(current).action, "deny");
		assert.equal(evaluatePermission({ project: policy.rules("project") }, current).rule?.tool, old);
		policy.add("session", current, "ask");
		assert.equal(policy.evaluate(current).action, "ask");
	}
});

test("a legacy list grant cannot authorize a project-denied log read", () => {
	const policy = createHostPolicy();
	policy.add("project", "monitor_read", "deny");
	policy.add("session", "monitor_list", "allow");
	assert.equal(policy.evaluate("job_status").action, "deny");
});

test("exact tool rules match without patterns, default allow and explain the matched rule", () => {
	const policy = createHostPolicy();
	const plain = policy.evaluate("bash");
	assert.equal(plain.action, "allow");
	assert.equal(plain.rule, undefined);
	assert.match(plain.reason, /No permission rule matched tool "bash"\./);

	const rule = policy.add("session", "bash", "deny", "dangerous shell");
	const hit = policy.evaluate("bash");
	assert.equal(hit.action, "deny");
	assert.equal(hit.rule, rule);
	assert.equal(hit.reason, 'Matched deny rule for tool "bash" (session scope): dangerous shell.');
	assert.equal(policy.evaluate("Bash").rule, undefined);
	assert.equal(policy.evaluate("bash*").rule, undefined);
	assert.equal(policy.remove("session", "bash"), true);
	assert.equal(policy.remove("session", "bash"), false);
	assert.equal(policy.evaluate("bash").rule, undefined);

	assert.throws(() => policy.add("session", "bash*", "deny"), /exact name/);
	assert.throws(() => policy.add("session", "two words", "deny"), /exact name/);
	assert.throws(() => policy.add("session", "bash", "permit" as never), /Action must be/);
	assert.throws(() => policy.add("session", "bash", "allow", "x".repeat(201)), /at most 200/);
	assert.throws(() => policy.add("session", "bash", "allow", "line\nbreak"), /one line/);
	assert.throws(() => policy.add("session", "bash", "allow", "\u202e"), /one line/);
});

test("reason validation rejects all bidi controls and Unicode line separators", () => {
	for (const bad of ["\u061c", "left\u200fright", "right\u200eleft", "x\u2028y", "x\u2029y"]) {
		const policy = createHostPolicy();
		assert.throws(() => policy.add("session", "bash", "deny", bad), /one line without control characters/, JSON.stringify(bad));
		assert.throws(() => parseProjectFile({ version: 1, rules: [{ tool: "bash", action: "deny", reason: bad }] }), /one line without control characters/);
	}
});

test("session rules override project rules and host policy snapshots stay isolated", () => {
	const project = parseProjectFile({
		version: 1,
		rules: [
			{ tool: "bash", action: "deny", reason: "project shell" },
			{ tool: "write", action: "ask" },
		],
	});
	assert.deepEqual(project.map(rule => rule.scope), ["project", "project"]);
	assert.deepEqual(serializeProjectFile(project), {
		version: 1,
		rules: [
			{ tool: "bash", action: "deny", reason: "project shell" },
			{ tool: "write", action: "ask" },
		],
	});

	const policy = createHostPolicy({ project });
	assert.equal(policy.evaluate("bash").rule?.scope, "project");
	assert.equal(policy.evaluate("bash").action, "deny");
	policy.add("session", "bash", "allow", "one session");
	const overridden = policy.evaluate("bash");
	assert.equal(overridden.action, "allow");
	assert.equal(overridden.rule?.scope, "session");
	assert.equal(policy.evaluate("write").action, "ask");

	const snapshot = evaluatePermission({ session: policy.rules("session"), project: policy.rules("project") }, "bash");
	assert.equal(snapshot.action, "allow");
	assert.equal(snapshot.rule?.reason, "one session");
	assert.equal(evaluatePermission({ project }, "bash").action, "deny");

	policy.remove("session", "bash");
	assert.equal(policy.evaluate("bash").action, "deny");
	const rules = policy.rules();
	rules.pop();
	assert.equal(policy.rules().length, 2);

	const atomic = createHostPolicy();
	atomic.add("session", "bash", "deny", "keep");
	assert.throws(() => atomic.replace("session", [
		makeRule("session", "bash", "deny"),
		makeRule("session", "bash", "allow"),
	]), /Duplicate/);
	assert.equal(atomic.evaluate("bash").action, "deny");
});

test("project files are strictly validated", () => {
	assert.deepEqual(parseProjectFile(undefined), []);
	const bad: unknown[] = [
		null, [], "x", { version: 2, rules: [] }, { version: 1 }, { version: 1, rules: {} },
		{ version: 1, rules: [{ tool: "bash", action: "deny", scope: "project" }] },
		{ version: 1, rules: [{ tool: "bash", action: "deny" }, { tool: "bash", action: "ask" }] },
		{ version: 1, rules: [{ tool: "bash*", action: "deny" }] },
		{ version: 1, rules: [{ tool: "bash", action: "permit" }] },
		{ version: 1, rules: [{ tool: "bash", action: "deny", reason: "a\nb" }] },
		{ version: 1, rules: [{ tool: "bash", action: "deny", extra: 1 }] },
		{ version: 1, rules: [], extra: true },
		{ version: 1, rules: Array.from({ length: 101 }, (_, i) => ({ tool: `tool${i}`, action: "deny" })) },
	];
	for (const value of bad) assert.throws(() => parseProjectFile(value));
});

test("command parsing and block reasons cover scopes, reasons and failures", () => {
	assert.deepEqual(parseCommand(""), { kind: "list" });
	assert.deepEqual(parseCommand(" list "), { kind: "list" });
	assert.deepEqual(parseCommand("help"), { kind: "help" });
	assert.deepEqual(parseCommand("add ask bash"), { kind: "add", action: "ask", tool: "bash", scope: "session" });
	assert.deepEqual(parseCommand("add deny write project no writes"), {
		kind: "add", action: "deny", tool: "write", scope: "project", reason: "no writes",
	});
	assert.deepEqual(parseCommand("add allow read session audit only"), {
		kind: "add", action: "allow", tool: "read", scope: "session", reason: "audit only",
	});
	assert.deepEqual(parseCommand("add deny bash careful here"), {
		kind: "add", action: "deny", tool: "bash", scope: "session", reason: "careful here",
	});
	assert.deepEqual(parseCommand("remove bash"), { kind: "remove", tool: "bash", scope: "session" });
	assert.deepEqual(parseCommand("rm bash project"), { kind: "remove", tool: "bash", scope: "project" });

	for (const args of ["add permit bash", "add deny bash*", "remove bash global", "remove bash session extra", "list extra", "nope"]) {
		assert.throws(() => parseCommand(args));
	}

	const deny = evaluatePermission({ session: [makeRule("session", "bash", "deny", "why")] }, "bash");
	assert.equal(blockReason(deny, "deny"), 'Blocked by permissions: Matched deny rule for tool "bash" (session scope): why.');
	const ask = evaluatePermission({ session: [makeRule("session", "write", "ask", "confirm")] }, "write");
	assert.match(blockReason(ask, "unavailable"), /interactive approval is unavailable in this noninteractive session\. Matched ask rule for tool "write" \(session scope\): confirm\./);
	assert.match(blockReason(ask, "declined"), /approval was declined\. Matched ask rule/);
	assert.match(blockReason(ask, "stale"), /session changed while approval was pending/);
	assert.match(blockReason(ask, "aborted"), /approval was cancelled/);
	assert.match(blockReason(ask, "broken-project", ".pi/permissions.json: bad json"), /project rules could not be loaded \(\.pi\/permissions\.json: bad json\)/);
});
