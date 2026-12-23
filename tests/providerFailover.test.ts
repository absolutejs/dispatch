import { expect, test } from "bun:test";
import { createMemoryIdempotentOperationStore } from "@absolutejs/reliability";
import {
  createDispatcher,
  type MessagingAdapter,
  type MessagingMessage,
} from "../src";

const message: MessagingMessage = {
  to: { transport: "sms", address: "+15555550123" },
  content: { kind: "text", text: "hi" },
};
function setup() {
  const calls: string[] = [];
  const declined = new Error("declined");
  const primary: MessagingAdapter = {
    name: "primary",
    send: async () => {
      calls.push("primary");
      throw declined;
    },
    isFailoverEligible: (error) => error === declined,
  };
  const backup: MessagingAdapter = {
    name: "backup",
    send: async () => {
      calls.push("backup");
      return {
        provider: "backup",
        at: 1,
        id: "42",
        delivery: { requestedTransport: "sms", attempts: [] },
      };
    },
  };
  const config = {
    synthetic: true as const,
    messaging: primary,
    messagingFailover: {
      backups: [{ adapter: backup }],
      idempotency: {
        scope: "test",
        store:
          createMemoryIdempotentOperationStore<
            Awaited<ReturnType<MessagingAdapter["send"]>>
          >(),
      },
    },
    onError: () => {},
  };
  return { calls, primary, config };
}
test("authorizes each provider and replays a keyed success after restart", async () => {
  const { config, calls } = setup();
  const authorized: string[] = [];
  const dispatcher = createDispatcher({
    ...config,
    policies: [
      {
        name: "audit",
        evaluate: ({ adapter }) => {
          authorized.push(adapter);
          return { allowed: true };
        },
      },
    ],
  });
  const keyed = { ...message, idempotencyKey: "first" };
  const result = await dispatcher.messaging(keyed);
  expect(result.providerAttempts).toEqual([
    { provider: "primary", outcome: "declined" },
    { provider: "backup", outcome: "accepted" },
  ]);
  expect(await createDispatcher(config).messaging(keyed)).toEqual(result);
  expect(authorized).toEqual(calls);
  expect(calls).toEqual(["primary", "backup"]);
  expect(dispatcher.metrics().sent).toBe(1);
  await expect(
    createDispatcher(config).messaging({
      ...keyed,
      tenant: undefined,
      content: { kind: "text", text: "changed" },
    }),
  ).rejects.toThrow("conflict");
});
test("unknown error stops, and keyed replay cannot resend", async () => {
  const { primary, config, calls } = setup();
  primary.send = async () => {
    calls.push("primary");
    throw new Error("timeout");
  };
  const d = createDispatcher(config),
    keyed = { ...message, idempotencyKey: "k" };
  await expect(d.messaging(keyed)).rejects.toThrow("timeout");
  await expect(d.messaging(keyed)).rejects.toThrow("indeterminate");
  expect(calls).toEqual(["primary"]);
});
test("denied backup, filtered route and disabled routing never send on backup", async () => {
  const { config, calls } = setup();
  const d = createDispatcher({
    ...config,
    policies: [
      {
        name: "policy",
        evaluate: ({ adapter }) =>
          adapter === "backup"
            ? { allowed: false, code: "denied", reason: "disabled" }
            : { allowed: true },
      },
    ],
  });
  await expect(d.messaging(message)).rejects.toThrow("disabled");
  await expect(
    createDispatcher({
      ...config,
      messagingFailover: {
        backups: [
          {
            adapter: config.messagingFailover.backups[0]!.adapter,
            when: () => false,
          },
        ],
      },
    }).messaging(message),
  ).rejects.toThrow("declined");
  await expect(
    createDispatcher({ ...config, messagingFailover: undefined }).messaging(
      message,
    ),
  ).rejects.toThrow("declined");
  expect(calls).toEqual(["primary", "primary", "primary"]);
});

test("failover validates the lease before sending and fences late acknowledgements", async () => {
  const { config, calls } = setup();
  const keyed = { ...message, idempotencyKey: "late" };
  const dispatcher = (leaseMs: number) =>
    createDispatcher({
      ...config,
      messagingFailover: {
        ...config.messagingFailover,
        idempotency: { ...config.messagingFailover.idempotency, leaseMs },
      },
    });
  await expect(dispatcher(0).messaging(keyed)).rejects.toThrow("leaseMs");
  expect(calls).toHaveLength(0);
  const store = config.messagingFailover.idempotency.store;
  const complete = store.complete;
  store.complete = (id, token, result) =>
    complete(id, token, result, Date.now() + 60001);
  await expect(dispatcher(60000).messaging(keyed)).rejects.toThrow("expired");
  await expect(dispatcher(60000).messaging(keyed)).rejects.toThrow(
    "indeterminate",
  );
  expect(calls).toEqual(["primary", "backup"]);
});
