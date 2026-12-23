import { expect, test } from "bun:test";
import { SQL } from "bun";
import {
  createDispatcher,
  lookupEmailReceipt,
  createPushLifecycle,
  memoryPushSubscriptionStore,
  consumeNativePushPermit,
  consumeDispatchPermit,
  createPostgresDispatchLedger,
  DISPATCH_SCHEMA_SQL,
  type DispatchProtection,
  type DispatchRecord,
} from "../src";

const receipt = { provider: "offline", at: 1, id: "verified" };
const target = { tenant: "t", userId: "u" };
test("unprotected calls and forged permits fail", () => {
  expect(() => createDispatcher({} as never)).toThrow();
  expect(() => consumeDispatchPermit({}, "offline")).toThrow();
});
test("policy and caller changes cannot redirect an approved message", async () => {
  const input = {
    to: { transport: "sms" as const, address: "approved" },
    content: { kind: "text" as const, text: "ok" },
  };
  let dest = "";
  const result = createDispatcher({
    synthetic: true,
    policies: [
      {
        name: "test",
        evaluate: async ({ message }) => {
          (message as typeof input).to.address = "altered";
          return { allowed: true };
        },
      },
    ],
    messaging: {
      name: "offline",
      send: async (m) => {
        dest = m.to.address;
        return {
          ...receipt,
          delivery: { requestedTransport: "sms", attempts: [] },
        };
      },
    },
  }).messaging(input);
  input.to.address = "changed";
  await result;
  expect(dest).toBe("approved");
});
test.skipIf(!process.env.DISPATCH_TEST_DATABASE_URL)(
  "Postgres freezes fanout, quarantines lost acknowledgements and enforces reviewed recovery",
  async () => {
    const db = new SQL(process.env.DISPATCH_TEST_DATABASE_URL!);
    try {
      await db.unsafe(DISPATCH_SCHEMA_SQL).simple();
      const objects = new Map<string, DispatchRecord>();
      const account = crypto.randomUUID();
      const ledger = createPostgresDispatchLedger({
        account,
        tenant: "t",
        runner: {
          transaction: async (fn) =>
            db.begin(async (tx) =>
              fn({
                query: async (q, args) => {
                  const rows = await tx.unsafe(q, [...(args ?? [])] as never);
                  return { rows, rowCount: rows.count };
                },
              }),
            ) as never,
        },
        results: {
          save: async (k, v) => {
            objects.set(k, v);
          },
          load: async (k) => objects.get(k)!,
        },
        verifyReview: async (r) => r.evidence === "proof",
      });
      let evidence = true,
        allowed = true,
        attempts = 0;
      const protection: DispatchProtection = {
        account,
        tenant: "t",
        cutover: "new",
        ledger,
        authorize: async () => allowed,
        preferences: { verify: async () => true },
        retriesDisabled: async () => true,
        approve: async ({ tenant, account, businessKey, fingerprint }) => ({
          tenant,
          account,
          businessKey,
          fingerprint,
          expiresAt: Date.now() + 30000,
          authorizationId: crypto.randomUUID(),
        }),
        verifyAcceptance: async (a) => evidence && a.provider === "offline",
      };
      const store = memoryPushSubscriptionStore();
      protection.native = {
        verifyRegistration: async () => true,
        capture: {
          save: async () => {},
          load: async () => {
            throw Error();
          },
        },
      };
      const push = createPushLifecycle({
        protection,
        store,
        adapterFor: () => ({
          name: "apns",
          nativeRoute: "apns:test",
          send: async (m) => {
            const permit = consumeNativePushPermit(m, "apns", "apns:test");
            expect(() =>
              consumeNativePushPermit(m, "apns", "apns:test"),
            ).toThrow();
            return permit.dispatch(async () => {
              attempts++;
              throw Object.assign(Error("private"), { status: 408 });
            });
          },
        }),
      });
      const first = await push.register({
        ...target,
        deviceId: "1",
        platform: "apns",
        route: "apns:test",
        token: "original",
      });
      const send = (body = "test") =>
        push.send(target, { body, idempotencyKey: "new:push" });
      expect((await send()).indeterminate).toBe(1);
      await push.register({
        ...target,
        deviceId: "2",
        platform: "apns",
        route: "apns:test",
        token: "new",
      });
      expect((await send()).targeted).toBe(1);
      await expect(send("changed")).rejects.toThrow();
      expect(attempts).toBe(1);
      await push.register({
        ...target,
        id: first.id,
        expectedRevision: first.revision,
        deviceId: "1",
        platform: "apns",
        route: "apns:test",
        token: "replacement",
      });
      expect((await send()).indeterminate).toBe(1);
      const pending = await ledger.pending();
      expect(pending.length).toBe(1);
      const row = pending[0]!;
      const review = {
        businessKey: row.event.eventId,
        reviewId: row.reviewId,
        actor: "admin",
        reason: "worker stopped",
        decision: "no-effect" as const,
      };
      await expect(
        ledger.resolve({ ...review, evidence: "bad" }),
      ).rejects.toThrow();
      await ledger.resolve({ ...review, evidence: "proof" });
      await send();
      expect(attempts).toBe(1);
      let sent = 0;
      const mail = createDispatcher({
        protection,
        onError: () => {},
        email: {
          name: "offline",
          send: async () => {
            sent++;
            return receipt;
          },
        },
      });
      const input = {
        tenant: "t",
        idempotencyKey: "new:mail",
        to: "offline@example.invalid",
        subject: "test",
      };
      expect(
        await lookupEmailReceipt(
          protection,
          "offline",
          input,
          async () => true,
        ),
      ).toBeUndefined();
      await Promise.allSettled([mail.email(input), mail.email(input)]);
      expect(await mail.email(input)).toEqual(receipt);
      expect(
        (
          await lookupEmailReceipt(
            protection,
            "offline",
            input,
            async () => true,
          )
        )?.kind,
      ).toBe("accepted");
      await expect(
        lookupEmailReceipt(
          protection,
          "offline",
          { ...input, subject: "other" },
          async () => true,
        ),
      ).rejects.toThrow();
      await expect(
        lookupEmailReceipt(protection, "offline", input, async () => false),
      ).rejects.toThrow();
      expect(sent).toBe(1);
      await expect(
        mail.email({ ...input, subject: "other" }),
      ).rejects.toThrow();
      allowed = false;
      await expect(mail.email(input)).rejects.toThrow();
      allowed = true;
      evidence = false;
      for (let i = 0; i < 2; i++)
        await expect(
          mail.email({ ...input, idempotencyKey: "new:lost" }),
        ).rejects.toThrow();
      expect(sent).toBe(2);
      evidence = true;
      let blocked = true;
      protection.preferences.verify = async (r) =>
        r.recipients.every(
          (x) => !blocked || x.destination !== "private@example.invalid",
        );
      const group = {
        ...input,
        bcc: "private@example.invalid",
        idempotencyKey: "new:blocked",
      };
      await expect(mail.email(group)).rejects.toThrow();
      blocked = false;
      await expect(mail.email(group)).rejects.toThrow();
      expect(sent).toBe(2);
      await mail.email({ ...group, idempotencyKey: "new:approved" });
      expect(sent).toBe(3);
    } finally {
      await db.close();
    }
  },
);
test("only a trusted refusal can switch routes and every route needs fresh permission", async () => {
  let allow = true,
    decline = false;
  const calls: string[] = [];
  const protection: DispatchProtection = {
    tenant: "t",
    account: "a",
    cutover: "new",
    ledger: { durable: true, execute: async (_, run) => run("mock") },
    authorize: async (a) =>
      !("provider" in a) || a.provider !== "backup" || allow,
    preferences: { verify: async () => true },
    retriesDisabled: async () => true,
    approve: async ({ tenant, account, businessKey, fingerprint }) => ({
      tenant,
      account,
      businessKey,
      fingerprint,
      expiresAt: Date.now() + 5000,
      authorizationId: crypto.randomUUID(),
    }),
    verifyAcceptance: async () => true,
  };
  const d = createDispatcher({
    protection,
    onError: () => {},
    messaging: {
      name: "first",
      isFailoverEligible: () => decline,
      send: async () => {
        calls.push("first");
        throw Error("private");
      },
    },
    messagingFailover: {
      backups: [
        {
          adapter: {
            name: "backup",
            send: async () => {
              calls.push("backup");
              return {
                provider: "backup",
                at: 1,
                delivery: { requestedTransport: "sms", attempts: [] },
              };
            },
          },
        },
      ],
    },
  });
  const run = () =>
    d.messaging({
      tenant: "t",
      idempotencyKey: "new:" + crypto.randomUUID(),
      to: { address: "x", transport: "sms" },
      content: { kind: "text", text: "ok" },
    });
  await expect(run()).rejects.toThrow("review");
  decline = true;
  allow = false;
  await expect(run()).rejects.toThrow();
  allow = true;
  expect((await run()).provider).toBe("backup");
  expect(calls).toEqual(["first", "first", "first", "backup"]);
});
