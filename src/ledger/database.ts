import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { ServiceError } from "../frames/contracts.js";
import type { ReleaseInput } from "../frames/contracts.js";
import type { DiagnosticReport } from "../diagnosis/exact.js";
import type { TrialReport } from "../calibration/verification.js";
import { operator } from "../matching/report.js";
import type { Report } from "../matching/report.js";

export interface ReleaseSummary {
  revision: number;
  releaseId: string;
  model: string;
  dimensions: number;
  referenceCount: number;
  usableFrames: number;
  segments: string[];
  contentDigest: string;
  releasedAt: string;
}

interface ReleaseRow {
  revision: number;
  release_id: string;
  digest: string;
  manifest: string;
  summary: string;
}

interface ScreenRow {
  digest: string;
  report: string;
}

export interface ReleaseReceipt {
  summary: ReleaseSummary;
  replayed: boolean;
}

export interface TrialReceipt {
  report: TrialReport;
  replayed: boolean;
}

export interface DiagnosticReceipt {
  report: DiagnosticReport;
  replayed: boolean;
}

export interface ScreenReceipt {
  report: Report;
  replayed: boolean;
}

export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function conflict(code: string, message: string): never {
  throw new ServiceError(409, code, message);
}

function unavailable(kind: string, id: string | number): never {
  throw new ServiceError(404, kind + "-missing", `找不到 ${id}`);
}

const schema = `
  CREATE TABLE releases (
    catalog TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision > 0),
    release_id TEXT NOT NULL,
    digest TEXT NOT NULL,
    manifest TEXT NOT NULL,
    summary TEXT NOT NULL,
    PRIMARY KEY (catalog, revision),
    UNIQUE (catalog, release_id)
  ) STRICT;
  CREATE TABLE screens (
    catalog TEXT NOT NULL,
    request_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    digest TEXT NOT NULL,
    report TEXT NOT NULL,
    PRIMARY KEY (catalog, request_id),
    FOREIGN KEY (catalog, revision) REFERENCES releases (catalog, revision)
  ) STRICT;
  CREATE TABLE trials (
    catalog TEXT NOT NULL,
    trial_id TEXT NOT NULL,
    digest TEXT NOT NULL,
    manifest_digest TEXT NOT NULL,
    report TEXT NOT NULL,
    PRIMARY KEY (catalog, trial_id)
  ) STRICT;
  CREATE TABLE diagnostics (
    catalog TEXT NOT NULL,
    request_id TEXT NOT NULL,
    diagnostic_id TEXT NOT NULL,
    digest TEXT NOT NULL,
    report TEXT NOT NULL,
    PRIMARY KEY (catalog, request_id, diagnostic_id),
    FOREIGN KEY (catalog, request_id) REFERENCES screens (catalog, request_id)
  ) STRICT;
  PRAGMA user_version = 1;
`;

export class Ledger {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    try {
      this.db.exec("PRAGMA busy_timeout = 2500; PRAGMA foreign_keys = ON;");
      this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
      this.write(() => {
        const version = this.db.prepare("PRAGMA user_version").get()?.user_version;
        if (version === 0) {
          this.db.exec(schema);
        } else if (version !== 1) {
          throw new Error("资料账本的版本不受当前服务支持");
        }
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  private write<T>(op: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = op();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private one<T>(sql: string, ...values: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...values) as T | undefined;
  }

  head(catalog: string): number {
    const row = this.one<{ revision: number }>(
      "SELECT revision FROM releases WHERE catalog = ? ORDER BY revision DESC LIMIT 1",
      catalog,
    );
    return row?.revision ?? 0;
  }

  requireHead(catalog: string, expected: number): number {
    const revision = this.head(catalog);
    if (revision !== expected) {
      conflict("revision-changed", `当前资料版本为 ${revision}，请确认后再提交`);
    }
    return revision;
  }

  trialReplay(catalog: string, trialId: string, hash: string): TrialReceipt | undefined {
    const row = this.one<ScreenRow>(
      "SELECT digest, report FROM trials WHERE catalog = ? AND trial_id = ?",
      catalog, trialId,
    );
    if (!row) return undefined;
    if (row.digest !== hash) {
      conflict("trial-id-conflict", "该试算标识已用于不同的试算输入");
    }
    return { report: JSON.parse(row.report) as TrialReport, replayed: true };
  }

  commitTrial(catalog: string, hash: string, report: TrialReport): TrialReceipt {
    return this.write(() => {
      const replay = this.trialReplay(catalog, report.trialId, hash);
      if (replay) return replay;
      this.requireHead(catalog, report.expectedRevision);
      this.db.prepare(`
        INSERT INTO trials (catalog, trial_id, digest, manifest_digest, report)
        VALUES (?, ?, ?, ?, ?)
      `).run(catalog, report.trialId, hash, report.manifestDigest, JSON.stringify(report));
      return { report, replayed: false };
    });
  }

  readTrial(catalog: string, trialId: string): TrialReport {
    const row = this.one<{ report: string }>(
      "SELECT report FROM trials WHERE catalog = ? AND trial_id = ?", catalog, trialId,
    );
    if (!row) unavailable("trial", trialId);
    return JSON.parse(row.report) as TrialReport;
  }

  releaseReplay(catalog: string, releaseId: string, hash: string): ReleaseReceipt | undefined {
    const row = this.one<Pick<ReleaseRow, "digest" | "summary">>(
      "SELECT digest, summary FROM releases WHERE catalog = ? AND release_id = ?",
      catalog, releaseId,
    );
    if (!row) return undefined;
    if (row.digest !== hash) {
      conflict("release-id-conflict", "该发布标识已用于另一份发布请求");
    }
    return { summary: JSON.parse(row.summary) as ReleaseSummary, replayed: true };
  }

  publish(
    catalog: string,
    input: ReleaseInput,
    hash: string,
    makeSummary: (revision: number) => ReleaseSummary,
  ): ReleaseReceipt {
    return this.write(() => {
      const replay = this.releaseReplay(catalog, input.releaseId, hash);
      if (replay) return replay;
      const head = this.requireHead(catalog, input.expectedRevision);
      const trial = this.one<{ manifest_digest: string; report: string }>(
        "SELECT manifest_digest, report FROM trials WHERE catalog = ? AND trial_id = ?",
        catalog, input.trialId,
      );
      if (!trial || trial.manifest_digest !== hash) {
        conflict("trial-required", "需要与本次发布资料完全一致的试算回执");
      }
      const report = JSON.parse(trial.report) as TrialReport;
      if (!report.passed || report.operator !== operator) {
        conflict("trial-not-passed", "发布资料未通过当前算子的全部试算");
      }
      const summary = makeSummary(head + 1);
      this.db.prepare(`
        INSERT INTO releases (catalog, revision, release_id, digest, manifest, summary)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        catalog, summary.revision, input.releaseId, hash,
        JSON.stringify(input), JSON.stringify(summary),
      );
      return { summary, replayed: false };
    });
  }

  releaseSummary(catalog: string, revision: number | null): ReleaseSummary {
    const row = revision === null
      ? this.one<{ summary: string }>(
        "SELECT summary FROM releases WHERE catalog = ? ORDER BY revision DESC LIMIT 1",
        catalog,
      )
      : this.one<{ summary: string }>(
        "SELECT summary FROM releases WHERE catalog = ? AND revision = ?",
        catalog, revision,
      );
    if (!row) unavailable("release", revision ?? catalog);
    return JSON.parse(row.summary) as ReleaseSummary;
  }

  listReleases(catalog: string, before: number | null, limit: number): {
    releases: ReleaseSummary[];
    nextBefore: number | null;
  } {
    const rows = before === null
      ? this.db.prepare(`
        SELECT summary FROM releases WHERE catalog = ? ORDER BY revision DESC LIMIT ?
      `).all(catalog, limit + 1)
      : this.db.prepare(`
        SELECT summary FROM releases WHERE catalog = ? AND revision < ?
        ORDER BY revision DESC LIMIT ?
      `).all(catalog, before, limit + 1);
    const releases = rows.slice(0, limit).map((row) =>
      JSON.parse(row.summary as string) as ReleaseSummary);
    return {
      releases,
      nextBefore: rows.length > limit ? releases[releases.length - 1].revision : null,
    };
  }

  releaseManifest(catalog: string, revision: number): ReleaseInput {
    const row = this.one<Pick<ReleaseRow, "manifest" | "digest">>(
      "SELECT manifest, digest FROM releases WHERE catalog = ? AND revision = ?",
      catalog, revision,
    );
    if (!row) unavailable("release", revision);
    const input = JSON.parse(row.manifest) as ReleaseInput;
    if (digest(input) !== row.digest) {
      throw new Error("资料发布清单摘要与账本不符");
    }
    return input;
  }

  screenReplay(catalog: string, requestId: string, hash: string): ScreenReceipt | undefined {
    const row = this.one<ScreenRow>(
      "SELECT digest, report FROM screens WHERE catalog = ? AND request_id = ?",
      catalog, requestId,
    );
    if (!row) return undefined;
    if (row.digest !== hash) {
      conflict("request-id-conflict", "该筛查标识已用于不同的筛查输入");
    }
    return { report: JSON.parse(row.report) as Report, replayed: true };
  }

  commitScreen(catalog: string, hash: string, report: Report): ScreenReceipt {
    return this.write(() => {
      const replay = this.screenReplay(catalog, report.requestId, hash);
      if (replay) return replay;
      this.db.prepare(`
        INSERT INTO screens (catalog, request_id, revision, digest, report)
        VALUES (?, ?, ?, ?, ?)
      `).run(catalog, report.requestId, report.revision, hash, JSON.stringify(report));
      return { report, replayed: false };
    });
  }

  diagnosticReplay(
    catalog: string,
    requestId: string,
    diagnosticId: string,
    hash: string,
  ): DiagnosticReceipt | undefined {
    const row = this.one<ScreenRow>(
      "SELECT digest, report FROM diagnostics WHERE catalog = ? AND request_id = ? AND diagnostic_id = ?",
      catalog, requestId, diagnosticId,
    );
    if (!row) return undefined;
    if (row.digest !== hash) {
      conflict("diagnostic-id-conflict", "该复核标识已用于另一份复核请求");
    }
    return { report: JSON.parse(row.report) as DiagnosticReport, replayed: true };
  }

  commitDiagnostic(catalog: string, hash: string, report: DiagnosticReport): DiagnosticReceipt {
    return this.write(() => {
      const replay = this.diagnosticReplay(catalog, report.requestId, report.diagnosticId, hash);
      if (replay) return replay;
      this.db.prepare(`
        INSERT INTO diagnostics (catalog, request_id, diagnostic_id, digest, report)
        VALUES (?, ?, ?, ?, ?)
      `).run(catalog, report.requestId, report.diagnosticId, hash, JSON.stringify(report));
      return { report, replayed: false };
    });
  }

  readDiagnostic(catalog: string, requestId: string, diagnosticId: string): DiagnosticReport {
    const row = this.one<{ report: string }>(
      "SELECT report FROM diagnostics WHERE catalog = ? AND request_id = ? AND diagnostic_id = ?",
      catalog, requestId, diagnosticId,
    );
    if (!row) unavailable("diagnostic", diagnosticId);
    return JSON.parse(row.report) as DiagnosticReport;
  }

  readScreen(catalog: string, id: string): Report {
    const row = this.one<{ report: string }>(
      "SELECT report FROM screens WHERE catalog = ? AND request_id = ?", catalog, id,
    );
    if (!row) unavailable("screen", id);
    return JSON.parse(row.report) as Report;
  }
}
