import { expect, test } from "bun:test";
import { createDispatcher, consumeDispatchPermit } from "../src";
import { dispatchFailureKind } from "../src/healthLog";

/* A protected dispatcher whose send, or ledger, fails with `failure`. */
const failingWith = (failure: Error, where: "ledger" | "provider") =>
  createDispatcher({
    onError: () => {},
    email: {
      name: "offline",
      send: async (message) => {
        consumeDispatchPermit(message, "offline");
        throw failure;
      },
    },
    protection: {
      tenant: "t",
      account: "a",
      cutover: "v1",
      ledger: {
        durable: true,
        execute: async (_request, run) => {
          if (where === "ledger") throw failure;
          return run("key");
        },
      },
      preferences: { verify: async () => true },
      authorize: async () => true,
      retriesDisabled: async () => true,
      verifyAcceptance: async () => true,
      approve: async ({ tenant, account, businessKey, fingerprint }) => ({
        tenant,
        account,
        businessKey,
        fingerprint,
        authorizationId: crypto.randomUUID(),
        expiresAt: Date.now() + 30_000,
      }),
    },
  })
    .email({
      to: "a@example.com",
      from: "b@example.com",
      subject: "Hi",
      text: "Hi",
      tenant: "t",
      idempotencyKey: "v1:1",
    })
    .then(
      () => undefined,
      (error: unknown) => error,
    );

test("a failed protected send keeps the provider's error", async () => {
  const refusal = new Error("the reason");
  const error = await failingWith(refusal, "provider");
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).cause).toBe(refusal);
});

test("the health check reads what went wrong underneath", async () => {
  const kindOf = async (failure: Error, where: "ledger" | "provider") =>
    dispatchFailureKind(await failingWith(failure, where));
  const hinted = (dispatchFailure: string) =>
    Object.assign(new Error("no"), { dispatchFailure });

  expect(await kindOf(hinted("person"), "provider")).toBeNull();
  expect(await kindOf(hinted("credentials"), "provider")).toBe("credentials");
  expect(
    await kindOf(Object.assign(new Error("x"), { status: 503 }), "provider"),
  ).toBe("down");
  // The provider was never asked.
  expect(
    await kindOf(new Error("Tool busy or awaiting review"), "ledger"),
  ).toBeNull();
});
