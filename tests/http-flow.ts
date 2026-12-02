import assert from "node:assert/strict";
import type { DiagnosticReport } from "../src/diagnosis/exact.js";
import type { DiagnosticReceipt, ReleaseReceipt, ScreenReceipt, TrialReceipt } from "../src/ledger/database.js";
import type { Inventory } from "../src/ledger/inventory.js";
import type { Report } from "../src/matching/report.js";
import { request, suite } from "./synthetic.js";
import { withDisk, withServer } from "./http-harness.js";

export async function exercise() {
  return withDisk(async (path) => {
    const first = suite();
    const second = suite(1, 3500);
    const original = request("budget-limited");
    original.budget.alignmentCells = 0;
    const stored = await withServer(path, async (client) => {
      const trial = await client.post<TrialReceipt>("/trials", first);
      assert.equal(trial.report.passed, true);
      assert.deepEqual(trial.report.results[0].findings.map((item) => item.actual), ["qualified", "seed-rejected"]);
      assert.equal(trial.report.results[0].comparison.status, "first-release");
      const release = await client.post<ReleaseReceipt>("/releases", first.release);
      assert.equal(release.summary.revision, 1);
      assert.deepEqual(release.summary.segments, ["animation"]);
      assert.equal((await client.get<Inventory>("/releases/1/references?limit=1")).nextAfter, "match");

      const partial = await client.post<ScreenReceipt>("/screens", original);
      assert.equal(partial.report.status, "inconclusive");
      assert.equal(partial.report.complete, false);
      assert.equal(partial.report.totals.unexamined, 1);
      assert.equal(partial.report.used.alignmentCells, 0);
      const delta = (await client.post<TrialReceipt>("/trials", second)).report.results[0].comparison;
      assert.equal(delta.status, "compared");
      assert.equal(delta.differences[0].timeShift?.referenceFirstMs, 2500);
      assert.equal((await client.post<ReleaseReceipt>("/releases", second.release)).summary.revision, 2);
      return partial.report;
    });

    return withServer(path, async (client) => {
      const historic = await client.post<ScreenReceipt>("/screens", original, 200);
      assert.equal(historic.replayed, true);
      assert.deepEqual(historic.report, stored);
      const fresh = await client.post<ScreenReceipt>("/screens", request("current"));
      assert.equal(fresh.report.revision, 2);
      assert.equal(fresh.report.status, "candidates");
      const aligned = fresh.report.candidates[0].alignment;
      assert.equal(aligned.queryCoverage, 1);
      assert.equal(aligned.skippedQuery, 1);
      assert.equal(aligned.referenceInterval.firstMs, 3500);
      assert.deepEqual(aligned.pairs.map((pair) => [pair.queryMs, pair.referenceMs]),
        [[0, 3500], [100, 3600], [300, 3700], [400, 3800]]);
      const diagnostic = await client.post<DiagnosticReceipt>(
        "/screens/budget-limited/references/match/diagnostics",
        { diagnosticId: "look-again", original, cellLimit: 20, alternatives: 3 },
      );
      assert.equal(diagnostic.report.revision, 1);
      assert.equal(diagnostic.report.diagnosis, "qualified-off-path");
      assert.equal(diagnostic.report.original.outcome, "alignment-budget");
      assert.equal(diagnostic.report.alignment?.referenceInterval.firstMs, 1000);
      assert.deepEqual(
        await client.get<DiagnosticReport>("/screens/budget-limited/diagnostics/look-again"),
        diagnostic.report,
      );
      assert.deepEqual(await client.get<Report>("/screens/budget-limited"), stored);
      return {
        旧版: stored.revision,
        旧筛查结论: stored.status,
        新版: fresh.report.revision,
        新候选区间: aligned.referenceInterval,
        复核结论: diagnostic.report.diagnosis,
        复核区间: diagnostic.report.alignment.referenceInterval,
      };
    });
  });
}
