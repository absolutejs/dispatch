import { expect, test } from "bun:test";
import { SQL } from "bun";
import {
  createPushLifecycle,
  consumeNativePushPermit,
  memoryPushSubscriptionStore,
  createPostgresPushAcknowledgements,
  PUSH_ACK_SCHEMA_SQL,
  createPostgresDispatchCapture,
  DISPATCH_CAPTURE_SQL,
  recoverNativePush,
  type DispatchProtection,
  type DispatchAttempt,
  type NativePushResponse,
  type NativePushPermit,
} from "../src";
const route = "apns:team:app:sandbox",
  target = { tenant: "t", userId: "u" },
  input = {
    ...target,
    route,
    token: "old",
    deviceId: "d",
    platform: "apns" as const,
  };
function fixture() {
  const store = memoryPushSubscriptionStore(),
    saved = new Map();
  let attempt!: DispatchAttempt,
    count = 0,
    allowed = true,
    fail = false;
  const p: DispatchProtection = {
    tenant: "t",
    account: "acct",
    cutover: "new",
    ledger: { durable: true, execute: (_, run) => run("fixture") },
    authorize: async (a) => {
      if ("provider" in a) attempt = a;
      return allowed;
    },
    approve: async (ctx) => ({
      ...ctx,
      authorizationId: "grant",
      expiresAt: Date.now() + 30000,
    }),
    verifyAcceptance: async () => true,
    preferences: { verify: async () => true },
    retriesDisabled: async () => true,
    native: {
      verifyRegistration: async () => true,
      capture: {
        save: async (a, r) => {
          saved.set(JSON.stringify(a), r);
        },
        load: async (a) => saved.get(JSON.stringify(a)),
      },
    },
  };
  let reply: (g: NativePushPermit) => NativePushResponse = (g) => ({
    id: g.uuid,
    status: 200,
  });
  const push = createPushLifecycle({
    protection: p,
    store: {
      ...store,
      retire: async (x) => {
        if (fail) throw Error();
        return store.retire!(x);
      },
    },
    adapterFor: () => ({
      name: "apns",
      nativeRoute: route,
      send: async (m) => {
        const permit = consumeNativePushPermit(m, "apns", route);
        if (m.body === "revoke") allowed = false;
        return permit.dispatch(async () => {
          count++;
          return reply(permit);
        });
      },
    }),
  });
  return {
    p,
    store,
    push,
    attempt: () => attempt,
    count: () => count,
    fail: () => {
      fail = true;
    },
    reply: (r: typeof reply) => {
      reply = r;
    },
    send: (body = "test") =>
      push.send(target, { body, idempotencyKey: "new:one" }),
  };
}
test("native admission and last permission check", async () => {
  const f = fixture();
  await expect(
    f.push.register({ ...input, route: undefined }),
  ).rejects.toThrow();
  await f.push.register(input);
  expect((await f.send("revoke")).indeterminate).toBe(1);
  expect(f.count()).toBe(0);
});
test("APNs ambiguous responses never retire or retry", async () => {
  for (const reply of [
    { status: 200 },
    { id: "wrong", status: 200 },
    { status: 410, reason: "Unregistered", timestamp: 1 },
    { status: 410, reason: "BadDeviceToken", timestamp: Date.now() },
  ]) {
    const f = fixture();
    await f.push.register(input);
    f.reply((g) => (reply.status === 200 ? reply : { id: g.uuid, ...reply }));
    const result = await f.send();
    expect(result.indeterminate).toBe(1);
    expect(result.outcomes[0]?.attempts).toBe(1);
    expect(f.count()).toBe(1);
    expect(f.store.inspect()[0]?.enabled).toBe(true);
  }
});
test("retirement resumes only against the exact registration", async () => {
  for (const replace of [true, false]) {
    const f = fixture();
    const s = await f.push.register(input);
    f.fail();
    f.reply((g) => ({
      id: g.uuid,
      status: 410,
      reason: "Unregistered",
      timestamp: Date.now(),
    }));
    expect((await f.send()).indeterminate).toBe(1);
    if (replace)
      await f.push.register({
        ...input,
        id: s.id,
        expectedRevision: s.revision,
      });
    expect((await recoverNativePush(f.p, f.attempt(), f.store)).status).toBe(
      replace ? "superseded" : "retired",
    );
    expect(f.store.inspect()[0]?.enabled).toBe(replace);
    expect(f.count()).toBe(1);
  }
});
test.skipIf(!process.env.DISPATCH_TEST_DATABASE_URL)(
  "verified device acknowledgements bind acceptance and reject conflicting evidence",
  async () => {
    const db = new SQL(process.env.DISPATCH_TEST_DATABASE_URL!);
    try {
      await db
        .unsafe(PUSH_ACK_SCHEMA_SQL + ";" + DISPATCH_CAPTURE_SQL)
        .simple();
      const f = fixture();
      const runner: Parameters<typeof createPostgresDispatchCapture>[0] = {
        transaction: (fn) =>
          db.begin(async (tx) =>
            fn({
              query: async (q, args) => {
                const rows = await tx.unsafe(q, [...(args ?? [])] as never);
                return { rows, rowCount: rows.count };
              },
            }),
          ) as never,
      };
      const values = new Map();
      f.p.native!.capture = createPostgresDispatchCapture(runner, {
        seal: async (k, v) => {
          values.set(k, v);
          return k;
        },
        open: async (k) => values.get(k),
      });
      await f.push.register(input);
      const result = await f.send();
      expect(result.accepted).toBe(1);
      expect(result.delivered).toBe(0);
      const a = f.attempt(),
        r = await recoverNativePush(f.p, a, f.store),
        key = r.receipt.push.key;
      const ack = createPostgresPushAcknowledgements({
        runner,
        protection: f.p,
        verifyDevice: async (v) => v.evidence !== "denied",
      });
      await expect(ack(a, key, "denied")).rejects.toThrow();
      await expect(ack(a, "other", "ok")).rejects.toThrow();
      const first = await ack(a, key, "ok");
      expect(first.status).toBe("delivered");
      expect(await ack(a, key, "ok")).toEqual(first);
      await expect(ack(a, key, "changed")).rejects.toThrow();
    } finally {
      await db.close();
    }
  },
);
test("web registrations fence account switches, stale removal and endpoint reuse", async () => {
  const { p, push } = fixture();
  const web = {
    ...target,
    platform: "webpush" as const,
    route: "webpush:test",
    subscription: {
      endpoint: "https://push.example/a",
      keys: { auth: "abc", p256dh: "abc" },
    },
  };
  const first = await push.registerInstallation(web);
  await expect(
    push.registerInstallation({ ...web, userId: "other" }),
  ).rejects.toThrow();
  const current = {
    ...target,
    installationId: first.installationId,
    expectedRevision: first.subscription.revision,
  };
  const race = await Promise.allSettled(
    [1, 2].map(() => push.registerInstallation({ ...web, ...current })),
  );
  expect(race.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  p.native!.verifyRemoval = async () => true;
  await expect(push.removeInstallation(current)).rejects.toThrow();
  const won = race.find((x) => x.status === "fulfilled")!;
  await push.removeInstallation({
    ...current,
    expectedRevision: won.value.subscription.revision,
  });
  await expect(push.registerInstallation(web)).rejects.toThrow();
});
