import { createHealthChecker } from "@absolutejs/health";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import {
  clearDispatchHealthLog,
  createDispatchHealthChecks,
  recordMessagingDelivery,
  type DispatchHealthCheckName,
  type DispatchHealthOptions,
} from "../src/health";
import {
  dispatchFailureKind,
  recordDispatchProblem,
  recordDispatchSuccess,
} from "../src/healthLog";
import {
  createDispatcher,
  createPushLifecycle,
  memoryPushFanoutClaimStore,
  memoryPushSubscriptionStore,
  type DispatcherOptions,
  type EmailAdapter,
  type MessagingAdapter,
  type MessagingEvent,
  type PushFanoutClaimStore,
  type PushSubscriptionStore,
} from "../src";

const MINUTE = 60_000;
const run = async (
  name: DispatchHealthCheckName,
  options: DispatchHealthOptions = {},
) => {
  const check = createDispatchHealthChecks({ graceMs: 0, ...options }).find(
    (candidate) => candidate.name === name,
  );
  if (!check) throw new Error(`no ${name}`);

  return check.check();
};
const failWith =
  (message: string, extra: object = {}) =>
  async (): Promise<never> => {
    throw Object.assign(new Error(message), extra);
  };
const works = async () => ({ at: 1, provider: "p" });
const emailer = (
  send: EmailAdapter["send"],
  options: Partial<Omit<DispatcherOptions, "synthetic" | "protection">> = {},
) =>
  createDispatcher({
    synthetic: true,
    email: { name: "resend", send },
    ...options,
  });
const mail = { subject: "Hi", text: "Secret", to: "ana@example.com" };
const text = {
  content: { kind: "text", text: "Secret" },
  to: { address: "+15551234567", transport: "sms" },
} as const;
const failing = async (count: number, work: () => Promise<unknown>) => {
  for (let index = 0; index < count; index += 1)
    await work().catch(() => undefined);
};

// The dispatcher warns about every failure it is made to have here.
let quiet: { mockRestore: () => void };
beforeAll(() => {
  quiet = spyOn(console, "warn").mockImplementation(() => undefined);
});
afterAll(() => quiet.mockRestore());
beforeEach(clearDispatchHealthLog);

describe("dispatch health checks", () => {
  test("pass when nothing has been sent", async () => {
    for (const check of createDispatchHealthChecks({ graceMs: 0 }))
      expect((await check.check()).status).toBe("pass");
  });

  test("describe themselves, with a group on public ones only", () => {
    const checks = createDispatchHealthChecks({
      describe: { dispatch_email: { title: "Mail" } },
      exclude: ["dispatch_audit"],
      group: "Messages",
    });
    const described = new Map(checks.map((c) => [c.name, c.describe]));
    expect(described.has("dispatch_audit")).toBe(false);
    expect(described.get("dispatch_email")).toMatchObject({
      group: "Messages",
      source: "@absolutejs/dispatch",
      title: "Mail",
    });
    expect(described.get("dispatch_failover")?.group).toBeUndefined();
  });

  test("grace passes and says what it would be", async () => {
    recordDispatchProblem("email", "resend", "credentials");
    expect(await run("dispatch_email", { graceMs: MINUTE })).toMatchObject({
      observed: { wouldBe: "fail" },
      status: "pass",
    });
  });
});

describe("sending", () => {
  test("warns, then fails three in a row, then recovers, naming nobody", async () => {
    const down = emailer(failWith("ana@example.com", { status: 503 }));
    await failing(1, () => down.email(mail));
    expect((await run("dispatch_email")).status).toBe("warn");
    await failing(2, () => down.email(mail));
    const result = await run("dispatch_email");
    expect(result.status).toBe("fail");
    expect(result.message).toContain("can't be reached");
    expect(JSON.stringify(result)).not.toMatch(/ana|Secret/u);
    await emailer(works).email(mail);
    const later = { now: () => Date.now() + 6 * MINUTE };
    expect((await run("dispatch_email", later)).status).toBe("pass");
  });

  test("a refused key, an unapproved sender and no provider fail at once", async () => {
    for (const [work, words] of [
      [emailer(failWith("API key is invalid")), "key"],
      [emailer(failWith("The x.com domain is not verified.")), "approved"],
      [emailer(failWith("x"), { email: undefined }), "no provider"],
    ] as const) {
      clearDispatchHealthLog();
      await failing(1, () => work.email(mail));
      const result = await run("dispatch_email");
      expect(result.status).toBe("fail");
      expect(result.message).toContain(words);
    }
  });

  test("one person's address never counts", async () => {
    const wrong = emailer(
      failWith("[dispatch-postmark] Postmark ErrorCode 406: inactive"),
    );
    await failing(10, () => wrong.email(mail));
    expect((await run("dispatch_email")).status).toBe("pass");
  });

  test("content the provider rejects warns only when nothing gets through", async () => {
    const rejected = emailer(failWith("Unprocessable", { status: 422 }));
    await failing(5, () => rejected.email(mail));
    expect((await run("dispatch_email")).status).toBe("pass");
    await failing(1, () => rejected.email(mail));
    expect((await run("dispatch_email")).status).toBe("warn");
  });

  test("a busy app is judged by its share, not by a few failures", async () => {
    const send = (ok: boolean) =>
      ok
        ? recordDispatchSuccess("email", "resend")
        : recordDispatchProblem("email", "resend", "down");
    for (let index = 0; index < 4_000; index += 1) send(index % 400 !== 0);
    expect((await run("dispatch_email")).status).toBe("pass");
    for (let index = 0; index < 1_000; index += 1) send(index % 5 !== 0);
    expect((await run("dispatch_email")).status).toBe("warn");
    for (let index = 0; index < 20_000; index += 1) send(index % 3 === 0);
    expect((await run("dispatch_email")).status).toBe("fail");
  });

  test("a provider that always fails can't hide behind another", async () => {
    for (let index = 0; index < 3; index += 1) {
      recordDispatchProblem("email", "postmark", "down");
      recordDispatchSuccess("email", "resend");
    }
    expect((await run("dispatch_email")).status).toBe("fail");
  });

  test("a send that never answers warns", async () => {
    let release: () => void = () => undefined;
    const pending = emailer(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ at: 1, provider: "resend" });
        }),
    ).email(mail);
    await Bun.sleep(1);
    const later = { now: () => Date.now() + 61_000 };
    expect((await run("dispatch_email", later)).status).toBe("warn");
    release();
    await pending;
    expect((await run("dispatch_email", later)).status).toBe("pass");
  });

  test("a broken error hook doesn't hide why the send failed", async () => {
    const hooked = emailer(failWith("the real reason"), {
      onError: () => {
        throw new Error("hook");
      },
    });
    await expect(hooked.email(mail)).rejects.toThrow("the real reason");
  });
});

describe("around a send", () => {
  test("an audit sink that throws straight away doesn't fail a sent message", async () => {
    const audited = emailer(works, {
      audit: {
        append: () => {
          throw new Error("audit");
        },
      },
    });
    for (let index = 0; index < 3; index += 1) await audited.email(mail);
    expect(audited.metrics()).toMatchObject({ failed: 0, sent: 3 });
    expect((await run("dispatch_audit")).status).toBe("fail");
    expect((await run("dispatch_email")).status).toBe("pass");
  });

  test("a rule that breaks counts; one that says no doesn't", async () => {
    const ruled = (evaluate: () => never | { allowed: false }) =>
      emailer(works, {
        policies: [
          {
            evaluate: () => ({ code: "c", reason: "r", ...evaluate() }),
            name: "consent",
          },
        ],
      });
    await failing(4, () => ruled(() => ({ allowed: false })).email(mail));
    expect((await run("dispatch_policies")).status).toBe("pass");
    const breaking = ruled(() => {
      throw new Error("db");
    });
    await failing(3, () => breaking.email(mail));
    expect((await run("dispatch_policies")).status).toBe("fail");
    expect((await run("dispatch_email")).status).toBe("pass");
  });

  test("a backup taking over shows on the main provider only", async () => {
    const backup = {
      name: "telnyx",
      send: async () => ({
        at: 1,
        delivery: { attempts: [], requestedTransport: "sms" },
        provider: "telnyx",
      }),
    } as MessagingAdapter;
    const dispatcher = createDispatcher({
      synthetic: true,
      messaging: {
        isFailoverEligible: () => true,
        name: "twilio",
        send: failWith("Twilio error 20003: no"),
      },
      messagingFailover: { backups: [{ adapter: backup }] },
    });
    await dispatcher.messaging(text);
    expect((await run("dispatch_failover")).status).toBe("fail");
    expect((await run("dispatch_messaging")).status).toBe("pass");
  });
});

describe("delivery events", () => {
  const event = (status: string, kind = "delivery") =>
    recordMessagingDelivery({
      kind,
      provider: "twilio",
      status,
    } as unknown as MessagingEvent);

  test("messages that never arrive count once there are enough", async () => {
    for (let index = 0; index < 19; index += 1) event("undeliverable");
    expect((await run("dispatch_delivery")).status).toBe("pass");
    event("failed");
    expect((await run("dispatch_delivery")).status).toBe("fail");
    for (let index = 0; index < 50; index += 1) event("delivered");
    expect((await run("dispatch_delivery")).status).toBe("warn");
    for (let index = 0; index < 50; index += 1) event("delivered");
    event("sent");
    event("", "inbound");
    expect((await run("dispatch_delivery")).observed).toMatchObject({
      total: 120,
    });
    expect((await run("dispatch_delivery")).status).toBe("pass");
  });
});

describe("push", () => {
  const phones = async (
    count: number,
    send: EmailAdapter["send"],
    overrides: {
      claims?: Partial<PushFanoutClaimStore>;
      store?: Partial<PushSubscriptionStore>;
    } = {},
  ) => {
    const store = memoryPushSubscriptionStore();
    const claimStore = memoryPushFanoutClaimStore();
    const lifecycle = createPushLifecycle({
      synthetic: true,
      adapterFor: () => ({ name: "fcm", send: () => send(mail) }),
      claimStore: { ...claimStore, ...overrides.claims },
      retryDelay: async () => {},
      store: { ...store, ...overrides.store },
    });
    for (let index = 0; index < count; index += 1)
      await store.upsert({
        createdAt: 1,
        deviceId: `d${index}`,
        enabled: true,
        id: `s${index}`,
        lastSeenAt: 1,
        platform: "fcm",
        tenant: "t",
        token: `token-${index}`,
        topics: [],
        updatedAt: 1,
        userId: "ana",
      });

    return lifecycle;
  };
  const target = { tenant: "t", userId: "ana" };
  const message = { body: "Secret", idempotencyKey: "k" };

  test("a provider that's down fails", async () => {
    const lifecycle = await phones(3, failWith("x", { status: 503 }));
    expect((await lifecycle.send(target, message)).failed).toBe(3);
    expect((await run("dispatch_push")).observed).toMatchObject({
      failures: 3,
    });
    expect((await run("dispatch_push")).status).toBe("fail");
  });

  test("removed apps aren't failures, but nearly every device refused is", async () => {
    const gone = failWith("gone", { code: "UNREGISTERED", status: 404 });
    await (await phones(5, gone)).send(target, message);
    expect((await run("dispatch_push_tokens")).status).toBe("pass");
    await (await phones(20, gone)).send(target, message);
    expect((await run("dispatch_push")).status).toBe("pass");
    expect((await run("dispatch_push_tokens")).status).toBe("fail");
  });

  test("one device's send record failing doesn't stop the others", async () => {
    const memory = memoryPushFanoutClaimStore();
    const lifecycle = await phones(3, works, {
      claims: {
        ...memory,
        claim: async (key) => {
          if (key.endsWith("s1")) throw new Error("db");

          return memory.claim(key);
        },
      },
    });
    const result = await lifecycle.send(target, message);
    expect(result).toMatchObject({ delivered: 2, failed: 1, targeted: 3 });
    expect((await run("dispatch_receipts")).status).toBe("warn");
  });

  test("a device that can't be switched off doesn't stop the others", async () => {
    const lifecycle = await phones(
      3,
      failWith("gone", { code: "UNREGISTERED" }),
      { store: { disable: failWith("db") } },
    );
    expect((await lifecycle.send(target, message)).retired).toBe(3);
    expect((await run("dispatch_push_devices")).status).toBe("fail");
  });

  test("a device list that can't be read fails", async () => {
    const lifecycle = await phones(1, works, {
      store: { list: failWith("db") },
    });
    await failing(3, () => lifecycle.send(target, message));
    expect((await run("dispatch_push_devices")).status).toBe("fail");
  });
});

test("failure kinds", () => {
  const kind = (message: string, extra: object = {}) =>
    dispatchFailureKind(Object.assign(new Error(message), extra));
  expect(
    kind("Invalid To", { dispatchFailure: "person", status: 422 }),
  ).toBeNull();
  expect(
    kind("Not allowed", { dispatchFailure: "allowance", status: 422 }),
  ).toBe("allowance");
  expect(kind("Bad token", { dispatchFailure: "credentials" })).toBe(
    "credentials",
  );
  // Anything else on the property is ignored and the usual matching decides.
  expect(kind("upstream", { dispatchFailure: "nonsense", status: 503 })).toBe(
    "down",
  );
  expect(kind("Twilio error 21610: unsubscribed recipient")).toBeNull();
  expect(kind("Twilio error 30034: unregistered number")).toBe("sender");
  expect(kind("You can only send testing emails to your own")).toBe("sender");
  expect(kind("You have reached your daily email sending quota")).toBe(
    "allowance",
  );
  expect(kind("Invalid `to` field", { statusCode: 422 })).toBeNull();
  expect(kind("x", { reason: "InvalidProviderToken", status: 403 })).toBe(
    "credentials",
  );
  expect(kind("x", { reason: "BadDeviceToken", status: 400 })).toBeNull();
  expect(kind("x", { $metadata: { httpStatusCode: 429 } })).toBe("busy");
  expect(kind("The operation timed out.")).toBe("timeout");
  expect(kind("odd")).toBe("error");
});

test("health accepts the complete Dispatch suite", () => {
  const checks = createDispatchHealthChecks();
  const checker = createHealthChecker({ checks });
  expect(checker.names()).toEqual(checks.map((c) => c.name));
});
