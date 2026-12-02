import {
  array, compareId, identifier, integer, invalid, limits, readBudget,
  readClip, readRelease, record,
} from "../frames/contracts.js";
import type { RawClip, ReleaseInput, ScreenBudget } from "../frames/contracts.js";

type Bounds = [number, number];

export interface PositiveExpectation {
  kind: "candidate";
  referenceId: string;
  minHits: number;
  queryStartMs: Bounds;
  queryEndMs: Bounds;
  referenceStartMs: Bounds;
  referenceEndMs: Bounds;
}

export interface NegativeExpectation {
  kind: "excluded";
  referenceId: string;
}

export type Expectation = PositiveExpectation | NegativeExpectation;

export interface Probe {
  probeId: string;
  segment: string;
  budget: ScreenBudget;
  query: RawClip;
  expectations: Expectation[];
}

export interface TrialInput {
  release: ReleaseInput;
  probes: Probe[];
}

const maxTrialSeedComparisons = 2_000_000;
const maxTrialAlignmentCells = 4_000_000;

function range(value: unknown, field: string): Bounds {
  const values = array(value, field, 2, 2);
  const minimum = integer(values[0], field + "[0]", 0, 86_400_000);
  const maximum = integer(values[1], field + "[1]", minimum, 86_400_000);
  return [minimum, maximum];
}

function expectation(value: unknown, field: string): Expectation {
  const e = record(value, field, [
    "kind", "referenceId", "minHits", "queryStartMs", "queryEndMs",
    "referenceStartMs", "referenceEndMs",
  ]);
  const referenceId = identifier(e.referenceId, field + ".referenceId");
  if (e.kind === "excluded") {
    record(value, field, ["kind", "referenceId"]);
    return { kind: "excluded", referenceId };
  }
  if (e.kind !== "candidate") {
    invalid(field + ".kind", "期望类型必须为 candidate 或 excluded");
  }
  const queryStartMs = range(e.queryStartMs, field + ".queryStartMs");
  const queryEndMs = range(e.queryEndMs, field + ".queryEndMs");
  const referenceStartMs = range(e.referenceStartMs, field + ".referenceStartMs");
  const referenceEndMs = range(e.referenceEndMs, field + ".referenceEndMs");
  if (queryStartMs[0] > queryEndMs[1] || referenceStartMs[0] > referenceEndMs[1]) {
    invalid(field, "起点与终点允许范围不能使区间倒序");
  }
  return {
    kind: "candidate", referenceId,
    minHits: integer(e.minHits, field + ".minHits", 2, limits.clipFrames),
    queryStartMs, queryEndMs, referenceStartMs, referenceEndMs,
  };
}

function readProbe(
  value: unknown,
  index: number,
  references: ReadonlyMap<string, string>,
): Probe {
  const field = `probes[${index}]`;
  const p = record(value, field, ["probeId", "segment", "budget", "query", "expectations"]);
  const segment = identifier(p.segment, field + ".segment");
  const seen = new Set<string>();
  const expectations = array(p.expectations, field + ".expectations", 1, limits.items)
    .map((value, i) => {
      const position = `${field}.expectations[${i}]`;
      const item = expectation(value, position);
      if (references.get(item.referenceId) !== segment) {
        invalid(position + ".referenceId", "期望针对的资料片必须存在于本用例分区");
      }
      if (seen.has(item.referenceId)) {
        invalid(position + ".referenceId", "同一参考片不可声明多份期望");
      }
      seen.add(item.referenceId);
      return item;
    });
  return {
    probeId: identifier(p.probeId, field + ".probeId"),
    segment,
    budget: readBudget(p.budget),
    query: readClip(p.query, field + ".query"),
    expectations: expectations.sort((a, b) => compareId(a.referenceId, b.referenceId)),
  };
}

function verifySuite(probes: Probe[], release: ReleaseInput): void {
  const probeIds = new Set<string>();
  const positive = new Set<string>();
  const negative = new Set<string>();
  let comparisons = 0;
  let cells = 0;
  for (const probe of probes) {
    if (probeIds.has(probe.probeId)) {
      invalid("probes", "同一试算中用例标识不可重复");
    }
    probeIds.add(probe.probeId);
    comparisons += probe.budget.seedComparisons;
    cells += probe.budget.alignmentCells;
    for (const expected of probe.expectations) {
      (expected.kind === "candidate" ? positive : negative).add(probe.segment);
    }
  }
  if (comparisons > maxTrialSeedComparisons || cells > maxTrialAlignmentCells) {
    invalid("probes", "用例预算合计超出试算上限");
  }
  for (const segment of new Set(release.references.map((item) => item.segment))) {
    if (!positive.has(segment) || !negative.has(segment)) {
      invalid("probes", `分区 ${segment} 需同时覆盖候选区间与负例`);
    }
  }
}

export function readTrial(value: unknown): TrialInput {
  const data = record(value, "trial", ["release", "probes"]);
  const release = readRelease(data.release);
  if (Buffer.byteLength(JSON.stringify(release)) > limits.releaseBytes) {
    invalid("release", "候选发布资料超过发布入口字节限制");
  }
  const references = new Map(release.references.map((item) => [item.referenceId, item.segment]));
  const probes = array(data.probes, "probes", 1, limits.probes)
    .map((value, index) => readProbe(value, index, references));
  verifySuite(probes, release);
  return {
    release,
    probes: probes.sort((a, b) => compareId(a.probeId, b.probeId)),
  };
}
