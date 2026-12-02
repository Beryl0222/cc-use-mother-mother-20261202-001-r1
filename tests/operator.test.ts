import assert from "node:assert/strict";
import { test } from "node:test";
import { readRelease, readScreen } from "../src/frames/contracts.js";
import { prepareTimeline, dot, similarityAt } from "../src/frames/timeline.js";
import type { Timeline } from "../src/frames/timeline.js";
import { align, applyEvidencePolicy } from "../src/matching/alignment.js";
import { tailNorms, stride } from "../src/frames/projection.js";
import { counters, seedDot } from "../src/matching/seed-kernel.js";
import { prepareCatalog, scanCatalog } from "../src/matching/shortlist.js";
import { screen } from "../src/matching/report.js";
import { axis, clip, draft, profile, request } from "./synthetic.js";

const timeline = (input: (number | null)[]) => prepareTimeline(clip(input), profile, "test");

function randomSequence(initial: number): () => number {
  let seed = initial;
  return () => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return seed / 0x1_0000_0000;
  };
}

test("大幅和次正规向量保持方向，低质量帧保留时间坐标", () => {
  const data = clip([1, 1, null, 2, 2]);
  data.frames[0].vector = [1e30, 1e30, 0, 0];
  data.frames[1].vector = [Number.MIN_VALUE, Number.MIN_VALUE, 0, 0];
  data.frames[3].quality = 0.39;
  data.frames[4].quality = profile.minQuality;
  const prepared = prepareTimeline(data, profile, "clip");
  assert.equal(prepared.usable, 3);
  assert.deepEqual(Array.from(prepared.eligible), [1, 1, 0, 0, 1]);
  assert.deepEqual(Array.from(prepared.times), [0, 100, 200, 300, 400]);
  assert.deepEqual(Array.from(prepared.matrix.slice(0, 4)), Array.from(prepared.matrix.slice(4, 8)));
  assert.ok(Math.abs(similarityAt(prepared, prepared, 0, 1) - 1) < 1e-7);
  assert.deepEqual(prepared.blocks.map(({ first, end, eligible }) => [first, end, eligible]), [[0, 2, 2]]);
});

test("维度、零向量、间隔和缺失帧分别拒绝到具体字段", () => {
  const model = clip([1, 2, 3], 0, 100, "other");
  assert.throws(() => prepareTimeline(model, profile, "clip"), { field: "clip.model" });
  const dimension = clip([1, 2, 3]);
  dimension.frames[2].vector = [1, 0];
  assert.throws(() => prepareTimeline(dimension, profile, "clip"), { field: "clip.frames[2].vector" });
  dimension.frames[2].vector = [0, 0, 0, 0];
  assert.throws(() => prepareTimeline(dimension, profile, "clip"), { field: "clip.frames[2].vector" });
  const reversed = clip([1, 2, 3]);
  reversed.frames[1].timeMs = 0;
  assert.throws(() => prepareTimeline(reversed, profile, "clip"), { field: "clip.frames[1].timeMs" });
  const missing = request();
  missing.query.frames[2].quality = 1;
  assert.throws(() => readScreen(missing), { field: "query.frames[2].quality" });
});

test("摘要不修补正负向量相消，尾部对齐移动到最后一帧", () => {
  const canceled = timeline([1, -1, 1, -1]);
  assert.equal(canceled.usable, 4);
  assert.deepEqual(canceled.blocks, []);
  const data = clip([1, 1, 1, 1, 1, 1, 1, 1]);
  const overlapping = prepareTimeline(data, { ...profile, blockFrames: 4 }, "clip");
  assert.deepEqual(overlapping.blocks.map((block) => [block.first, block.end]), [[0, 4], [2, 6], [4, 8]]);
  data.frames.pop();
  const offset = prepareTimeline(data, { ...profile, blockFrames: 4 }, "clip");
  assert.deepEqual(offset.blocks.map((block) => [block.first, block.end]), [[0, 4], [2, 6], [3, 7]]);
});

test("粗筛余弦上界确实剪去不可能获胜的后缀并保持最优分数", () => {
  const a = Float64Array.from(axis(1, 19));
  const b = Float64Array.from(axis(-1, 19));
  const block = (vector: Float64Array) => ({ first: 0, end: 2, eligible: 2, vector, tail: tailNorms(vector, stride) });
  const count = counters();
  assert.equal(seedDot(block(a), block(a), -Infinity, count), 1);
  assert.equal(seedDot(block(a), block(b), 1, count), undefined);
  assert.equal(seedDot(block(a), block(a), 1, count), 1);
  assert.deepEqual(count, { comparisons: 3, components: 19 + 8 + 19, pruned: 1 });

  const rng = randomSequence(20261202);
  for (const size of [2, 7, 8, 9, 31, 64, 127, 128]) {
    const unit = () => {
      const v = Float64Array.from({ length: size }, () => (rng() * 2 - 1) ** 3);
      const scale = Math.hypot(...v);
      return block(v.map((x) => x / scale));
    };
    let best = -Infinity;
    let exact = -Infinity;
    for (let i = 0; i < 300; i += 1) {
      const a = unit();
      const b = unit();
      const bounded = seedDot(a, b, best, count);
      const expected = dot(a.vector, b.vector, 0, 0, size);
      if (bounded === undefined) {
        assert.ok(expected < best);
      } else {
        assert.equal(bounded, expected);
        best = Math.max(best, bounded);
      }
      exact = Math.max(exact, expected);
    }
    assert.equal(best, exact);
  }
});

type LastStep = "pair" | "query" | "reference";

function exactByEnumeration(query: Timeline, reference: Timeline): number {
  let highest = 0;
  function append(i: number, j: number, prefix: number, last: LastStep): void {
    if (i < query.length && j < reference.length && query.eligible[i] && reference.eligible[j]) {
      const cosine = similarityAt(query, reference, i, j);
      const weight = Math.sqrt(query.quality[i]) * Math.sqrt(reference.quality[j]);
      const score = prefix + (cosine >= profile.hitFloor ? cosine * weight
        : -(profile.hitFloor - cosine + 0.15) * weight);
      if (score > 0) {
        highest = Math.max(highest, score);
        append(i + 1, j + 1, score, "pair");
      }
    }
    if (last !== "reference" && i < query.length) {
      const score = prefix - (last === "query" ? profile.gapExtend : profile.gapOpen);
      if (score > 0) append(i + 1, j, score, "query");
    }
    if (last !== "query" && j < reference.length) {
      const score = prefix - (last === "reference" ? profile.gapExtend : profile.gapOpen);
      if (score > 0) append(i, j + 1, score, "reference");
    }
  }
  for (let i = 0; i < query.length; i += 1) {
    for (let j = 0; j < reference.length; j += 1) append(i, j, 0, "pair");
  }
  return highest;
}

test("仿射局部路径与枚举一致，回溯给出原始时钟和两方向空档", () => {
  const rng = randomSequence(122);
  for (let example = 0; example < 200; example += 1) {
    const build = () => Array.from({ length: 2 + Math.floor(rng() * 5) }, () => {
      const value = Math.floor(rng() * 5);
      return value === 0 ? null : value;
    });
    const q = timeline(build());
    const r = timeline(build());
    const observed = align(q, r, profile);
    assert.equal(observed?.objective ?? 0, exactByEnumeration(q, r));
    if (observed) {
      assert.equal(observed.hits, observed.pairs.filter((pair) => pair.hit).length);
      assert.equal(observed.queryCoverage, observed.hits / q.usable);
      for (const [i, pair] of observed.pairs.entries()) {
        assert.equal(pair.queryMs, q.times[pair.queryFrame]);
        assert.equal(pair.referenceMs, r.times[pair.referenceFrame]);
        if (i === 0) continue;
        assert.ok(pair.queryFrame > observed.pairs[i - 1].queryFrame);
        assert.ok(pair.referenceFrame > observed.pairs[i - 1].referenceFrame);
      }
    }
  }
  const query = timeline([1, 2, null, 3, 4, 1]);
  const reference = prepareTimeline(clip([1, 2, 3, 4, null, null, 1], 1000), profile, "ref");
  const observed = align(query, reference, profile);
  assert.ok(observed);
  assert.equal(observed.hits, 5);
  assert.equal(observed.skippedQuery, 1);
  assert.equal(observed.skippedReference, 2);
  assert.deepEqual(observed.queryInterval, { firstMs: 0, lastMs: 500, durationMs: 500 });
  assert.deepEqual(observed.referenceInterval, { firstMs: 1000, lastMs: 1600, durationMs: 600 });
  assert.equal(observed.queryCoverage, 1);
  assert.ok(Math.abs(observed.objective - 4.4) < 1e-12);
});

test("证据门对同一路径各自检查命中、覆盖和双时钟跨度", () => {
  const q = timeline([1, 2, 3, 3, 3, 4]);
  const r = prepareTimeline(clip([1, 2, 4], 12, 40), profile, "ref");
  const aligned = align(q, r, profile);
  assert.ok(aligned);
  assert.equal(aligned.hits, 3);
  assert.equal(applyEvidencePolicy(aligned, profile, 0), "span");
  assert.equal(applyEvidencePolicy(aligned, { ...profile, minCoverage: 0.7 }, 0), "query-coverage");
  assert.equal(applyEvidencePolicy(aligned, { ...profile, minHits: 4 }, 0), "hit-count");
  assert.equal(applyEvidencePolicy(aligned, { ...profile, minSpanMs: 80 }, 0), null);
  assert.equal(applyEvidencePolicy(null, profile, 0), "no-path");
  const softReference = clip([1, 2, 4], 12, 100);
  softReference.frames[0].vector = [1, 0.4, 0, 0];
  const softer = align(q, prepareTimeline(softReference, profile, "ref"), profile);
  assert.ok(softer);
  assert.equal(softer.hits, 3);
  assert.equal(applyEvidencePolicy(softer, profile, 0.99), "similarity");
});

test("先候选后预算，剪枝只减少坐标运算而不虚报覆盖数量", () => {
  const release = draft();
  release.references.unshift(
    { referenceId: "aaa-long", segment: "animation", clip: clip([1, 2, 1, 2, 3, 4]) },
  );
  const catalog = prepareCatalog(readRelease(release));
  const input = request();
  input.budget.alignmentCells = 20;
  input.top = 1;
  const q = prepareTimeline(input.query, profile, "query");
  const short = screen(input, 9, q, catalog);
  assert.equal(short.revision, 9);
  assert.equal(short.complete, false);
  assert.equal(short.status, "candidates");
  assert.deepEqual(short.decisions.map((decision) => decision.outcome),
    ["alignment-budget", "qualified", "seed-rejected"]);
  assert.equal(short.used.alignmentCells, 20);
  assert.equal(short.seedKernel.comparisons, short.used.seedComparisons);
  assert.equal(short.seedKernel.components, short.used.seedComparisons * 4);

  input.budget.seedComparisons = 6;
  const scan = scanCatalog(q, catalog, null, input.budget);
  assert.equal(scan.decisions.get("aaa-long")?.status, "seed-budget");
  assert.equal(scan.decisions.get("match")?.status, "seeded");
  assert.equal(scan.decisions.get("negative")?.status, "seed-budget");
  input.budget.refinements = 0;
  const limited = screen(input, 9, q, catalog);
  assert.equal(limited.status, "inconclusive");
  assert.equal(limited.decisions[1].outcome, "refinement-limit");
  assert.equal(limited.totals.unexamined, 3);
  assert.equal(limited.used.alignmentCells, 0);
});

test("真正扫完的全负报告与无摘要报告具有不同承诺", () => {
  const release = draft();
  release.references.shift();
  const catalog = prepareCatalog(readRelease(release));
  const input = request();
  const negative = screen(input, 1, timeline([1, 2, 3, 4]), catalog);
  assert.equal(negative.status, "no-candidate");
  assert.equal(negative.complete, true);
  assert.equal(negative.totals.seedRejected, 1);
  const canceled = screen(input, 1, timeline([1, -1, 1, -1]), catalog);
  assert.equal(canceled.status, "inconclusive");
  assert.equal(canceled.complete, false);
  assert.equal(canceled.query.usableFrames, 4);
  assert.equal(canceled.decisions[0].outcome, "query-no-blocks");
  assert.equal(canceled.used.seedComparisons, 0);
  assert.throws(() => scanCatalog(timeline([1, 2]), catalog, ["unknown"], input.budget), { field: "segments" });
});
