import { clampCosine } from "../frames/timeline.js";
import type { TrialBlock } from "../frames/timeline.js";

import { stride } from "../frames/projection.js";

export interface KernelCounters {
  comparisons: number;
  components: number;
  pruned: number;
}

export function counters(): KernelCounters {
  return { comparisons: 0, components: 0, pruned: 0 };
}

export function seedDot(
  left: TrialBlock,
  right: TrialBlock,
  incumbent: number,
  count: KernelCounters,
): number | undefined {
  let partial = 0;
  const groups = left.tail.length - 1;
  count.comparisons += 1;
  for (let group = 0; group < groups; group += 1) {
    const first = group * stride;
    const end = Math.min(first + stride, left.vector.length);
    for (let index = first; index < end; index += 1) {
      partial += left.vector[index] * right.vector[index];
    }
    count.components += end - first;
    if (end < left.vector.length) {
      // 余弦上界用 Cauchy–Schwarz。留出比 128 次浮点乘加误差更大的余量。
      const upper = partial + left.tail[group + 1] * right.tail[group + 1] + 1e-12;
      if (upper < incumbent) {
        count.pruned += 1;
        return undefined;
      }
    }
  }
  return clampCosine(partial);
}
