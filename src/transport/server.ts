import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { identifier, limits, ServiceError } from "../frames/contracts.js";
import { positiveParameter, ScreeningDesk } from "../ledger/screening.js";
import { decodePart, json, queryParams, rejectMethod, requestFailure } from "./protocol.js";

import { Intake } from "./intake.js";

function unmatched(): never {
  throw new ServiceError(404, "route-missing", "找不到该服务路径");
}

function mustGet(req: IncomingMessage, res: ServerResponse): void {
  if (req.method !== "GET") rejectMethod(res, "GET");
}

function parseRevision(text: string): number {
  return positiveParameter(text, "revision", Number.MAX_SAFE_INTEGER);
}

async function dispatch(
  desk: ScreeningDesk,
  intake: Intake,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const target = req.url ?? "/";
  if (!target.startsWith("/") || target.startsWith("//") || target.includes("#") || target.includes("\\")) {
    throw new ServiceError(400, "invalid-path", "需要有效的服务路径");
  }
  const url = new URL(target, "http://localhost");
  const parts = url.pathname.split("/").slice(1).map(decodePart);
  if (parts.length === 1 && parts[0] === "healthz") {
    mustGet(req, res);
    queryParams(url, []);
    json(res, 200, { status: "ok" });
    return;
  }
  if (parts[0] !== "v1" || parts[1] !== "catalogs" || parts.length < 4) {
    unmatched();
  }
  const catalog = identifier(parts[2], "catalog");
  const branch = parts[3];

  if (branch === "trials" && parts.length === 4) {
    if (req.method !== "POST") rejectMethod(res, "POST");
    queryParams(url, []);
    const receipt = await intake.process(req, res, limits.trialBytes, (body) => desk.trial(catalog, body));
    res.setHeader("Location", `/v1/catalogs/${catalog}/trials/${receipt.report.trialId}`);
    json(res, receipt.replayed ? 200 : 201, receipt);
    return;
  }

  if (branch === "trials" && parts.length === 5) {
    mustGet(req, res);
    queryParams(url, []);
    json(res, 200, desk.readTrial(catalog, identifier(parts[4], "trialId")));
    return;
  }

  if (branch === "releases" && parts.length === 4) {
    if (req.method === "POST") {
      queryParams(url, []);
      const receipt = await intake.process(req, res, limits.releaseBytes, (body) => desk.release(catalog, body));
      res.setHeader("Location", `/v1/catalogs/${catalog}/releases/${receipt.summary.revision}`);
      json(res, receipt.replayed ? 200 : 201, receipt);
      return;
    }
    if (req.method !== "GET") rejectMethod(res, "GET, POST");
    const options = queryParams(url, ["before", "limit"]);
    const before = options.get("before");
    const page = options.get("limit");
    json(res, 200, desk.history(
      catalog,
      before === undefined ? null : positiveParameter(before, "before", Number.MAX_SAFE_INTEGER),
      page === undefined ? 10 : positiveParameter(page, "limit", 50),
    ));
    return;
  }

  if (branch === "releases" && parts.length === 5) {
    mustGet(req, res);
    queryParams(url, []);
    const revision = parts[4] === "current" ? null : parseRevision(parts[4]);
    json(res, 200, desk.summary(catalog, revision));
    return;
  }

  if (branch === "releases" && parts.length === 6 && parts[5] === "references") {
    mustGet(req, res);
    const options = queryParams(url, ["segment", "after", "limit"]);
    const segment = options.get("segment");
    const after = options.get("after");
    const page = options.get("limit");
    json(res, 200, desk.references(
      catalog,
      parseRevision(parts[4]),
      segment === undefined ? null : identifier(segment, "segment"),
      after === undefined ? null : identifier(after, "after"),
      page === undefined ? 20 : positiveParameter(page, "limit", 50),
    ));
    return;
  }

  if (branch === "screens" && parts.length === 4) {
    if (req.method !== "POST") rejectMethod(res, "POST");
    queryParams(url, []);
    const receipt = await intake.process(req, res, limits.screenBytes, (body) => desk.run(catalog, body));
    res.setHeader("Location", `/v1/catalogs/${catalog}/screens/${receipt.report.requestId}`);
    json(res, receipt.replayed ? 200 : 201, receipt);
    return;
  }

  if (branch === "screens" && parts.length === 5) {
    mustGet(req, res);
    queryParams(url, []);
    json(res, 200, desk.report(catalog, identifier(parts[4], "requestId")));
    return;
  }

  if (branch === "screens" && parts.length === 8
    && parts[5] === "references" && parts[7] === "diagnostics") {
    if (req.method !== "POST") rejectMethod(res, "POST");
    queryParams(url, []);
    const request = identifier(parts[4], "requestId");
    const reference = identifier(parts[6], "referenceId");
    const receipt = await intake.process(req, res, limits.diagnosticBytes, (body) => desk.diagnose(catalog, request, reference, body));
    res.setHeader("Location", `/v1/catalogs/${catalog}/screens/${request}/diagnostics/${receipt.report.diagnosticId}`);
    json(res, receipt.replayed ? 200 : 201, receipt);
    return;
  }

  if (branch === "screens" && parts.length === 7 && parts[5] === "diagnostics") {
    mustGet(req, res);
    queryParams(url, []);
    const request = identifier(parts[4], "requestId");
    const diagnostic = identifier(parts[6], "diagnosticId");
    json(res, 200, desk.diagnostic(catalog, request, diagnostic));
    return;
  }

  if (branch === "screens" && parts.length === 7 && parts[5] === "references") {
    mustGet(req, res);
    queryParams(url, []);
    const request = identifier(parts[4], "requestId");
    const reference = identifier(parts[6], "referenceId");
    json(res, 200, desk.explanation(catalog, request, reference));
    return;
  }
  unmatched();
}

export function createScreeningServer(desk: ScreeningDesk): Server {
  const intake = new Intake();
  const server = createServer({
    requestTimeout: 20_000,
    headersTimeout: 10_000,
    keepAliveTimeout: 3000,
    maxHeaderSize: 8192,
  }, (req, res) => {
    void dispatch(desk, intake, req, res).catch((error: unknown) => requestFailure(res, error));
  });
  server.maxConnections = 24;
  server.maxRequestsPerSocket = 50;
  return server;
}
