import { expect, test } from "bun:test";
import {
  createPushLifecycle,
  memoryPushFanoutClaimStore,
  memoryPushSubscriptionStore,
  inspectDispatchReadiness,
} from "../src";
test("a transient receipt error never resends an accepted notification", async () => {
  let calls = 0;
  const claims = memoryPushFanoutClaimStore();
  const lifecycle = createPushLifecycle({
    synthetic: true,
    store: memoryPushSubscriptionStore(),
    claimStore: {
      ...claims,
      complete: async () => {
        throw Object.assign(new Error("PRIVATE"), { status: 503 });
      },
    },
    adapterFor: () => ({
      name: "test",
      send: async () => {
        calls++;
        return { at: 1, provider: "test" };
      },
    }),
    retryDelay: async () => {},
  });
  await lifecycle.register({
    tenant: "PRIVATE",
    userId: "u",
    deviceId: "d",
    platform: "fcm",
    token: "PRIVATE",
  });
  const send = () =>
    lifecycle.send(
      { tenant: "PRIVATE", userId: "u" },
      { body: "PRIVATE", idempotencyKey: "k" },
    );
  const first = await send(),
    replay = await send();
  expect(first.indeterminate).toBe(1);
  expect(replay.indeterminate).toBe(1);
  expect(calls).toBe(1);
  const input = {
    observedAt: Date.now(),
    providers: [
      {
        ready: false,
        checks: [
          { id: "signed-webhooks", detail: "PRIVATE", status: "fail" as const },
        ],
      },
    ],
    fanouts: [first, replay],
  };
  const report = inspectDispatchReadiness(input);
  expect(report).toMatchObject({
    failures: 1,
    webhookFailures: 1,
    indeterminate: 2,
    retries: 0,
  });
  expect(JSON.stringify(report)).not.toContain("PRIVATE");
  expect(() =>
    inspectDispatchReadiness({ ...input, fanouts: [{ ...first, failed: 1 }] }),
  ).toThrow();
});
test("non-retryable rejections count exactly one attempt", async () => {
  const lifecycle = createPushLifecycle({
    synthetic: true,
    store: memoryPushSubscriptionStore(),
    adapterFor: () => ({
      name: "test",
      send: async () => {
        throw new Error("no");
      },
    }),
  });
  await lifecycle.register({
    tenant: "a",
    userId: "u",
    deviceId: "d",
    platform: "fcm",
    token: "t",
  });
  const result = await lifecycle.send(
    { tenant: "a", userId: "u" },
    { body: "test" },
  );
  expect(result.outcomes[0]).toMatchObject({ attempts: 1, status: "failed" });
});
