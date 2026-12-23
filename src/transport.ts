import { request } from "node:https";
import { digest } from "./protection";
import type { DispatchAttempt, DispatchResult } from "./index";
import type { TransactionRunner } from "@absolutejs/reliability";
import type { DispatchCodec } from "./inbox";
const fail = () => Error("Dispatch transport or evidence rejected");
export function assertDispatchBody(raw: string, limit = 1048576) {
  if (
    typeof raw !== "string" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 1048576 ||
    Buffer.byteLength(raw) > limit
  )
    throw fail();
  return raw;
}
export async function readDispatchBody(req: Request, limit = 1048576) {
  assertDispatchBody("", limit);
  if (Number(req.headers.get("content-length")) > limit) {
    void req.body?.cancel().catch(() => {});
    throw fail();
  }
  if (!req.body) return "";
  const reader = req.body.getReader(),
    chunks: Uint8Array[] = [];
  let total = 0,
    timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => {});
  }, 10000);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (timedOut || req.signal.aborted) throw fail();
      if (done) break;
      total += value.byteLength;
      if (total > limit || chunks.length >= 8192) throw fail();
      chunks.push(value.slice());
    }
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      Buffer.concat(chunks),
    );
  } catch {
    void reader.cancel().catch(() => {});
    throw fail();
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}
export type DispatchWire = {
  url: string;
  authorization: string;
  body?: string;
  headers?: Record<string, string>;
  media?: boolean;
};
export type DispatchFixture = {
  synthetic: true;
  respond: (request: DispatchWire) => Promise<Uint8Array>;
};
/** One connection and one request. No redirects, response decompression or retry middleware. */
export async function dispatchWire(
  input: DispatchWire,
  fixture?: DispatchFixture,
): Promise<Buffer> {
  try {
    const u = new URL(input.url);
    if (
      !["https://api.twilio.com", "https://api.resend.com"].includes(
        u.origin,
      ) ||
      u.username ||
      u.password ||
      u.hash
    )
      throw fail();
    if (input.body !== undefined) assertDispatchBody(input.body);
    const limit = input.media ? 5242880 : 1048576;
    if (fixture) {
      if (fixture.synthetic !== true) throw fail();
      const bytes = await fixture.respond({
        ...input,
        authorization: "fixture",
      });
      if (bytes.length > limit) throw fail();
      return Buffer.from(bytes);
    }
    return await new Promise<Buffer>((resolve, reject) => {
      const req = request(
        u,
        {
          agent: false,
          method: input.body === undefined ? "GET" : "POST",
          headers: {
            ...input.headers,
            Authorization: input.authorization,
            ...(input.body === undefined
              ? {}
              : { "Content-Length": String(Buffer.byteLength(input.body)) }),
          },
        },
        (res) => {
          if (
            !res.statusCode ||
            res.statusCode < 200 ||
            res.statusCode >= 300 ||
            Number(res.headers["content-length"]) > limit
          ) {
            res.destroy();
            return reject(fail());
          }
          let n = 0;
          const chunks: Buffer[] = [];
          res
            .on("error", () => reject(fail()))
            .on("aborted", () => reject(fail()))
            .on("data", (chunk: Buffer) => {
              n += chunk.length;
              if (n > limit || chunks.length >= 8192) {
                res.destroy();
                reject(fail());
                return;
              }
              chunks.push(chunk);
            })
            .on("end", () =>
              res.complete ? resolve(Buffer.concat(chunks)) : reject(fail()),
            );
        },
      );
      const timer = setTimeout(() => {
        req.destroy();
        reject(fail());
      }, 15000);
      req
        .on("error", () => reject(fail()))
        .on("close", () => clearTimeout(timer));
      req.end(input.body);
    });
  } catch {
    throw fail();
  }
}
export async function dispatchJson(
  input: DispatchWire,
  fixture?: DispatchFixture,
): Promise<Record<string, unknown>> {
  try {
    const result = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        await dispatchWire(input, fixture),
      ),
    );
    if (!result || typeof result !== "object" || Array.isArray(result))
      throw fail();
    return result;
  } catch {
    throw fail();
  }
}
export const DISPATCH_CAPTURE_SQL =
  "CREATE TABLE IF NOT EXISTS absolute_dispatch_capture(binding text PRIMARY KEY, provider_ref text UNIQUE NOT NULL, sealed text NOT NULL)";
export type DispatchCapture = {
  save(a: DispatchAttempt, r: DispatchResult): Promise<void>;
  load(a: DispatchAttempt): Promise<DispatchResult>;
};
export function createPostgresDispatchCapture(
  runner: TransactionRunner,
  codec: DispatchCodec,
): DispatchCapture {
  const binding = (a: DispatchAttempt) => digest(["capture", a]);
  return {
    async save(a, r) {
      const key = binding(a),
        json = JSON.stringify(r),
        ref = digest([a.provider, a.account, r.id]);
      if (!r.id || a.provider !== r.provider) throw fail();
      const sealed = await codec.seal(key, json);
      if (
        !sealed ||
        sealed === json ||
        (await codec.open(key, sealed)) !== json
      )
        throw fail();
      await runner.transaction(async (tx) => {
        await tx.query(
          "INSERT INTO absolute_dispatch_capture VALUES ($1,$2,$3)",
          [key, ref, sealed],
        );
      });
    },
    async load(a) {
      const key = binding(a);
      const row = await runner.transaction(
        async (tx) =>
          (
            await tx.query(
              "SELECT sealed FROM absolute_dispatch_capture WHERE binding=$1",
              [key],
            )
          ).rows[0],
      );
      if (typeof row?.sealed !== "string") throw fail();
      return JSON.parse(await codec.open(key, row.sealed));
    },
  };
}
