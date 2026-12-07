// A local Postgres for tests: PGlite (real Postgres compiled to WebAssembly) behind a network port.
// PGlite has one session, so connections take turns, and each turn starts by becoming the user that
// connection signed in as. A test connection therefore has exactly that user's rights.
import { createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";

const message = (type: string, body: Buffer) => {
  const header = Buffer.alloc(5);
  header.write(type);
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
};
const int32 = (value: number) => { const bytes = Buffer.alloc(4); bytes.writeInt32BE(value); return bytes; };
const signedIn = Buffer.concat([
  message("R", int32(0)),
  ...[["server_version", "17.0"], ["client_encoding", "UTF8"], ["standard_conforming_strings", "on"]]
    .map(([name, value]) => message("S", Buffer.from(`${name}\0${value}\0`))),
  message("K", Buffer.alloc(8)),
  message("Z", Buffer.from("I")),
]);

export async function startPostgres(port = 0) {
  const db = await PGlite.create({ extensions: { vector } });
  let holder: Socket | null = null; // Keeps its turn until its transaction ends.
  let last = "";
  const waiting: (() => void)[] = [];

  function release() {
    holder = null;
    waiting.shift()?.();
  }

  async function run(socket: Socket, user: string, messages: Buffer[]) {
    while (holder && holder !== socket) await new Promise<void>((resolve) => waiting.push(resolve));
    holder = socket;
    try {
      // The same user keeps the session's settings, as on a pooled connection.
      if (last !== user) {
        await db.exec(`RESET SESSION AUTHORIZATION; RESET ALL; SET SESSION AUTHORIZATION "${user.replaceAll('"', '""')}"`);
        last = user;
      }
      for (const part of messages) socket.write(await db.execProtocolRaw(part));
    } catch (error) {
      socket.destroy(error as Error);
    }
    if (!db.isInTransaction()) release();
  }

  const server = createServer((socket) => {
    let input = Buffer.alloc(0);
    let batch: Buffer[] = [];
    let user: string | null = null;
    let queue = Promise.resolve();
    socket.on("error", () => {});
    socket.on("close", () => {
      queue = queue.then(async () => {
        if (holder !== socket) return;
        await db.exec("ROLLBACK");
        release();
      });
    });
    socket.on("data", (data) => {
      input = Buffer.concat([input, data as Buffer]);
      while (input.length >= 5) {
        const start = user === null ? 0 : 1; // Only the first message has no type letter.
        const length = input.readInt32BE(start) + start;
        if (input.length < length) return;
        const part = input.subarray(0, length);
        input = input.subarray(length);
        if (user === null) {
          if (part.readInt32BE(4) === 80877103) { socket.write("N"); continue; } // No TLS on localhost.
          const fields = part.subarray(8).toString().split("\0");
          user = fields[fields.indexOf("user") + 1];
          socket.write(signedIn);
        } else if (part[0] === 0x58) { // X: goodbye
          socket.end();
        } else {
          batch.push(part);
          if (part[0] !== 0x51 && part[0] !== 0x53) continue; // Run at Q (query) or S (sync).
          const [ready, name] = [batch, user];
          batch = [];
          queue = queue.then(() => run(socket, name, ready));
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  server.unref(); // The test run may end without closing it.
  return {
    db,
    url: (name: string) => `postgres://${name}:test@127.0.0.1:${(server.address() as AddressInfo).port}/postgres`,
    close: async () => { server.close(); await db.close(); },
  };
}
