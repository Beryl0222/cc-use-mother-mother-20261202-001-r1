import { invalid, readRelease, readScreen, ServiceError } from "../frames/contracts.js";
import { prepareTimeline } from "../frames/timeline.js";
import { prepareCatalog } from "../matching/shortlist.js";
import type { Catalog } from "../matching/shortlist.js";
import { screen } from "../matching/report.js";
import type { Decision, Report } from "../matching/report.js";
import { digest, Ledger } from "./database.js";
import type { DiagnosticReceipt, ReleaseReceipt, ReleaseSummary, ScreenReceipt, TrialReceipt } from "./database.js";
import { readTrial } from "../calibration/probes.js";
import { trial } from "../calibration/verification.js";
import type { TrialReport } from "../calibration/verification.js";

import { diagnose, readDiagnostic } from "../diagnosis/exact.js";
import type { DiagnosticReport } from "../diagnosis/exact.js";

import { inventory } from "./inventory.js";
import type { Inventory } from "./inventory.js";

const cacheSize = 2;

export class ScreeningDesk {
  private readonly prepared = new Map<string, Catalog>();

  constructor(readonly ledger: Ledger) {}

  trial(id: string, body: unknown): TrialReceipt {
    const input = readTrial(body);
    const hash = digest(input);
    const replay = this.ledger.trialReplay(id, input.release.trialId, hash);
    if (replay) return replay;
    const head = this.ledger.requireHead(id, input.release.expectedRevision);
    const baseline = head ? { revision: head, catalog: this.catalog(id, head) } : null;
    const prepared = prepareCatalog(input.release);
    const report = trial(input, digest(input.release), prepared, baseline);
    return this.ledger.commitTrial(id, hash, report);
  }

  readTrial(id: string, trialId: string): TrialReport {
    return this.ledger.readTrial(id, trialId);
  }

  release(id: string, body: unknown): ReleaseReceipt {
    const input = readRelease(body);
    const hash = digest(input);
    const replay = this.ledger.releaseReplay(id, input.releaseId, hash);
    if (replay) return replay;
    this.ledger.requireHead(id, input.expectedRevision);
    const prepared = prepareCatalog(input);
    const usableFrames = prepared.references.reduce((sum, item) => sum + item.timeline.usable, 0);
    const result = this.ledger.publish(id, input, hash, (revision) => ({
      revision,
      releaseId: input.releaseId,
      model: input.profile.model,
      dimensions: input.profile.dimensions,
      referenceCount: prepared.references.length,
      usableFrames,
      segments: Array.from(prepared.segments).sort(),
      contentDigest: digest({ profile: input.profile, references: input.references }),
      releasedAt: new Date().toISOString(),
    }));
    this.remember(id, result.summary.revision, prepared);
    return result;
  }

  private remember(id: string, revision: number, prepared: Catalog): Catalog {
    const key = `${id}:${revision}`;
    this.prepared.delete(key);
    this.prepared.set(key, prepared);
    if (this.prepared.size > cacheSize) {
      const eldest = this.prepared.keys().next();
      if (!eldest.done) this.prepared.delete(eldest.value);
    }
    return prepared;
  }

  private catalog(id: string, revision: number): Catalog {
    const cached = this.prepared.get(`${id}:${revision}`);
    if (cached) return this.remember(id, revision, cached);
    return this.remember(id, revision, prepareCatalog(this.ledger.releaseManifest(id, revision)));
  }

  run(id: string, body: unknown): ScreenReceipt {
    const input = readScreen(body);
    const hash = digest(input);
    const replay = this.ledger.screenReplay(id, input.requestId, hash);
    if (replay) return replay;
    const selected = this.ledger.releaseSummary(id, input.revision);
    const prepared = this.catalog(id, selected.revision);
    const query = prepareTimeline(input.query, prepared.profile, "query");
    return this.ledger.commitScreen(id, hash, screen(input, selected.revision, query, prepared));
  }

  summary(id: string, revision: number | null): ReleaseSummary {
    return this.ledger.releaseSummary(id, revision);
  }

  references(
    id: string,
    revision: number,
    segment: string | null,
    after: string | null,
    pageSize: number,
  ): Inventory {
    const manifest = this.ledger.releaseManifest(id, revision);
    return inventory(revision, manifest, this.catalog(id, revision), segment, after, pageSize);
  }

  history(id: string, before: number | null, pageSize: number): ReturnType<Ledger["listReleases"]> {
    return this.ledger.listReleases(id, before, pageSize);
  }

  report(catalog: string, requestId: string): Report {
    return this.ledger.readScreen(catalog, requestId);
  }

  diagnose(catalog: string, requestId: string, referenceId: string, body: unknown): DiagnosticReceipt {
    const input = readDiagnostic(body);
    if (input.original.requestId !== requestId) {
      invalid("original.requestId", "原始筛查标识必须与路径一致");
    }
    const original = this.ledger.screenReplay(catalog, requestId, digest(input.original));
    if (!original) {
      throw new ServiceError(404, "screen-missing", "找不到原始筛查报告");
    }
    const hash = digest({ referenceId, input });
    const replay = this.ledger.diagnosticReplay(catalog, requestId, input.diagnosticId, hash);
    if (replay) return replay;
    const { revision, operator } = original.report;
    const decision = this.decision(original.report, referenceId);
    const prepared = this.catalog(catalog, revision);
    const reference = prepared.references.find((item) => item.referenceId === referenceId);
    if (!reference) {
      throw new Error("原筛查报告引用的资料片不在其绑定版本");
    }
    const query = prepareTimeline(input.original.query, prepared.profile, "original.query");
    const result = diagnose(input, revision, operator, decision, query, reference, prepared.profile);
    return this.ledger.commitDiagnostic(catalog, hash, result);
  }

  diagnostic(catalog: string, requestId: string, diagnosticId: string): DiagnosticReport {
    return this.ledger.readDiagnostic(catalog, requestId, diagnosticId);
  }

  private decision(report: Report, referenceId: string): Decision {
    const found = report.decisions.find((item) => item.referenceId === referenceId);
    if (!found) {
      throw new ServiceError(404, "reference-out-of-scope", "报告未包含该参考片");
    }
    return found;
  }

  explanation(catalog: string, requestId: string, referenceId: string): {
    requestId: string;
    revision: number;
    decision: Decision;
    alignment: Report["candidates"][number]["alignment"] | null;
    trace: "available" | "outside-top" | "no-candidate";
  } {
    const report = this.report(catalog, requestId);
    const decision = this.decision(report, referenceId);
    const alignment = report.candidates.find((item) => item.referenceId === referenceId)?.alignment ?? null;
    return {
      requestId,
      revision: report.revision,
      decision,
      alignment,
      trace: alignment ? "available" : (decision.outcome === "qualified" ? "outside-top" : "no-candidate"),
    };
  }
}

export function positiveParameter(value: string, field: string, maximum: number): number {
  if (!/^[1-9][0-9]*$/.test(value)) {
    invalid(field, "需要正整数");
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > maximum) {
    invalid(field, `最大值为 ${maximum}`);
  }
  return parsed;
}
