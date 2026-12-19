import {
  fingerprintPayload,
  type IdempotentOperationStore,
} from "@absolutejs/reliability";
import {
  recordDispatchFailure,
  recordDispatchProblem,
  recordDispatchSuccess,
  watchDispatch,
} from "./healthLog";
import type {
  MessagingAdapter,
  MessagingDispatchResult,
  MessagingMessage,
} from "./index";

export type MessagingProviderFailover = {
  backups: readonly {
    adapter: MessagingAdapter;
    when?: (message: MessagingMessage) => boolean;
  }[];
  /** Shared across workers for a logical route. Required for keyed sends. */
  idempotency?: {
    scope: string;
    /** Total lease for authorization and every provider attempt. */
    leaseMs?: number;
    store: IdempotentOperationStore<MessagingDispatchResult>;
  };
};

export async function sendWithProviderFailover(
  primary: MessagingAdapter,
  options: MessagingProviderFailover,
  message: MessagingMessage,
  authorizeBackup: (provider: string) => Promise<void>,
): Promise<MessagingDispatchResult> {
  const adapters = [
    primary,
    ...options.backups
      .filter((route) => !route.when || route.when(message))
      .map((route) => route.adapter),
  ];
  const run = async () => {
    const attempts: NonNullable<
      MessagingDispatchResult["providerAttempts"]
    >[number][] = [];
    for (const [index, adapter] of adapters.entries()) {
      if (index > 0) await authorizeBackup(adapter.name);
      let result;
      try {
        result = await adapter.send(message);
      } catch (error) {
        if (
          index === adapters.length - 1 ||
          !adapter.isFailoverEligible?.(error)
        )
          throw error;
        if (index === 0) recordDispatchFailure("primary", adapter.name, error);
        attempts.push({ provider: adapter.name, outcome: "declined" });
        continue;
      }
      if (index === 0) recordDispatchSuccess("primary", adapter.name);
      attempts.push({ provider: adapter.name, outcome: "accepted" });
      return { ...result, providerAttempts: attempts };
    }
    throw new Error("missing primary messaging provider");
  };
  if (message.idempotencyKey === undefined) return run();
  const config = options.idempotency;
  if (!config)
    throw new Error("keyed provider failover requires an idempotency store");
  const { idempotencyKey } = message;
  const fingerprint = await fingerprintPayload({
    message,
    providers: adapters.map((adapter) => adapter.name),
  });
  const claim = await watchDispatch("receipts", "failover", () =>
    config.store.begin({
      scope: {
        namespace: "dispatch.provider-failover",
        account: config.scope,
        tenant: message.tenant,
        key: idempotencyKey,
      },
      fingerprint,
      leaseMs: config.leaseMs ?? 60_000,
    }),
  );
  if (claim.disposition === "completed") return claim.result;
  if (claim.disposition === "indeterminate")
    recordDispatchProblem("receipts", "failover", "error");
  if (claim.disposition !== "claimed")
    throw new Error("provider failover operation is " + claim.disposition);
  await watchDispatch("receipts", "failover", () =>
    config.store.markExecuting(claim.operationId, claim.token),
  );
  try {
    const result = await run();
    await watchDispatch("receipts", "failover", () =>
      config.store.complete(claim.operationId, claim.token, result),
    );
    return result;
  } catch (error) {
    await config.store
      .markIndeterminate(claim.operationId, claim.token)
      .catch(() => undefined);
    throw error;
  }
}
