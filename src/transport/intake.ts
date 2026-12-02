import type { IncomingMessage, ServerResponse } from "node:http";
import { ServiceError } from "../frames/contracts.js";
import { readJson } from "./protocol.js";

const reserveFloor = 64 * 1024;
const aggregateBytes = 48 * 1024 * 1024;

interface Reservation {
  readonly bytes: number;
  release(): void;
}

export class Intake {
  private allocated = 0;

  private reserve(req: IncomingMessage, res: ServerResponse, ceiling: number): Reservation {
    const declared = req.headers["content-length"];
    let assumed = ceiling;
    if (declared !== undefined) {
      assumed = Number(declared);
      if (!Number.isSafeInteger(assumed) || assumed < 0 || assumed > ceiling) {
        res.setHeader("Connection", "close");
        throw new ServiceError(413, "body-too-large", "请求体超过大小限制");
      }
    }
    const bytes = Math.max(reserveFloor, assumed);
    if (bytes + this.allocated > aggregateBytes) {
      res.setHeader("Retry-After", "1");
      res.setHeader("Connection", "close");
      throw new ServiceError(503, "intake-busy", "服务正在接收其他输入，请使用原标识重试");
    }
    this.allocated += bytes;
    return {
      bytes: assumed,
      release: () => { this.allocated -= bytes; },
    };
  }

  async process<T>(
    req: IncomingMessage,
    res: ServerResponse,
    ceiling: number,
    execute: (body: unknown) => T,
  ): Promise<T> {
    const space = this.reserve(req, res, ceiling);
    try {
      const data = await readJson(req, res, space.bytes);
      if (req.aborted || res.destroyed) {
        throw new ServiceError(400, "client-disconnected", "发送方已断开连接");
      }
      return execute(data);
    } finally {
      space.release();
    }
  }
}
