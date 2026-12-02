import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { test } from "node:test";
import type { ScreenReceipt, TrialReceipt } from "../src/ledger/database.js";
import type { Report } from "../src/matching/report.js";
import { exercise } from "./http-flow.js";
import { withServer } from "./http-harness.js";
import { request, suite } from "./synthetic.js";

type ErrorResponse = { error: { code: string; field?: string } };

test("试算、切换版本、重启、原筛查与复核沿 HTTP 返回各自的证据", async () => {
  const summary = await exercise();
  assert.equal(summary.旧版, 1);
  assert.equal(summary.新版, 2);
  assert.notEqual(summary.新候选区间.firstMs, summary.复核区间.firstMs);
});

test("并行 HTTP 重试只落一份报告，同筛查标识不能改判定参数", async () => {
  await withServer(":memory:", async (client) => {
    const trialInput = suite();
    const trial = await client.post<TrialReceipt>("/trials", trialInput);
    assert.equal(trial.report.passed, true);
    await client.post("/releases", trialInput.release);
    const same = request("parallel");
    async function submit() {
      const response = await fetch(client.base + "/screens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(same),
      });
      const body = await response.json() as ScreenReceipt;
      return { status: response.status, body };
    }
    const answers = await Promise.all([submit(), submit(), submit()]);
    assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 200, 201]);
    assert.equal(answers.filter((answer) => !answer.body.replayed).length, 1);
    assert.ok(answers.every((answer) => answer.body.report.revision === 1));
    assert.deepEqual(answers[0].body.report, answers[2].body.report);
    assert.deepEqual(await client.get<Report>("/screens/parallel"), answers[0].body.report);
    const conflict = await client.post<ErrorResponse>("/screens", { ...same, similarity: 0.99 }, 409);
    assert.equal(conflict.error.code, "request-id-conflict");
    const failed = await client.post<ErrorResponse>("/screens", { ...request("bad"), segments: ["other"] }, 422);
    assert.equal(failed.error.field, "segments");
    assert.equal((await client.get<ErrorResponse>("/screens/bad", 404)).error.code, "screen-missing");
  });
});

test("媒体类型和编码源错误在业务解析前被拒绝", async () => {
  await withServer(":memory:", async (client) => {
    async function send(body: string | Uint8Array<ArrayBuffer>, headers: Record<string, string>) {
      const response = await fetch(client.base + "/screens", { method: "POST", body, headers });
      return { status: response.status, error: (await response.json() as ErrorResponse).error };
    }
    const wrongType = await send("{}", { "Content-Type": "text/plain" });
    assert.equal(wrongType.status, 415);
    assert.equal(wrongType.error.code, "unsupported-media");
    const compressed = await send("{}", { "Content-Type": "application/json", "Content-Encoding": "gzip" });
    assert.equal(compressed.status, 415);
    assert.equal(compressed.error.code, "unsupported-encoding");
  });
});

test("内容限制也应用到分块传输，随后仍可提交并筛查", async () => {
  await withServer(":memory:", async (client) => {
    const limit = 1024 * 1024;
    const response = await new Promise<{ status: number; code: string }>((resolve, reject) => {
      const req = httpRequest(client.base + "/screens", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      }, (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => { data += chunk; });
        res.on("error", reject);
        res.on("end", () => resolve({
          status: res.statusCode ?? 0,
          code: (JSON.parse(data) as ErrorResponse).error.code,
        }));
      });
      req.on("error", reject);
      req.end(Buffer.alloc(limit + 1, 32));
    });
    assert.deepEqual(response, { status: 413, code: "body-too-large" });
    const malformed = await fetch(client.base + "/screens", {
      method: "POST", body: Uint8Array.of(0xc3, 0x28),
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json() as ErrorResponse).error.code, "invalid-json");
    assert.equal((await client.get<ErrorResponse>("/releases?limit=1&limit=2", 400)).error.code, "invalid-query");
    const candidate = suite();
    await client.post("/trials", candidate);
    await client.post("/releases", candidate.release);
    const valid = await client.post<ScreenReceipt>("/screens", request());
    assert.equal(valid.report.status, "candidates");
  });
});
