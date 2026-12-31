/** Interpolate on a sorted copy. Reuse it for all quantiles of one sample;
 * callers keep their original ordering for charts and other aggregates. */
export function quantiles(values: readonly number[]) {
	const sorted = [...values].sort((a, b) => a - b);
	return (p: number) => {
		if (!sorted.length) return undefined;
		const position = (sorted.length - 1) * p;
		const lower = Math.floor(position);
		const upper = Math.ceil(position);
		return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
	};
}
