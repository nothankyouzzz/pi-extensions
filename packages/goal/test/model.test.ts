import assert from "node:assert/strict";
import { test } from "node:test";
import {
	MAX_FOLLOWUPS,
	MAX_STORED_EVIDENCE,
	activityEvent,
	applyReport,
	createGoal,
	decideAuto,
	guidance,
	onGoalInput,
	parseGoalArgs,
	statusLabel,
	statusText,
} from "../src/model.ts";

const session = "session-1";

test("parseGoalArgs separates status, clear, manual and explicit continue", () => {
	assert.deepEqual(parseGoalArgs(""), { kind: "show" });
	assert.deepEqual(parseGoalArgs(" status "), { kind: "show" });
	assert.deepEqual(parseGoalArgs("clear"), { kind: "clear" });
	assert.deepEqual(parseGoalArgs("ship v1"), { kind: "set", condition: "ship v1", auto: false });
	assert.deepEqual(parseGoalArgs("--continue  finish tests "), { kind: "set", condition: "finish tests", auto: true });
	assert.deepEqual(parseGoalArgs("--continue status"), { kind: "set", condition: "status", auto: true });
	assert.equal(parseGoalArgs("--continue").kind, "error");
	assert.equal(parseGoalArgs("--bogus x").kind, "error");
	assert.equal(parseGoalArgs("x".repeat(501)).kind, "error");
	assert.deepEqual(parseGoalArgs("\x1b[31mred\x1b[0m\nline"), { kind: "set", condition: "red line", auto: false });
	assert.equal(parseGoalArgs("x".repeat(500)).kind, "set");
});

test("goal state records evidence and requires verification or explicit blockers", () => {
	let state = createGoal("ship feature", session, false);
	assert.equal(state.phase, "running");
	assert.equal(state.auto, false);
	assert.equal(state.revision, 0);
	assert.throws(() => applyReport(state, { outcome: "progress" }), /new evidence/);
	state = applyReport(state, { outcome: "progress", evidence: ["tests pass\nall 12"] }).state;
	assert.equal(state.phase, "running");
	assert.deepEqual(state.evidence, ["tests pass all 12"]);
	assert.equal(state.revision, 1);
	assert.throws(() => applyReport(state, { outcome: "progress", evidence: ["tests pass all 12"] }), /new evidence/);
	assert.throws(() => applyReport(state, { outcome: "done", evidence: ["tests pass"] }), /human verification/);
	assert.throws(() => applyReport(state, { outcome: "done", verification: "run the app" }), /evidence/);
	assert.throws(() => applyReport(state, { outcome: "done", evidence: ["  "], verification: "check" }), /must not be blank/);
	const done = applyReport(state, { outcome: "done", evidence: ["build succeeds"], verification: "Open /health manually" });
	assert.equal(done.state.phase, "done");
	assert.equal(done.state.verification, "Open /health manually");
	assert.equal(done.state.auto, false);
	assert.throws(() => applyReport(done.state, { outcome: "progress", evidence: ["more"] }), /already closed/);

	assert.throws(() => applyReport(state, { outcome: "blocked" }), /requires a reason/);
	const blocked = applyReport(state, { outcome: "blocked", reason: "No credentials" });
	assert.equal(blocked.state.phase, "failed");
	assert.equal(blocked.state.reason, "No credentials");
	assert.throws(() => applyReport(blocked.state, { outcome: "progress", evidence: ["x"] }), /already closed/);

	assert.throws(() => applyReport(state, { outcome: "needs_confirmation" }), /requires a reason/);
	const waiting = applyReport(state, { outcome: "needs_confirmation", reason: "Confirm deployment" });
	assert.equal(waiting.state.phase, "waiting");
	assert.equal(waiting.state.reason, "Confirm deployment");

	assert.throws(() => applyReport(state, { outcome: "unknown" }), /outcome must be one of/);
	assert.throws(() => applyReport(state, { outcome: "progress", evidence: "not an array" }), /array/);
	assert.throws(() => applyReport(state, { outcome: "progress", evidence: Array(9).fill("x") }), /at most 8/);
});

test("stored evidence is bounded without losing the state", () => {
	let state = createGoal("many reports", session, true);
	for (let i = 0; i < MAX_STORED_EVIDENCE; i++) {
		state = applyReport(state, { outcome: "progress", evidence: [`item ${i}`] }).state;
	}
	assert.equal(state.evidence.length, MAX_STORED_EVIDENCE);
	assert.throws(() => applyReport(state, { outcome: "progress", evidence: ["overflow"] }), /limited to 20/);
	assert.equal(state.evidence.length, MAX_STORED_EVIDENCE);
});

test("auto follow-up waits for explicit approval to be started by the first input", () => {
	const armed = createGoal("ship it", session, true);
	assert.equal(armed.pendingStart, true);
	assert.equal(decideAuto(armed, "completed", session).action, "stop");
	assert.equal(armed.auto, true);
	const started = onGoalInput(armed);
	assert.equal(started.pendingStart, false);
	assert.equal(started.auto, true);
	const redirected = onGoalInput({ ...started, pendingStart: false });
	assert.equal(redirected.auto, false);
	assert.equal(redirected.autoOff, "user input");
	assert.equal(onGoalInput(redirected), redirected);
	assert.equal(onGoalInput(createGoal("manual", session, false)).auto, false);
});

test("auto follow-up is bounded to two continuations and checks progress", () => {
	let state = onGoalInput(createGoal("ship it", session, true));
	let decision = decideAuto(state, "completed", session);
	assert.equal(decision.action, "continue");
	assert.equal(decision.state.followups, 1);
	assert.equal(decision.state.auto, true);
	assert.match(decision.prompt, /ship it/);
	assert.match(decision.prompt, /goal_report/);
	assert.match(decision.prompt, /Do not request or assume new permissions/);
	assert.match(decision.prompt, /Stop when the user must confirm/);

	// No report after the first follow-up means no progress.
	decision = decideAuto(decision.state, "completed", session);
	assert.equal(decision.action, "stop");
	assert.equal(decision.state.auto, false);
	assert.match(decision.reason ?? "", /no progress/);
	assert.match(decision.notify ?? "", /no new progress/);

	// With new evidence each time, exactly two continuations are possible.
	state = onGoalInput(createGoal("ship it", session, true));
	decision = decideAuto(state, "completed", session);
	assert.equal(decision.action, "continue");
	state = applyReport(decision.state, { outcome: "progress", evidence: ["check 1 passed"] }).state;
	decision = decideAuto(state, "completed", session);
	assert.equal(decision.action, "continue");
	assert.equal(decision.state.followups, MAX_FOLLOWUPS);
	assert.equal(decision.state.auto, false);
	assert.match(decision.state.autoOff ?? "", /limit/);
	decision = decideAuto(decision.state, "completed", session);
	assert.equal(decision.action, "stop");
	assert.equal("prompt" in decision, false);
});

test("auto stops on manual mode, error, abort, waiting, closed goals and session change", () => {
	const manual = createGoal("manual", session, false);
	assert.equal(decideAuto(manual, "completed", session).action, "stop");
	assert.equal(manual.auto, false);

	const armed = createGoal("armed", session, true);
	assert.equal(decideAuto(armed, "completed", session).action, "stop");
	assert.equal(decideAuto(armed, "completed", session).state.auto, true);
	for (const [outcome, pattern] of [["error", /run failed/], ["aborted", /run aborted/]] as const) {
		const decision = decideAuto(armed, outcome, session);
		assert.equal(decision.action, "stop");
		assert.equal(decision.state.auto, false);
		assert.match(decision.reason ?? "", pattern);
		assert.match(decision.notify ?? "", /stopped/);
	}
	const changed = decideAuto(armed, "completed", "session-2");
	assert.equal(changed.action, "stop");
	assert.match(changed.reason ?? "", /session changed/);
	assert.equal(changed.state.auto, false);

	const started = onGoalInput(armed);
	for (const [phase, pattern] of [["waiting", /awaiting user/], ["done", /goal done/], ["failed", /goal blocked/]] as const) {
		const decision = decideAuto({ ...started, phase }, "completed", session);
		assert.equal(decision.action, "stop");
		assert.match(decision.reason ?? "", pattern);
		assert.equal(decision.state.auto, false);
	}
});

test("activity and status labels expose only bounded metadata, not goal text", () => {
	const state = applyReport(
		createGoal("secret 秘密 condition", session, false),
		{ outcome: "blocked", reason: "private reason", evidence: ["private evidence"] },
	).state;
	const activity = activityEvent(state);
	assert.equal(activity.source, "goal");
	assert.equal(activity.id, "current");
	assert.equal(activity.state, "failed");
	assert.equal(activity.label, "Goal blocked");
	assert.doesNotMatch(JSON.stringify(activity), /secret|秘密|private/);
	assert.equal(statusLabel(state), "goal blocked");
	assert.equal(statusLabel({ ...state, phase: "running", auto: true }), "goal 0/2");
	assert.equal(statusLabel({ ...state, phase: "running", auto: false }), "goal");
	assert.equal(statusLabel({ ...state, phase: "waiting" }), "goal wait");
	assert.equal(statusLabel({ ...state, phase: "done" }), "goal done");
	// The user-facing status command may show the goal they set.
	assert.match(statusText(state), /secret 秘密 condition/);
	assert.match(statusText(state), /private evidence/);
	assert.match(statusText(undefined), /No active goal/);
	const prompt = guidance(createGoal("ship secret", session, false));
	assert.match(prompt, /goal_report/);
	assert.match(prompt, /Do not request or assume new permissions/);
	assert.match(prompt, /Stop when user confirmation is needed/);
});
