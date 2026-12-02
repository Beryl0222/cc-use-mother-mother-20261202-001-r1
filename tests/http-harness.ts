import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/ledger/database.js";
import { ScreeningDesk } from "../src/ledger/screening.js";
import { createScreeningServer } from "../src/transport/server.js";

export interface Client {
  base: string;
  get<T>(path: string, status?: number): Promise<T>;
  post<T>(path: string, body: unknown, status?: number): Promise<T>;
}

export async function withServer<T>(path: string, action: (client: Client) => Promise<T>): Promise<T> {
  const ledger = new Ledger(path);
  const server = createScreeningServer(new ScreeningDesk(ledger));
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}/v1/catalogs/studio`;
    async function call<T>(route: string, expected: number, init?: RequestInit): Promise<T> {
      const response = await fetch(base + route, { ...init, signal: AbortSignal.timeout(5000) });
      assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
      const data = await response.json() as T;
      assert.equal(response.status, expected, JSON.stringify(data));
      return data;
    }
    return await action({
      base,
      get: (route, expected = 200) => call(route, expected),
      post: (route, body, expected = 201) => call(route, expected, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    });
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    }).finally(() => ledger.close());
  }
}

export async function withDisk<T>(run: (path: string) => Promise<T>): Promise<T> {
  const directory = mkdtempSync(join(tmpdir(), "pianji-http-"));
  try {
    return await run(join(directory, "review.sqlite"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
