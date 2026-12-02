import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Ledger } from "../src/ledger/database.js";
import { ScreeningDesk } from "../src/ledger/screening.js";
import { clip, draft, request, suite } from "./synthetic.js";

function temporary(): { directory: string; path: string; clean(): void } {
  const directory = mkdtempSync(join(tmpdir(), "pianji-ledger-"));
  return {
    directory,
    path: join(directory, "desk.sqlite"),
    clean: () => rmSync(directory, { recursive: true, force: true }),
  };
}

test("失败试算占用标识，未完成检查不能通过负例，换标识可重新提交", () => {
  const ledger = new Ledger(":memory:");
  try {
    const desk = new ScreeningDesk(ledger);
    const input = suite();
    assert.throws(() => desk.release("studio", input.release), { code: "trial-required" });
    input.probes[0].budget.alignmentCells = 0;
    const failed = desk.trial("studio", input);
    assert.equal(failed.replayed, false);
    assert.equal(failed.report.passed, false);
    assert.equal(failed.report.results[0].complete, false);
    assert.deepEqual(failed.report.results[0].findings.map((item) => item.failures), [["unexamined"], []]);
    assert.deepEqual(desk.readTrial("studio", input.release.trialId), failed.report);
    assert.throws(() => desk.release("studio", input.release), { code: "trial-not-passed" });
    const corrected = suite();
    assert.throws(() => desk.trial("studio", corrected), { code: "trial-id-conflict" });
    corrected.release.trialId = "trial-corrected";
    assert.equal(desk.trial("studio", corrected).report.passed, true);

    const tampered = structuredClone(corrected.release);
    tampered.profile.minSpanMs = 50;
    assert.throws(() => desk.release("studio", tampered), { code: "trial-required" });
    assert.equal(ledger.head("studio"), 0);
    assert.equal(desk.release("studio", corrected.release).summary.revision, 1);
    assert.equal(desk.release("studio", corrected.release).replayed, true);
  } finally {
    ledger.close();
  }
});

test("试算报告查出预期区间错误，并分清不同嵌入模型的不可比较", () => {
  const ledger = new Ledger(":memory:");
  try {
    const desk = new ScreeningDesk(ledger);
    const bad = suite();
    bad.release.trialId = "wrong-window";
    const positive = bad.probes[0].expectations.find((item) => item.kind === "candidate");
    assert.ok(positive);
    positive.referenceStartMs = [990, 999];
    const failure = desk.trial("studio", bad);
    assert.deepEqual(failure.report.results[0].findings[0].failures, ["reference-start"]);
    assert.equal(failure.report.results[0].comparison.status, "first-release");
    const initial = suite();
    desk.trial("studio", initial);
    desk.release("studio", initial.release);
    const next = suite(1, 2000);
    next.release.profile.model = "different-model";
    for (const item of next.release.references) item.clip.model = "different-model";
    next.probes[0].query.model = "different-model";
    const changed = desk.trial("studio", next);
    assert.equal(changed.report.passed, true);
    assert.deepEqual(changed.report.results[0].comparison, { status: "model-changed", revision: 1 });
    assert.equal(desk.release("studio", next.release).summary.model, "different-model");
    assert.throws(() => desk.run("studio", request()), { field: "query.model" });
    const pinned = request();
    pinned.revision = 1;
    assert.equal(desk.run("studio", pinned).report.revision, 1);
  } finally {
    ledger.close();
  }
});

test("新代次不替代已接受的筛查，重开账本能复核旧代次与试算漂移", () => {
  const work = temporary();
  let ledger = new Ledger(work.path);
  try {
    let desk = new ScreeningDesk(ledger);
    const first = suite();
    desk.trial("studio", first);
    desk.release("studio", first.release);
    const original = request("persisted");
    original.budget.alignmentCells = 0;
    const screened = desk.run("studio", original);
    assert.equal(screened.report.revision, 1);
    assert.equal(screened.report.status, "inconclusive");
    assert.equal(screened.report.decisions[0].outcome, "alignment-budget");
    const next = suite(1, 5000);
    const trialled = desk.trial("studio", next).report;
    const delta = trialled.results[0].comparison;
    assert.equal(delta.status, "compared");
    assert.equal(delta.totals["evidence-changed"], 1);
    assert.equal(delta.totals.unchanged, 1);
    assert.deepEqual(delta.differences[0].timeShift, {
      queryFirstMs: 0, queryLastMs: 0, referenceFirstMs: 4000, referenceLastMs: 4000,
    });
    assert.equal(desk.release("studio", next.release).summary.revision, 2);
    ledger.close();
    ledger = new Ledger(work.path);
    desk = new ScreeningDesk(ledger);

    const replayed = desk.run("studio", original);
    assert.equal(replayed.replayed, true);
    assert.deepEqual(replayed.report, screened.report);
    assert.deepEqual(desk.readTrial("studio", next.release.trialId), trialled);
    const latest = desk.run("studio", request("new"));
    assert.equal(latest.report.candidates[0].alignment.referenceInterval.firstMs, 5000);
    assert.equal(latest.report.revision, 2);
    const diagnostic = desk.diagnose("studio", "persisted", "match", {
      diagnosticId: "manual",
      original,
      alternatives: 4,
      cellLimit: 20,
    });
    assert.equal(diagnostic.report.revision, 1);
    assert.equal(diagnostic.report.diagnosis, "qualified-off-path");
    assert.equal(diagnostic.report.alignment?.referenceInterval.firstMs, 1000);
    assert.equal(diagnostic.report.original.outcome, "alignment-budget");
    assert.deepEqual(diagnostic.report.comparisons, {
      exactEligiblePairs: 16, aboveHitFloor: 4, rowsWithHit: 4, alignmentCells: 20,
    });
    assert.deepEqual(diagnostic.report.peaks.map((pair) => [pair.queryFrame, pair.referenceFrame]),
      [[0, 0], [1, 1], [3, 2], [4, 3]]);
    assert.deepEqual(desk.report("studio", "persisted"), screened.report);
    assert.deepEqual(desk.diagnostic("studio", "persisted", "manual"), diagnostic.report);
    assert.deepEqual(desk.history("studio", null, 1).releases.map((item) => item.revision), [2]);
    assert.equal(desk.history("studio", null, 1).nextBefore, 2);
    assert.equal(desk.history("studio", 2, 1).nextBefore, null);
    const inventory = desk.references("studio", 1, "animation", null, 1);
    assert.equal(inventory.items[0].firstMs, 1000);
    assert.equal(inventory.items[0].usableFrames, 4);
    assert.equal(inventory.nextAfter, "match");
    assert.equal(desk.references("studio", 1, "animation", inventory.nextAfter, 1).items[0].referenceId, "negative");
    assert.notEqual(desk.references("studio", 2, "animation", null, 1).items[0].inputDigest, inventory.items[0].inputDigest);
  } finally {
    ledger.close();
    work.clean();
  }
});

test("同一个旧 head 有两份试算并存，提交只接受一个胜者并保留输家的回执", () => {
  const work = temporary();
  const left = new Ledger(work.path);
  const right = new Ledger(work.path);
  try {
    const a = new ScreeningDesk(left);
    const b = new ScreeningDesk(right);
    const winner = suite();
    const stale = suite(0, 2400);
    stale.release.trialId = "losing-trial";
    stale.release.releaseId = "losing-release";

    const before = b.trial("studio", stale).report;
    assert.equal(before.passed, true);
    a.trial("studio", winner);
    assert.equal(a.release("studio", winner.release).replayed, false);
    assert.throws(() => b.release("studio", stale.release), { code: "revision-changed" });
    assert.deepEqual(b.trial("studio", stale), { report: before, replayed: true });
    assert.equal(b.release("studio", winner.release).replayed, true);
    assert.equal(b.history("studio", null, 5).releases.length, 1);
    const changed = structuredClone(winner.release);
    changed.expectedRevision = 1;
    assert.throws(() => b.release("studio", changed), { code: "release-id-conflict" });
  } finally {
    left.close();
    right.close();
    work.clean();
  }
});

test("损坏的发布清单拒绝重建，旧版已落账筛查仍可读", () => {
  const work = temporary();
  let ledger = new Ledger(work.path);
  try {
    let desk = new ScreeningDesk(ledger);
    const first = suite();
    desk.trial("studio", first);
    desk.release("studio", first.release);
    const original = request();
    const receipt = desk.run("studio", original);
    ledger.close();

    const raw = new DatabaseSync(work.path);
    try {
      const modified = draft();
      modified.references[0].clip = clip([1, 2, 3, 4], 9000);
      raw.prepare("UPDATE releases SET manifest = ? WHERE catalog = ?").run(JSON.stringify(modified), "studio");
    } finally {
      raw.close();
    }

    ledger = new Ledger(work.path);
    desk = new ScreeningDesk(ledger);
    assert.deepEqual(desk.run("studio", original).report, receipt.report);
    assert.throws(() => desk.run("studio", request("fresh")), /清单摘要/);
    assert.throws(() => desk.references("studio", 1, null, null, 20), /清单摘要/);
    assert.throws(() => desk.report("studio", "fresh"), { code: "screen-missing" });
  } finally {
    ledger.close();
    work.clean();
  }
});

test("试算要求分区覆盖和正负标签，诊断也不能扩大原筛查范围", () => {
  const ledger = new Ledger(":memory:");
  try {
    const desk = new ScreeningDesk(ledger);
    const input = suite();
    input.release.references.push({
      referenceId: "news",
      segment: "news",
      clip: clip([1, 2, 3, 4]),
    });
    assert.throws(() => desk.trial("studio", input), { code: "invalid-field", field: "probes" });
    input.release.references.pop();
    const first = desk.trial("studio", input);
    assert.equal(first.report.passed, true);
    desk.release("studio", input.release);
    const original = request();
    const report = desk.run("studio", original);
    assert.equal(report.report.complete, true);
    assert.equal(report.report.totals.scoped, 2);
    const diagnostic = { diagnosticId: "check", original, alternatives: 2, cellLimit: 19 };
    assert.throws(() => desk.diagnose("studio", "screen-1", "match", diagnostic),
      { code: "diagnostic-limit" });
    diagnostic.cellLimit = 20;
    assert.throws(() => desk.diagnose("studio", "screen-1", "news", diagnostic),
      { code: "reference-out-of-scope" });
    const saved = desk.diagnose("studio", "screen-1", "match", diagnostic);
    assert.equal(saved.report.diagnosis, "qualified");
    assert.equal(saved.report.peaks.length, 2);
    assert.equal(desk.diagnose("studio", "screen-1", "match", diagnostic).replayed, true);
    assert.throws(() => desk.diagnose("studio", "screen-1", "negative", diagnostic),
      { code: "diagnostic-id-conflict" });
    const changed = { ...diagnostic, original: { ...original, top: original.top + 1 } };
    assert.throws(() => desk.diagnose("studio", "screen-1", "match", changed),
      { code: "request-id-conflict" });
  } finally {
    ledger.close();
  }
});
