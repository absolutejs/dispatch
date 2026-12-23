import { expect, test } from "bun:test";
import { SQL } from "bun";
import {
  createPostgresDispatchInbox,
  DISPATCH_INBOX_SCHEMA_SQL,
  createPostgresDispatchCapture,
  DISPATCH_CAPTURE_SQL,
  readDispatchBody,
  type DispatchAttempt,
} from "../src";
import type { TransactionRunner } from "@absolutejs/reliability";
test("chunked requests stop at limit", async () => {
  let reads = 0;
  const req = new Request("https://example.invalid", {
    method: "POST",
    body: new ReadableStream({
      pull(c) {
        reads++;
        c.enqueue(new Uint8Array(256));
        if (reads === 100) c.close();
      },
    }),
  });
  await expect(readDispatchBody(req, 300)).rejects.toThrow();
  expect(reads).toBeLessThan(100);
});
test.skipIf(!process.env.DISPATCH_TEST_DATABASE_URL)(
  "scoped atomic inbox, lost completion, reviewed confirmation and private receipts",
  async () => {
    const db = new SQL(process.env.DISPATCH_TEST_DATABASE_URL!);
    try {
      await db
        .unsafe(DISPATCH_INBOX_SCHEMA_SQL + ";" + DISPATCH_CAPTURE_SQL)
        .simple();
      let allowed = true,
        lost = false;
      const runner: TransactionRunner = {
        transaction: async (fn) =>
          db.begin(async (tx) =>
            fn({
              query: async (q, args) => {
                if (
                  lost &&
                  q.startsWith("DELETE FROM absolute_dispatch_private")
                )
                  throw Error("lost");
                const rows = await tx.unsafe(q, [...(args ?? [])] as never);
                return { rows, rowCount: rows.count };
              },
            }),
          ) as never,
      };
      const vault = new Map<string, string>();
      const codec = {
        seal: async (k: string, v: string) => {
          const id = crypto.randomUUID();
          vault.set(k + id, v);
          return id;
        },
        open: async (k: string, v: string) => vault.get(k + v)!,
      };
      const tenant = crypto.randomUUID();
      const make = (stream = "one") =>
        createPostgresDispatchInbox({
          runner,
          codec,
          scope: { tenant, account: "a", stream, provider: "test" },
          authorize: async () => allowed,
          verifyReview: async (r) => r.evidence === "proof",
        });
      const inbox = make(),
        e = { id: "1", value: { text: "private" } };
      const submit = (id: string) => inbox.admit("test", "a", [{ ...e, id }]);
      await expect(inbox.admit("test", "wrong", [e])).rejects.toThrow();
      await submit("1");
      await make("other").admit("test", "a", [e]);
      await expect(
        inbox.admit("test", "a", [
          { ...e, id: "2" },
          { id: "1", value: { text: "change" } },
        ]),
      ).rejects.toThrow();
      let calls = 0;
      const handle = async () => {
        calls++;
      };
      allowed = false;
      await expect(inbox.drain("test", handle)).rejects.toThrow();
      allowed = true;
      lost = true;
      await expect(inbox.drain("test", handle)).rejects.toThrow();
      lost = false;
      expect(await make().drain("test", handle)).toBe(0);
      const [pending] = await make().pending();
      expect(pending!.value).toEqual(e.value);
      const review = {
        eventId: pending!.eventId,
        reviewId: pending!.reviewId,
        actor: "operator",
        reason: "confirmed",
        decision: "confirm" as const,
      };
      await expect(
        inbox.resolve({ ...review, evidence: "invalid" }),
      ).rejects.toThrow();
      await inbox.resolve({ ...review, evidence: "proof" });
      expect(await submit("1")).toEqual(["duplicate"]);
      expect(calls).toBe(1);
      expect(await make("other").drain("test", handle)).toBe(1);
      expect(
        (await db.unsafe("SELECT * FROM absolute_dispatch_private")).length,
      ).toBe(0);
      await submit("3");
      await Promise.all([
        inbox.drain("test", handle),
        make().drain("test", handle),
      ]);
      expect(calls).toBe(3);
      await expect(
        inbox.admit("test", "a", [{ ...e, id: "4" }], async () => {
          throw Error("uncertain");
        }),
      ).rejects.toThrow();
      const [item] = await inbox.pending();
      await inbox.resolve({
        ...review,
        reviewId: item!.reviewId,
        eventId: item!.eventId,
        evidence: "proof",
        decision: "no-effect",
      });
      expect(await inbox.drain("test", handle)).toBe(1);
      const capture = createPostgresDispatchCapture(runner, codec),
        attempt = {
          provider: "test",
          account: "a",
          authorizationId: tenant,
        } as DispatchAttempt;
      const result = { provider: "test", at: Date.now(), id: tenant };
      await capture.save(attempt, result);
      expect(await capture.load(attempt)).toEqual(result);
      await expect(
        capture.load({ ...attempt, account: "other" }),
      ).rejects.toThrow();
      await expect(
        capture.save({ ...attempt, authorizationId: "other" }, result),
      ).rejects.toThrow();
    } finally {
      await db.close();
    }
  },
);
