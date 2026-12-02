import { compareId, invalid } from "../frames/contracts.js";
import { digest } from "./database.js";
import type { ReleaseInput } from "../frames/contracts.js";
import type { Catalog } from "../matching/shortlist.js";

export interface ReferenceSummary {
  referenceId: string;
  segment: string;
  frames: number;
  usableFrames: number;
  seedBlocks: number;
  firstMs: number;
  lastMs: number;
  usableFirstMs: number;
  usableLastMs: number;
  inputDigest: string;
}

export interface Inventory {
  revision: number;
  items: ReferenceSummary[];
  nextAfter: string | null;
}

function entry(reference: Catalog["references"][number], input: ReleaseInput["references"][number]): ReferenceSummary {
  const { timeline } = reference;
  const first = timeline.eligible.indexOf(1);
  const last = timeline.eligible.lastIndexOf(1);
  return {
    referenceId: reference.referenceId,
    segment: reference.segment,
    frames: timeline.length,
    usableFrames: timeline.usable,
    seedBlocks: timeline.blocks.length,
    firstMs: timeline.times[0],
    lastMs: timeline.times[timeline.length - 1],
    usableFirstMs: timeline.times[first],
    usableLastMs: timeline.times[last],
    inputDigest: digest(input),
  };
}

export function inventory(
  revision: number,
  manifest: ReleaseInput,
  catalog: Catalog,
  segment: string | null,
  after: string | null,
  limit: number,
): Inventory {
  if (segment !== null && !catalog.segments.has(segment)) {
    invalid("segment", "资料版本不包含该分区");
  }
  const items: ReferenceSummary[] = [];
  let hasMore = false;
  for (const [index, reference] of catalog.references.entries()) {
    if (segment !== null && reference.segment !== segment) continue;
    if (after !== null && compareId(reference.referenceId, after) <= 0) continue;
    if (items.length === limit) {
      hasMore = true;
      break;
    }
    items.push(entry(reference, manifest.references[index]));
  }
  return {
    revision,
    items,
    nextAfter: hasMore ? items[items.length - 1].referenceId : null,
  };
}
