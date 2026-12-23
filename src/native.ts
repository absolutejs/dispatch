import { digest } from "./protection";
import type {
  DispatchAttempt,
  DispatchCapture,
  DispatchProtection,
  DispatchResult,
  RegisterPushSubscriptionInput,
  PushSubscriptionStore,
} from "./index";
import type { TransactionRunner } from "@absolutejs/reliability";

export type NativeRegistration = {
  id: string;
  revision: string;
  registeredAt: number;
  binding?: string;
  route: string;
};
export type NativePushPolicy = {
  capture: DispatchCapture;
  verifyRegistration: (
    input: RegisterPushSubscriptionInput,
  ) => Promise<boolean>;
  verifyRemoval?: (
    input: import("./push").PushSubscription,
  ) => Promise<boolean>;
  authorizeAudience?: (attempt: DispatchAttempt) => Promise<boolean>;
};
export type NativePushEvidence = DispatchResult & {
  id: string;
  push: {
    key: string;
    route: string;
    outcome: "accepted" | "invalid";
    invalidatedAt?: number;
    reason?: string;
  };
};
export type NativePushResponse = {
  status: number;
  id?: string;
  reason?: string;
  timestamp?: number;
};
export type NativePushPermit = {
  key: string;
  uuid: string;
  dispatch: (
    send: () => Promise<NativePushResponse>,
  ) => Promise<NativePushEvidence>;
};
const guards = new WeakMap<
  object,
  {
    binding?: string;
    provider: string;
    route: string;
    permit: NativePushPermit;
  }
>();
function check(v: unknown): asserts v {
  if (!v) throw Error("Native push evidence or permission unavailable");
}
export function consumeNativePushPermit(
  message: object,
  provider: string,
  route: string,
  subscription?: unknown,
) {
  const binding = guards.get(message);
  guards.delete(message);
  check(binding && binding.provider === provider && binding.route === route);
  if (provider === "webpush")
    check(subscription && binding.binding === digest(subscription));
  return binding.permit;
}
const identity = (a: DispatchAttempt) => digest(["native-push-v1", a]);
function request(a: DispatchAttempt) {
  const q = a.request as {
    route: string;
    recipient?: string;
    registration?: NativeRegistration;
    channel: string;
  };
  const m = a.message as {
    to: string;
    metadata?: Record<string, unknown>;
    data?: Record<string, unknown>;
  };
  check(
    q.channel === "push" &&
      typeof q.route === "string" &&
      q.route.startsWith(a.provider + ":") &&
      typeof m.to === "string" &&
      m.to.trim() === m.to &&
      m.to.length &&
      m.metadata?.validateOnly === undefined &&
      m.data?.absolutePushReceipt === undefined,
  );
  const audience = m.metadata?.targetType ?? "token";
  check(
    audience === "token" ||
      (a.provider === "fcm" &&
        !q.recipient &&
        (audience === "topic" || audience === "condition")),
  );
  if (audience === "token") check(!m.to.startsWith("/topics/"));
  if (q.recipient)
    check(
      q.registration?.id === q.recipient &&
        q.registration.route === q.route &&
        q.registration.revision &&
        Number.isSafeInteger(q.registration.registeredAt) &&
        q.registration.registeredAt > 0,
    );
  return { route: q.route, registration: q.registration, audience };
}
export function installNativeGuard(
  payload: object,
  p: DispatchProtection,
  a: DispatchAttempt,
  recheck: () => Promise<void>,
) {
  const { route, registration, audience } = request(a),
    native = p.native;
  check(native?.capture);
  const key = identity(a),
    uuid = crypto.randomUUID();
  let started = false,
    result: NativePushEvidence | undefined;
  guards.set(payload, {
    binding: registration?.binding,
    provider: a.provider,
    route,
    permit: {
      key,
      uuid,
      async dispatch(send) {
        check(!started);
        started = true;
        if (audience !== "token")
          check(
            (await native.authorizeAudience?.(structuredClone(a))) === true,
          );
        await recheck();
        const response = await send(),
          at = Date.now();
        const apple = a.provider === "apns";
        const captured: NativePushEvidence = {
          provider: a.provider,
          at,
          id: response.id ?? "",
          push: { key, route, outcome: "accepted" },
        };
        if (a.provider === "webpush") {
          check(registration?.binding);
          if (response.status === 201)
            check(response.id && /^[a-f0-9]{64}$/.test(response.id));
          else {
            check(response.status === 404 || response.status === 410);
            captured.id = "rejection:" + key;
            captured.push.outcome = "invalid";
            captured.push.reason = String(response.status);
          }
        } else if (response.status === 200) {
          if (apple) check(response.id === uuid);
          else {
            const prefix = "projects/" + route.slice(4) + "/messages/";
            check(
              typeof response.id === "string" &&
                response.id.startsWith(prefix) &&
                /^[a-zA-Z0-9_.:%-]{1,256}$/.test(
                  response.id.slice(prefix.length),
                ),
            );
          }
        } else {
          check(registration && audience === "token");
          if (apple) {
            check(
              response.status === 410 &&
                response.id === uuid &&
                (response.reason === "Unregistered" ||
                  response.reason === "ExpiredToken") &&
                Number.isSafeInteger(response.timestamp) &&
                response.timestamp! >= registration.registeredAt &&
                response.timestamp! <= at,
            );
            captured.push.invalidatedAt = response.timestamp!;
          } else
            check(
              response.status === 404 && response.reason === "UNREGISTERED",
            );
          captured.id = apple ? uuid : "rejection:" + key;
          captured.push.outcome = "invalid";
          captured.push.reason = response.reason!;
        }
        await native.capture.save(
          structuredClone(a),
          structuredClone(captured),
        );
        check(
          digest(await native.capture.load(structuredClone(a))) ===
            digest(captured),
        );
        result = captured;
        return structuredClone(captured);
      },
    },
  });
  return {
    clear: () => guards.delete(payload),
    verify: (receipt: DispatchResult) => {
      check(result && digest(receipt) === digest(result));
      return result.push.outcome;
    },
  };
}
async function read(p: DispatchProtection, a: DispatchAttempt) {
  check(
    a.tenant === p.tenant &&
      a.account === p.account &&
      a.cutover === p.cutover &&
      p.native &&
      (await p.authorize(structuredClone(a))) === true,
  );
  const r = (await p.native.capture.load(
    structuredClone(a),
  )) as NativePushEvidence;
  check(
    r.push.key === identity(a) &&
      r.push.route === request(a).route &&
      r.provider === a.provider &&
      r.id,
  );
  return r;
}
export async function recoverNativePush(
  p: DispatchProtection,
  attempt: DispatchAttempt,
  store: PushSubscriptionStore,
) {
  const a = structuredClone(attempt),
    r = await read(p, a);
  if (r.push.outcome === "accepted")
    return { status: "accepted" as const, receipt: r };
  const { registration } = request(a);
  check(
    r.push.outcome === "invalid" &&
      registration &&
      store.retire &&
      (await p.authorize(structuredClone(a))) === true,
  );
  const status = await store.retire({
    ...registration,
    tenant: a.tenant,
    key: r.push.key,
  });
  check(status === "retired" || status === "superseded");
  return { status, receipt: r };
}
export const PUSH_ACK_SCHEMA_SQL =
  "CREATE TABLE IF NOT EXISTS absolute_dispatch_push_ack (attempt_key text PRIMARY KEY, acceptance text NOT NULL, evidence text NOT NULL, acknowledged_at_ms bigint NOT NULL)";
export function createPostgresPushAcknowledgements(options: {
  runner: TransactionRunner;
  protection: DispatchProtection;
  verifyDevice: (input: {
    attempt: DispatchAttempt;
    receipt: NativePushEvidence;
    evidence: string;
  }) => Promise<boolean>;
}) {
  const { runner, protection, verifyDevice } = options;
  return async (attempt: DispatchAttempt, key: string, evidence: string) => {
    const a = structuredClone(attempt),
      receipt = await read(protection, a);
    check(
      request(a).registration &&
        key === receipt.push.key &&
        receipt.push.outcome === "accepted" &&
        typeof evidence === "string" &&
        evidence.trim() &&
        evidence.length <= 4096,
    );
    check(
      (await verifyDevice(
        structuredClone({ attempt: a, receipt, evidence }),
      )) === true && (await protection.authorize(structuredClone(a))) === true,
    );
    return runner.transaction(async (tx) => {
      const values = [key, digest(receipt), digest(evidence)];
      const row =
        (
          await tx.query(
            "INSERT INTO absolute_dispatch_push_ack VALUES ($1,$2,$3,$4) ON CONFLICT(attempt_key) DO NOTHING RETURNING acknowledged_at_ms",
            [...values, Date.now()],
          )
        ).rows[0] ??
        (
          await tx.query(
            "SELECT acknowledged_at_ms FROM absolute_dispatch_push_ack WHERE attempt_key=$1 AND acceptance=$2 AND evidence=$3",
            values,
          )
        ).rows[0];
      check(row);
      return {
        status: "delivered" as const,
        at: Number(row.acknowledged_at_ms),
      };
    });
  };
}
