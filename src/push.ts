import { DispatchSuppressedError } from "./preferences";
import { type NativeRegistration } from "./native";
import {
  modeOf,
  claimed,
  digest,
  submit,
  type DispatchMode,
} from "./protection";
import {
  recordDispatchFailure,
  recordDispatchProblem,
  recordDispatchSuccess,
  startDispatchWait,
  watchDispatch,
} from "./healthLog";
import type { DispatchResult, PushAdapter, PushMessage } from "./index";

export type PushPlatform = "apns" | "fcm" | "webpush";

export type WebPushSubscriptionCredential = {
  endpoint: string;
  keys: { auth: string; p256dh: string };
};

type PushProviderCredential =
  | { platform: "apns" | "fcm"; token: string }
  | { platform: "webpush"; subscription: WebPushSubscriptionCredential };

type PushSubscriptionBase = {
  createdAt: number;
  deviceId: string;
  enabled: boolean;
  id: string;
  lastSeenAt: number;
  locale?: string;
  tenant: string;
  topics: ReadonlyArray<string>;
  updatedAt: number;
  route?: string;
  revision?: string;
  userId: string;
};

export type PushSubscription = PushSubscriptionBase & PushProviderCredential;

type RegisterPushSubscriptionBase = {
  expectedRevision?: string;
  route?: string;
  deviceId: string;
  id?: string;
  locale?: string;
  tenant: string;
  topics?: ReadonlyArray<string>;
  userId: string;
};

export type RegisterPushSubscriptionInput = RegisterPushSubscriptionBase &
  PushProviderCredential;

export type RegisterPushInstallationInput = Omit<
  RegisterPushSubscriptionBase,
  "deviceId" | "id"
> &
  PushProviderCredential & {
    /** Opaque server-issued installation identity, absent on first registration. */
    installationId?: string;
  };

export type RemovePushInstallationInput = {
  expectedRevision?: string;
  installationId: string;
  tenant: string;
  userId: string;
};

export class PushInstallationOwnershipError extends Error {
  constructor(
    message = "Push installation does not belong to this principal.",
  ) {
    super(message);
    this.name = "PushInstallationOwnershipError";
  }
}

export type PushSubscriptionQuery = {
  deviceId?: string;
  ids?: ReadonlyArray<string>;
  platform?: PushPlatform;
  tenant: string;
  topic?: string;
  userId?: string;
};

export type PushSubscriptionStore = {
  retire?: (
    input: NativeRegistration & { tenant: string; key: string },
  ) => Promise<"retired" | "superseded">;
  disable: (input: {
    id: string;
    reason: string;
    tenant: string;
  }) => Promise<void>;
  list: (
    query: PushSubscriptionQuery,
  ) => Promise<ReadonlyArray<PushSubscription>>;
  remove: (input: {
    id: string;
    tenant: string;
    expectedRevision?: string;
    userId?: string;
  }) => Promise<void>;
  upsert: (
    subscription: PushSubscription,
    expectedRevision?: string,
  ) => Promise<PushSubscription>;
};

export type PushFanoutClaim =
  | { disposition: "claimed"; token: string }
  | { disposition: "completed" | "in-flight" | "indeterminate" };

export type PushFanoutClaimStore = {
  claim: (key: string) => Promise<PushFanoutClaim>;
  complete: (key: string, token: string) => Promise<void>;
  fail: (key: string, token: string, reason?: string) => Promise<void>;
};

export type PushTarget =
  | { deviceId: string; tenant: string; userId?: string }
  | { subscriptionIds: ReadonlyArray<string>; tenant: string }
  | { tenant: string; topic: string }
  | { tenant: string; userId: string };

export type PushFanoutOutcome = {
  attempts: number;
  provider?: string;
  providerMessageId?: string;
  status:
    | "suppressed"
    | "accepted"
    | "delivered"
    | "failed"
    | "indeterminate"
    | "retired"
    | "skipped";
  subscriptionId: string;
  error?: unknown;
};

export type PushFanoutResult = {
  accepted: number;
  delivered: number;
  suppressed: number;
  failed: number;
  indeterminate: number;
  outcomes: ReadonlyArray<PushFanoutOutcome>;
  retired: number;
  skipped: number;
  targeted: number;
};

export type CreatePushLifecycleOptions = DispatchMode & {
  policies?: ReadonlyArray<import("./index").DispatchPolicy>;
  adapterFor: (
    subscription: PushSubscription,
  ) => Promise<PushAdapter> | PushAdapter;
  claimStore?: PushFanoutClaimStore;
  clock?: () => number;
  concurrency?: number;
  idGenerator?: () => string;
  isInvalidTokenError?: (error: unknown, platform: PushPlatform) => boolean;
  isRetryableError?: (error: unknown) => boolean;
  maxAttempts?: number;
  retryDelay?: (attempt: number) => Promise<void>;
  store: PushSubscriptionStore;
};

const nonEmpty = (name: string, value: string) => {
  const normalized = value.trim();
  if (!normalized) throw new Error(`[dispatch] ${name} is required`);
  return normalized;
};

const normalizedTopics = (topics: ReadonlyArray<string> | undefined) =>
  [...new Set((topics ?? []).map((topic) => nonEmpty("topic", topic)))].sort();

const webPushSubscription = (
  value: WebPushSubscriptionCredential,
): WebPushSubscriptionCredential => {
  let endpoint: URL;
  try {
    endpoint = new URL(value.endpoint);
  } catch {
    throw new Error("[dispatch] web push endpoint must be a valid URL");
  }
  if (endpoint.protocol !== "https:")
    throw new Error("[dispatch] web push endpoint must use HTTPS");

  return {
    endpoint: endpoint.toString(),
    keys: {
      auth: nonEmpty("web push auth key", value.keys.auth),
      p256dh: nonEmpty("web push p256dh key", value.keys.p256dh),
    },
  };
};

const providerCredential = (input: PushProviderCredential) =>
  input.platform === "webpush"
    ? {
        platform: input.platform,
        subscription: webPushSubscription(input.subscription),
      }
    : { platform: input.platform, token: nonEmpty("token", input.token) };

const credentialIdentity = (subscription: PushSubscription) =>
  subscription.platform === "webpush"
    ? subscription.subscription.endpoint
    : subscription.token;

const statusOf = (error: unknown) =>
  typeof error === "object" && error !== null && "status" in error
    ? Number((error as { status?: unknown }).status)
    : undefined;

const codeOf = (error: unknown) => {
  if (typeof error !== "object" || error === null) return undefined;
  for (const key of ["code", "reason", "name"] as const) {
    const value = (error as Record<string, unknown>)[key];
    if (typeof value === "string") return value.toUpperCase();
  }
  return undefined;
};

const defaultInvalidTokenError = (error: unknown) => {
  const code = codeOf(error);
  return (
    statusOf(error) === 410 ||
    code === "UNREGISTERED" ||
    code === "BADDEVICETOKEN" ||
    code === "DEVICEUNREGISTERED" ||
    code === "INVALIDREGISTRATION"
  );
};

const defaultRetryableError = (error: unknown) => {
  const status = statusOf(error);
  return (
    status === 408 || status === 429 || (status !== undefined && status >= 500)
  );
};

const queryForTarget = (target: PushTarget): PushSubscriptionQuery => {
  if ("subscriptionIds" in target)
    return { ids: target.subscriptionIds, tenant: target.tenant };
  if ("topic" in target) return { tenant: target.tenant, topic: target.topic };
  if ("deviceId" in target)
    return {
      deviceId: target.deviceId,
      tenant: target.tenant,
      ...(target.userId ? { userId: target.userId } : {}),
    };
  return { tenant: target.tenant, userId: target.userId };
};

const claimStoreOf = (claimStore: PushFanoutClaimStore) => {
  const watch = <Value>(run: () => Promise<Value>) =>
    watchDispatch("receipts", "push", run);

  return {
    claim: (key: string) => watch(() => claimStore.claim(key)),
    complete: (key: string, token: string) =>
      watch(() => claimStore.complete(key, token)),
    fail: (key: string, token: string, reason?: string) =>
      watch(() => claimStore.fail(key, token, reason)),
  };
};

export const fanoutMessage = (
  message: Omit<PushMessage, "safeTarget" | "tenant" | "to">,
  subscription: PushSubscription,
): PushMessage => ({
  ...message,
  safeTarget: subscription.id,
  tenant: subscription.tenant,
  to: credentialIdentity(subscription),
});

export const createPushLifecycle = (options: CreatePushLifecycleOptions) => {
  const protection = modeOf(options);
  if (protection && options.claimStore)
    throw Error("Legacy fanout claims require offline migration");
  options = { ...options };
  const store: PushSubscriptionStore = {
    ...(options.store.retire
      ? { retire: options.store.retire.bind(options.store) }
      : {}),
    disable: (input) =>
      watchDispatch("devices", "write", () => options.store.disable(input)),
    list: (query) =>
      watchDispatch("devices", "read", () => options.store.list(query)),
    remove: (input) =>
      watchDispatch("devices", "write", () => options.store.remove(input)),
    upsert: (subscription, expected) =>
      watchDispatch("devices", "write", () =>
        options.store.upsert(subscription, expected),
      ),
  };
  const claims = options.claimStore && claimStoreOf(options.claimStore);
  const clock = options.clock ?? Date.now;
  const idGenerator = options.idGenerator ?? (() => crypto.randomUUID());
  const concurrency = options.concurrency ?? 10;
  const maxAttempts = options.maxAttempts ?? 3;
  if (!Number.isInteger(concurrency) || concurrency < 1)
    throw new Error("[dispatch] push concurrency must be a positive integer");
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100)
    throw new Error("[dispatch] push maxAttempts must be a positive integer");
  const retryDelay =
    options.retryDelay ??
    ((attempt: number) =>
      new Promise<void>((resolve) =>
        setTimeout(resolve, Math.min(1_000, 100 * 2 ** (attempt - 1))),
      ));
  const invalidToken = options.isInvalidTokenError ?? defaultInvalidTokenError;
  const retryable = options.isRetryableError ?? defaultRetryableError;

  const register = async (
    input: RegisterPushSubscriptionInput,
  ): Promise<PushSubscription> => {
    input = structuredClone(input);
    if (protection) {
      if (
        input.tenant !== protection.tenant ||
        !input.route?.startsWith(input.platform + ":") ||
        !input.route.slice(input.platform.length + 1).trim() ||
        (input.id !== undefined && !input.expectedRevision) ||
        (await protection.native?.verifyRegistration(
          structuredClone(input),
        )) !== true
      )
        throw Error("Verified registration required");
    }
    const now = clock();
    return store.upsert(
      {
        ...(input.route ? { route: input.route } : {}),
        createdAt: now,
        deviceId: nonEmpty("deviceId", input.deviceId),
        enabled: true,
        id: input.id ? nonEmpty("id", input.id) : idGenerator(),
        lastSeenAt: now,
        ...(input.locale ? { locale: input.locale } : {}),
        ...providerCredential(input),
        tenant: nonEmpty("tenant", input.tenant),
        topics: normalizedTopics(input.topics),
        updatedAt: now,
        userId: nonEmpty("userId", input.userId),
      },
      input.expectedRevision,
    );
  };

  const registerInstallation = async (
    input: RegisterPushInstallationInput,
  ): Promise<{ installationId: string; subscription: PushSubscription }> => {
    input = structuredClone(input);
    const tenant = nonEmpty("tenant", input.tenant);
    const userId = nonEmpty("userId", input.userId);
    const suppliedInstallation = input.installationId
      ? nonEmpty("installationId", input.installationId)
      : undefined;
    const installationId = suppliedInstallation ?? idGenerator();
    const existing = suppliedInstallation
      ? await store.list({ deviceId: installationId, tenant })
      : [];
    if (
      suppliedInstallation &&
      (existing.length === 0 || existing.some((item) => item.userId !== userId))
    )
      throw new PushInstallationOwnershipError();
    const current = existing.find((item) => item.platform === input.platform);
    if (
      protection &&
      suppliedInstallation &&
      (existing.length !== 1 ||
        !current ||
        !input.expectedRevision ||
        current.revision !== input.expectedRevision)
    )
      throw new PushInstallationOwnershipError();
    const subscription = await register({
      expectedRevision: input.expectedRevision,
      deviceId: installationId,
      ...(input.route ? { route: input.route } : {}),
      ...(current ? { id: current.id } : {}),
      ...(input.locale ? { locale: input.locale } : {}),
      ...(input.platform === "webpush"
        ? { platform: input.platform, subscription: input.subscription }
        : { platform: input.platform, token: input.token }),
      tenant,
      topics: input.topics,
      userId,
    });
    if (!protection)
      await Promise.all(
        existing
          .filter((item) => item.id !== subscription.id)
          .map((item) => store.remove({ id: item.id, tenant })),
      );

    return { installationId, subscription };
  };

  const removeInstallation = async (
    input: RemovePushInstallationInput,
  ): Promise<void> => {
    input = structuredClone(input);
    const tenant = nonEmpty("tenant", input.tenant);
    const userId = nonEmpty("userId", input.userId);
    const installationId = nonEmpty("installationId", input.installationId);
    const existing = await store.list({
      deviceId: installationId,
      tenant,
    });
    if (protection) {
      const row = existing[0];
      if (
        tenant !== protection.tenant ||
        existing.length !== 1 ||
        !row ||
        row.userId !== userId ||
        !input.expectedRevision ||
        row.revision !== input.expectedRevision ||
        (await protection.native?.verifyRemoval?.(structuredClone(row))) !==
          true
      )
        throw new PushInstallationOwnershipError();
      return store.remove({
        tenant,
        userId,
        id: row.id,
        expectedRevision: input.expectedRevision,
      });
    }
    if (existing.some((item) => item.userId !== userId))
      throw new PushInstallationOwnershipError();
    await Promise.all(
      existing.map((item) => store.remove({ id: item.id, tenant })),
    );
  };

  const sendOne = async (
    subscription: PushSubscription,
    message: Omit<PushMessage, "safeTarget" | "tenant" | "to">,
  ): Promise<PushFanoutOutcome> => {
    const claimKey = message.idempotencyKey
      ? `${subscription.tenant}:${message.idempotencyKey}:${subscription.id}`
      : undefined;
    let claim: PushFanoutClaim | undefined;
    try {
      if (claimKey && claims) claim = await claims.claim(claimKey);
    } catch (error) {
      // Nothing was sent to this device. The others still get theirs.
      return {
        attempts: 0,
        error,
        status: "failed",
        subscriptionId: subscription.id,
      };
    }
    if (claim?.disposition === "indeterminate")
      recordDispatchProblem("receipts", "push", "error");
    if (claim && claim.disposition !== "claimed")
      return {
        attempts: 0,
        status:
          claim.disposition === "indeterminate" ? "indeterminate" : "skipped",
        subscriptionId: subscription.id,
      };
    let lastError: unknown;
    let attempts = 0;
    let provider: string = subscription.platform;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      attempts = attempt;
      try {
        const done = startDispatchWait("push");
        const result: DispatchResult = await (async () => {
          const adapter = await options.adapterFor(subscription);
          provider = adapter.name;

          return adapter.send(fanoutMessage(message, subscription));
        })().finally(done);
        recordDispatchSuccess("push", provider);
        recordDispatchSuccess("tokens", subscription.platform);
        if (claimKey && claims && claim?.disposition === "claimed") {
          // The provider accepted this send. A storage failure must never
          // reach provider retry or token retirement logic.
          try {
            await claims.complete(claimKey, claim.token);
          } catch (error) {
            await claims
              .fail(claimKey, claim.token, "receipt-write-failed")
              .catch(() => undefined);
            return {
              attempts,
              error,
              status: "indeterminate",
              subscriptionId: subscription.id,
            };
          }
        }
        return {
          attempts: attempt,
          provider: result.provider,
          ...(result.id ? { providerMessageId: result.id } : {}),
          status: "delivered",
          subscriptionId: subscription.id,
        };
      } catch (error) {
        lastError = error;
        if (invalidToken(error, subscription.platform)) {
          recordDispatchProblem("tokens", subscription.platform, "refused");
          // The device is gone either way. One that couldn't be switched off
          // is refused again next time, and switched off then.
          await store
            .disable({
              id: subscription.id,
              reason: codeOf(error) ?? "invalid-token",
              tenant: subscription.tenant,
            })
            .catch(() => undefined);
          if (claimKey && claims && claim?.disposition === "claimed")
            await claims.complete(claimKey, claim.token).catch(() => undefined);
          return {
            attempts: attempt,
            error,
            status: "retired",
            subscriptionId: subscription.id,
          };
        }
        if (attempt < maxAttempts && retryable(error)) {
          await retryDelay(attempt);
          continue;
        }
        break;
      }
    }
    recordDispatchFailure("push", provider, lastError);
    if (claimKey && claims && claim?.disposition === "claimed")
      await claims
        .fail(claimKey, claim.token, "push-send-failed")
        .catch(() => undefined);
    return {
      attempts,
      error: lastError,
      status: "failed",
      subscriptionId: subscription.id,
    };
  };

  const send = async (
    target: PushTarget,
    message: Omit<PushMessage, "safeTarget" | "tenant" | "to">,
  ): Promise<PushFanoutResult> => {
    target = structuredClone(target);
    message = structuredClone(message);
    const list = async () => {
      const q = queryForTarget(target);
      if (!q.tenant || !(q.userId || q.deviceId || q.topic || q.ids?.length))
        throw Error("Missing push target");
      const rows = structuredClone(await store.list(structuredClone(q))).filter(
        (s) => s.enabled,
      );
      if (
        new Set(rows.map((s) => s.id)).size !== rows.length ||
        rows.some(
          (s) =>
            !s.id ||
            s.tenant !== q.tenant ||
            (q.userId && s.userId !== q.userId) ||
            (q.deviceId && s.deviceId !== q.deviceId) ||
            (q.topic && !s.topics.includes(q.topic)) ||
            (q.ids && !q.ids.includes(s.id)),
        )
      )
        throw Error("Invalid push roster");
      return rows;
    };
    const roster = protection
      ? await claimed(
          protection,
          target.tenant,
          message.idempotencyKey,
          { channel: "fanout", message, target, maxAttempts },
          async (ctx) => {
            const entries = [];
            for (const s of await list())
              entries.push({
                id: s.id,
                digest: digest(s),
                provider: (await options.adapterFor(structuredClone(s))).name,
              });
            return {
              kind: "roster",
              entries,
              businessKey: ctx.businessKey,
              fingerprint: ctx.fingerprint,
            };
          },
        )
      : undefined;
    if (roster && roster.kind !== "roster")
      throw Error("Invalid roster receipt");
    const subscriptions = roster ? roster.entries : await list();
    const managed = async (entry: {
      id: string;
      digest: string;
      provider: string;
    }): Promise<PushFanoutOutcome> => {
      const subscriptionId = entry.id;
      let attempts = 0;
      try {
        const lookup = async () =>
          (await list()).find(
            (s) => s.id === subscriptionId && digest(s) === entry.digest,
          );
        const s = await lookup();
        if (!s) throw Error("Device changed");
        const adapter = await options.adapterFor(structuredClone(s));
        if (adapter.name !== entry.provider) throw Error("Route changed");
        const native = true;
        if (
          native &&
          (!store.retire ||
            !s.revision ||
            !s.route ||
            adapter.name !== s.platform ||
            adapter.nativeRoute !== s.route)
        )
          throw Error("Native device needs verified registration");
        const result = await submit(
          protection!,
          "push",
          fanoutMessage(message, s),
          Array(maxAttempts).fill(adapter),
          async (adapter) => {
            for (const policy of options.policies ?? [])
              if (
                (
                  await policy.evaluate({
                    adapter,
                    channel: "push",
                    message: structuredClone(fanoutMessage(message, s)),
                  })
                ).allowed !== true
              )
                throw new DispatchSuppressedError();
          },
          {
            id: subscriptionId,
            parent: digest([roster!.fingerprint, entry]),
            ...(native
              ? {
                  registration: {
                    ...(s.platform === "webpush"
                      ? { binding: digest(s.subscription) }
                      : {}),
                    route: s.route!,
                    revision: s.revision!,
                    registeredAt: s.lastSeenAt,
                    id: s.id,
                  },
                }
              : {}),
            started: () => {
              attempts++;
            },
            current: async () => !!(await lookup()),
            delay: retryDelay,
          },
        );
        if (result.kind === "invalid") {
          const status = await store.retire!({
            route: s.route!,
            revision: s.revision!,
            registeredAt: s.lastSeenAt,
            id: s.id,
            tenant: s.tenant,
            key: (result.receipt as import("./native").NativePushEvidence).push
              .key,
          });
          if (status !== "retired" && status !== "superseded")
            throw Error("Unknown retirement");
          return {
            attempts: result.attempt,
            status: status === "retired" ? "retired" : "skipped",
            provider: adapter.name,
            subscriptionId,
          };
        }
        return {
          attempts: result.attempt,
          status: "accepted",
          provider: result.receipt.provider,
          ...(result.receipt.id
            ? { providerMessageId: result.receipt.id }
            : {}),
          subscriptionId,
        };
      } catch (e) {
        if (e instanceof DispatchSuppressedError)
          return { attempts, status: "suppressed", subscriptionId };
        return { attempts, status: "indeterminate", subscriptionId };
      }
    };
    const outcomes: PushFanoutOutcome[] = [];
    let cursor = 0;
    const worker = async () => {
      while (cursor < subscriptions.length) {
        const subscription = subscriptions[cursor++];
        if (subscription)
          outcomes.push(
            "digest" in subscription
              ? await managed(subscription)
              : await sendOne(subscription, message),
          );
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(concurrency, subscriptions.length) },
        worker,
      ),
    );
    return {
      accepted: outcomes.filter((item) => item.status === "accepted").length,
      delivered: outcomes.filter((item) => item.status === "delivered").length,
      suppressed: outcomes.filter((x) => x.status === "suppressed").length,
      failed: outcomes.filter((item) => item.status === "failed").length,
      indeterminate: outcomes.filter((item) => item.status === "indeterminate")
        .length,
      outcomes,
      retired: outcomes.filter((item) => item.status === "retired").length,
      skipped: outcomes.filter((item) => item.status === "skipped").length,
      targeted: subscriptions.length,
    };
  };

  return {
    register,
    registerInstallation,
    remove: (input: { id: string; tenant: string }) =>
      protection
        ? Promise.reject(new PushInstallationOwnershipError())
        : store.remove(input),
    removeInstallation,
    send,
  };
};

export const memoryPushSubscriptionStore = (): PushSubscriptionStore & {
  inspect: () => ReadonlyArray<PushSubscription>;
} => {
  const records = new Map<string, PushSubscription>();
  const used = new Set<string>();
  const fence = (s: PushSubscription) =>
    digest([s.tenant, s.platform, credentialIdentity(s)]);
  const key = (tenant: string, id: string) => `${tenant}\u0000${id}`;
  return {
    retire: async (input) => {
      const k = key(input.tenant, input.id),
        old = records.get(k);
      if (
        !old ||
        old.revision !== input.revision ||
        old.route !== input.route ||
        old.lastSeenAt !== input.registeredAt
      )
        return "superseded";
      records.set(k, { ...old, enabled: false });
      return "retired";
    },
    disable: async ({ id, tenant }) => {
      const existing = records.get(key(tenant, id));
      if (existing?.route) throw Error("Conditional retirement required");
      if (existing)
        records.set(key(tenant, id), {
          ...existing,
          enabled: false,
          updatedAt: Date.now(),
        });
    },
    inspect: () => structuredClone([...records.values()]),
    list: async (query) =>
      structuredClone([...records.values()]).filter(
        (item) =>
          item.tenant === query.tenant &&
          (!query.ids || query.ids.includes(item.id)) &&
          (!query.userId || item.userId === query.userId) &&
          (!query.deviceId || item.deviceId === query.deviceId) &&
          (!query.platform || item.platform === query.platform) &&
          (!query.topic || item.topics.includes(query.topic)),
      ),
    remove: async ({ id, tenant, expectedRevision, userId }) => {
      const row = records.get(key(tenant, id));
      if (
        row?.route &&
        (!expectedRevision ||
          row.revision !== expectedRevision ||
          row.userId !== userId)
      )
        throw new PushInstallationOwnershipError();
      records.delete(key(tenant, id));
    },
    upsert: async (subscription, expected) => {
      subscription = structuredClone(subscription);
      const old = records.get(key(subscription.tenant, subscription.id));
      const matches = [...records.values()].filter(
        (r) =>
          r.tenant === subscription.tenant &&
          (r.deviceId === subscription.deviceId ||
            r.id === subscription.id ||
            fence(r) === fence(subscription)),
      );
      if (subscription.route || matches.some((r) => r.route)) {
        if (
          matches.some((r) => r !== old) ||
          (old
            ? !expected ||
              old.revision !== expected ||
              old.route !== subscription.route ||
              old.userId !== subscription.userId ||
              old.deviceId !== subscription.deviceId
            : expected !== undefined) ||
          (used.has(fence(subscription)) &&
            (!old || fence(old) !== fence(subscription) || !old.enabled))
        )
          throw new PushInstallationOwnershipError();
        used.add(fence(subscription));
      }
      subscription = { ...subscription, revision: crypto.randomUUID() };
      const duplicate = [...records.values()].find(
        (item) =>
          item.tenant === subscription.tenant &&
          item.platform === subscription.platform &&
          credentialIdentity(item) === credentialIdentity(subscription),
      );
      const existing =
        duplicate ?? records.get(key(subscription.tenant, subscription.id));
      const next = existing
        ? {
            ...subscription,
            createdAt: existing.createdAt,
            id: existing.id,
          }
        : subscription;
      if (duplicate) records.delete(key(duplicate.tenant, duplicate.id));
      records.set(key(next.tenant, next.id), structuredClone(next));
      return next;
    },
  };
};

export const memoryPushFanoutClaimStore = (): PushFanoutClaimStore => {
  const claims = new Map<
    string,
    {
      reason?: string;
      state: "claimed" | "complete" | "indeterminate";
      token?: string;
    }
  >();
  return {
    claim: async (key) => {
      const existing = claims.get(key);
      if (existing?.state === "complete") return { disposition: "completed" };
      if (existing?.state === "indeterminate")
        return { disposition: "indeterminate" };
      if (existing?.state === "claimed") return { disposition: "in-flight" };
      const token = crypto.randomUUID();
      claims.set(key, { state: "claimed", token });
      return { disposition: "claimed", token };
    },
    complete: async (key, token) => {
      if (claims.get(key)?.token !== token)
        throw new Error("[dispatch] invalid push fanout fencing token");
      claims.set(key, { state: "complete" });
    },
    fail: async (key, token, reason) => {
      if (claims.get(key)?.token !== token)
        throw new Error("[dispatch] invalid push fanout fencing token");
      claims.set(key, { reason, state: "indeterminate" });
    },
  };
};
