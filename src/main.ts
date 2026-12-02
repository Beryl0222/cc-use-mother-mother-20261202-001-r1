import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Ledger } from "./ledger/database.js";
import { positiveParameter, ScreeningDesk } from "./ledger/screening.js";
import { createScreeningServer } from "./transport/server.js";

const host = process.env.FRAME_HOST ?? "127.0.0.1";
const port = positiveParameter(process.env.FRAME_PORT ?? process.env.PORT ?? "8080", "FRAME_PORT", 65535);
const database = resolve(process.env.FRAME_DATABASE ?? "./var/frames.sqlite");
mkdirSync(dirname(database), { recursive: true });
const ledger = new Ledger(database);
const server = createScreeningServer(new ScreeningDesk(ledger));

server.once("error", (error) => {
  ledger.close();
  console.error("片迹监听失败", error);
  process.exitCode = 1;
});
server.listen(port, host, () => {
  console.log(`片迹正在监听 ${host}:${port}`);
});

let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  server.close((error) => {
    ledger.close();
    if (error) {
      console.error("片迹关闭失败", error);
      process.exitCode = 1;
    }
  });
  server.closeIdleConnections();
};

process.on("SIGINT", stop);
process.on("SIGTERM", stop);
