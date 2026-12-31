import assert from "node:assert/strict";
import { test } from "node:test";
import { createHostPolicy, evaluatePermission } from "../src/policy.ts";

test("capability checks are identical for snapshots and live rules and compose with legacy restrictions", () => {
	const policy = createHostPolicy();
	for (const [capability, names] of [
		["shell.execute", ["bash", "powershell", "job_start"]],
		["filesystem.read", ["read", "ls", "grep", "find", "workspace__read", "workspace__edit", "change_summary"]],
		["filesystem.write", ["edit", "write", "workspace__edit"]],
		["worker.spawn", ["invoke_subagent", "swarm"]],
	] as const) {
		policy.add("project", capability, "deny");
		for (const name of names) {
			policy.add("session", name, "allow");
			const input = { action: "add" };
			assert.equal(policy.evaluate(name, input).action, "deny");
			assert.equal(evaluatePermission({ session: policy.rules("session"), project: policy.rules("project") }, name, input).action, "deny");
		}
		assert.equal(policy.evaluate("swarm", { action: "status" }).action, "allow");
		policy.replace("project", []);
	}
});
