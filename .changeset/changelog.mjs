import standard from "@changesets/cli/changelog";

export default {
	...standard,
	// A shared dependency can have several changesets in one release. Keep
	// their commit references on one heading, not a series of empty bullets.
	getDependencyReleaseLine(changesets, dependencies) {
		if (!dependencies.length) return "";
		const refs = [...new Set(changesets.map(c => c.commit?.slice(0, 7)).filter(Boolean))];
		const heading = "- Updated dependencies" + (refs.length ? ` [${refs.join(", ")}]` : "");
		return [heading, ...dependencies.map(d => `  - ${d.name}@${d.newVersion}`)].join("\n");
	},
};
