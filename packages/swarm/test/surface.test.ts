import assert from "node:assert/strict";
import { test } from "node:test";
import { agent } from "../../../test-utils/agent.ts";
import swarm from "../src/index.ts";
import subagents from "../../subagent/src/index.ts";
import history from "../../history/src/index.ts";
import doctor from "../../doctor/src/index.ts";
import activity from "../../activity/src/index.ts";
import goal from "../../goal/src/index.ts";

test("the script surface keeps IPC tools callable only while selected and restores direct access without Codemode", async t => {
	const h = await agent(t, [swarm, subagents, history, doctor, activity, goal]);
	const secondary = ["invoke_subagent", "manage_subagents", "send_message", "define_subagent", "swarm",
		"read_board", "post_message", "swarm_wait", "activity_list", "pi_diagnostics", "goal_report"];
	await h.session.prompt("direct");
	for (const name of secondary) assert.ok(h.declared().includes(name), name);
	h.codemode();
	const list = await h.script(`
		const docs = await api("workers")
		const team = await tools.swarm({action:"status"})
		const privateTeam = await tools.manage_subagents({action:"list"})
		const history = await tools.context_stats({})
		const diagnostics = await tools.pi_diagnostics({})
		return [docs.includes("invoke_subagent"), team.workers.length, privateTeam.children.length,
			typeof history.messages, Array.isArray(diagnostics.missing)].join(":")
	`);
	assert.match(list.text, /true:0:0:number:true/);
	assert.ok(h.declared().includes("context_stats"), "Plan readers stay direct in both modes");
	for (const name of secondary) {
		assert.ok(!h.declared().includes(name), name);
		assert.ok(h.session.getActiveToolNames().includes(name), name);
	}
	const hint = h.scriptTools();
	assert.match(hint ?? "", /invoke_subagent/);
	await h.session.prompt("another prompt");
	assert.equal(h.scriptTools(), hint);
	const active = h.session.getActiveToolNames();
	h.session.setActiveToolsByName(active.filter(t => t !== "swarm"));
	const denied = await h.script('try { await tools.swarm({action:"status"}); return "reachable" } catch { return "missing" }');
	assert.match(denied.text, /missing/);
	assert.doesNotMatch(h.scriptTools() ?? "", /\bswarm\b/);
	h.session.setActiveToolsByName(active.filter(t => t !== "codemode"));
	await h.session.prompt("direct again");
	for (const name of secondary) assert.ok(h.declared().includes(name), name);
});
