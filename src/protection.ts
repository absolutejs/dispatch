import {
  notificationRequest,
  DispatchSuppressedError,
  type NotificationPolicy,
} from "./preferences";
import {
  installNativeGuard,
  type NativePushPolicy,
  type NativeRegistration,
} from "./native";
import { createHash } from "node:crypto";
import {
  toolFingerprint,
  createPostgresToolLedger,
  TOOL_LEDGER_SCHEMA_SQL,
  type ToolLedger,
  type ToolApproval,
} from "@absolutejs/reliability";
import type {
  DispatchResult,
  MessagingAdapter,
  DispatchChannel,
  PushAdapter,
  EmailAdapter,
} from "./index";

export const DISPATCH_SCHEMA_SQL = TOOL_LEDGER_SCHEMA_SQL;
type Entry = { id: string; digest: string; provider: string };
export type DispatchRecord = { fingerprint: string; businessKey: string } & (
  | { kind: "suppressed"; attempt: number; authorizationId: string }
  | { kind: "roster"; entries: Entry[] }
  | {
      kind: "accepted" | "invalid";
      attempt: number;
      authorizationId: string;
      receipt: DispatchResult;
    }
);
type Context = {
  tenant: string;
  account: string;
  cutover: string;
  businessKey: string;
  fingerprint: string;
  request: unknown;
};
export type DispatchAttempt = Context & {
  authorizationId: string;
  provider: string;
  attempt: number;
  message: unknown;
};
export type DispatchProtection = {
  preferences: NotificationPolicy;
  native?: NativePushPolicy;
  tenant: string;
  account: string;
  cutover: string;
  ledger: ToolLedger<DispatchRecord>;
  approve(context: Context): Promise<ToolApproval & { fingerprint: string }>;
  authorize(context: Context | DispatchAttempt): Promise<boolean>;
  retriesDisabled(context: DispatchAttempt): Promise<boolean>;
  verifyAcceptance(
    context: DispatchAttempt,
    receipt: DispatchResult,
  ): Promise<boolean>;
};
export type DispatchMode =
  | { synthetic: true; protection?: never }
  | { synthetic?: false; protection: DispatchProtection };
const valid = (s: unknown) => typeof s === "string" && s.trim().length > 0;
function requireValid(v: unknown): asserts v {
  if (!v) throw Error("Dispatch authorization or evidence invalid");
}
export function modeOf(options: DispatchMode) {
  if (options.synthetic === true && !options.protection) return;
  const p = options.protection;
  requireValid(
    p &&
      !options.synthetic &&
      typeof p.preferences?.verify === "function" &&
      p.ledger?.durable === true &&
      valid(p.tenant) &&
      valid(p.account) &&
      valid(p.cutover) &&
      [p.approve, p.authorize, p.retriesDisabled, p.verifyAcceptance].every(
        (f) => typeof f === "function",
      ),
  );
  return { ...p };
}
export function digest(input: unknown) {
  return createHash("sha256")
    .update(toolFingerprint("dispatch.v1", input))
    .digest("hex");
}
type Review = Parameters<
  ReturnType<typeof createPostgresToolLedger<DispatchRecord>>["resolve"]
>[0];
export function createPostgresDispatchLedger(
  input: Parameters<typeof createPostgresToolLedger<DispatchRecord>>[0] & {
    verifyReview: (review: Review) => Promise<boolean>;
  },
) {
  const ledger = createPostgresToolLedger<DispatchRecord>({
    ...input,
    account: "dispatch.v1:" + digest(input.account),
  });
  return {
    ...ledger,
    resolve: async (inputReview: Review) => {
      const r = structuredClone(inputReview);
      requireValid((await input.verifyReview(structuredClone(r))) === true);
      if (r.decision === "confirm")
        requireValid(
          r.result.businessKey === r.businessKey && valid(r.result.fingerprint),
        );
      await ledger.resolve(r);
    },
  };
}
const checks = new WeakMap<object, () => Promise<void>>();
export async function recheckDispatchPermit(a: DispatchAttempt) {
  const check = checks.get(a);
  checks.delete(a);
  requireValid(check);
  await check();
}
const permits = new WeakMap<object, DispatchAttempt>();
/** Vendor adapters must consume the exact object synchronously before any I/O. */
export function consumeDispatchPermit(message: object, provider: string) {
  const allowed = permits.get(message);
  permits.delete(message);
  requireValid(valid(provider) && allowed?.provider === provider);
  const copy = structuredClone(allowed);
  checks.set(copy, checks.get(allowed)!);
  return copy;
}
export async function claimed(
  p: DispatchProtection,
  tenant: unknown,
  key: unknown,
  request: unknown,
  run: (ctx: Context, approval: ToolApproval) => Promise<DispatchRecord>,
  recipient?: string,
) {
  requireValid(
    tenant === p.tenant &&
      valid(key) &&
      String(key).startsWith(p.cutover + ":") &&
      String(key).length > p.cutover.length + 1,
  );
  const businessKey = digest([p.tenant, p.account, key, recipient ?? null]);
  const fingerprint = digest([p.cutover, request]);
  const ctx = {
    tenant: p.tenant,
    account: p.account,
    cutover: p.cutover,
    request,
    businessKey,
    fingerprint,
  };
  requireValid((await p.authorize(structuredClone(ctx))) === true);
  const approval = structuredClone(await p.approve(structuredClone(ctx)));
  requireValid(
    approval.tenant === tenant &&
      approval.account === p.account &&
      approval.businessKey === businessKey &&
      approval.fingerprint === fingerprint &&
      valid(approval.authorizationId) &&
      Number.isSafeInteger(approval.expiresAt) &&
      approval.expiresAt > Date.now(),
  );
  const value = await p.ledger
    .execute(
      {
        approval: { ...approval, account: "dispatch.v1:" + digest(p.account) },
        name: "dispatch.v1",
        fingerprint,
      },
      () => run(ctx, approval),
    )
    .catch((cause: unknown) => {
      // The reason stays with the error: the host tells one person's bad
      // address from an outage by it.
      throw Error("Dispatch conflict, busy or awaiting review", { cause });
    });
  requireValid(
    value.businessKey === businessKey &&
      value.fingerprint === fingerprint &&
      (await p.authorize(structuredClone(ctx))) === true,
  );
  return structuredClone(value);
}
type Adapter = MessagingAdapter | EmailAdapter | PushAdapter;
export async function submit(
  p: DispatchProtection,
  channel: DispatchChannel,
  message: { tenant?: string; idempotencyKey?: string },
  routes: Adapter[],
  policy: (name: string) => Promise<void>,
  device?: {
    id: string;
    parent: string;
    registration?: NativeRegistration;
    started: () => void;
    current: () => Promise<boolean>;
    delay: (attempt: number) => Promise<void>;
  },
) {
  const providers = routes.map((r) => r.name);
  const native =
    channel === "push" && ["apns", "fcm", "webpush"].includes(providers[0]!);
  const route = (routes[0] as PushAdapter)?.nativeRoute;
  if (channel === "push" && providers.includes("webpush"))
    requireValid(
      device?.registration?.binding && providers.every((n) => n === "webpush"),
    );
  if (native)
    requireValid(valid(route) && p.native && (!device || device.registration));
  const request = {
    ...(native
      ? { route, ...(device ? { registration: device.registration } : {}) }
      : {}),
    channel,
    message,
    providers,
    ...(device ? { parent: device.parent, recipient: device.id } : {}),
  };
  const value = await claimed(
    p,
    message.tenant,
    message.idempotencyKey,
    request,
    async (ctx, grant) => {
      const attempts: { provider: string; outcome: "declined" | "accepted" }[] =
        [];
      for (const [index, adapter] of routes.entries()) {
        const provider = providers[index]!;
        const outgoing = { ...message, idempotencyKey: ctx.businessKey };
        const attempt = {
          ...ctx,
          provider,
          attempt: index + 1,
          message: outgoing,
          authorizationId: grant.authorizationId,
        };
        const suppressed = () => ({
          kind: "suppressed" as const,
          businessKey: ctx.businessKey,
          fingerprint: ctx.fingerprint,
          authorizationId: grant.authorizationId,
          attempt: index + 1,
        });
        let denied = false,
          active = true;
        const verify = async () => {
          requireValid(active);
          try {
            await policy(provider);
            if (
              (await p.preferences.verify(
                notificationRequest(
                  p.account,
                  channel,
                  message as never,
                  device?.registration ?? device,
                ),
              )) !== true
            )
              throw Error();
          } catch {
            denied = true;
            throw new DispatchSuppressedError();
          }
          requireValid(active && grant.expiresAt > Date.now());
        };
        requireValid(
          (await p.retriesDisabled(structuredClone(attempt))) === true &&
            (await p.authorize(structuredClone(attempt))) === true,
        );
        if (device) requireValid(await device.current());
        requireValid(
          provider === adapter.name &&
            valid(provider) &&
            grant.expiresAt > Date.now(),
        );
        try {
          await verify();
        } catch (e) {
          if (denied) return suppressed();
          throw e;
        }
        const payload = structuredClone(outgoing);
        const guard = native
          ? installNativeGuard(payload, p, attempt, async () => {
              requireValid(
                (await p.retriesDisabled(structuredClone(attempt))) === true,
              );
              if (device) requireValid(await device.current());
              requireValid(
                (await p.authorize(structuredClone(attempt))) === true &&
                  grant.expiresAt > Date.now() &&
                  adapter.name === provider &&
                  (adapter as PushAdapter).nativeRoute === route,
              );
              await verify();
              device?.started();
            })
          : undefined;
        if (!guard) {
          checks.set(attempt, async () => {
            requireValid(
              (await p.authorize(structuredClone(attempt))) === true,
            );
            if (device) requireValid(await device.current());
            await verify();
          });
          permits.set(payload, attempt);
          device?.started();
        }
        let result: DispatchResult;
        try {
          const sent = adapter.send(payload as never);
          permits.delete(payload);
          guard?.clear();
          result = await sent;
          active = false;
          if (denied) return suppressed();
        } catch (error) {
          active = false;
          if (denied) return suppressed();
          permits.delete(payload);
          guard?.clear();
          if (
            native ||
            index + 1 === routes.length ||
            (adapter as MessagingAdapter).isFailoverEligible?.(error) !== true
          )
            throw error;
          attempts.push({ provider, outcome: "declined" });
          if (device) await device.delay(index + 1);
          continue;
        }
        const receipt = structuredClone(result);
        if (guard?.verify(receipt) === "invalid")
          return {
            kind: "invalid",
            businessKey: ctx.businessKey,
            fingerprint: ctx.fingerprint,
            authorizationId: grant.authorizationId,
            attempt: index + 1,
            receipt,
          };
        requireValid(
          receipt.provider === provider &&
            Number.isFinite(receipt.at) &&
            (await p.verifyAcceptance(
              structuredClone(attempt),
              structuredClone(receipt),
            )) === true,
        );
        if (channel === "messaging" && routes.length > 1)
          Object.assign(receipt, {
            providerAttempts: [...attempts, { provider, outcome: "accepted" }],
          });
        return {
          kind: "accepted",
          businessKey: ctx.businessKey,
          fingerprint: ctx.fingerprint,
          authorizationId: grant.authorizationId,
          attempt: index + 1,
          receipt,
        };
      }
      throw Error("Empty Dispatch route");
    },
    device?.id,
  );
  if (value.kind === "suppressed") throw new DispatchSuppressedError();
  requireValid(
    (value.kind === "accepted" ||
      (value.kind === "invalid" && native && !!device)) &&
      Number.isSafeInteger(value.attempt) &&
      valid(value.authorizationId) &&
      value.receipt.provider === providers[value.attempt - 1] &&
      Number.isFinite(value.receipt.at),
  );
  return value;
}

/** Read-only. Missing evidence never authorizes another attempt. */
export async function lookupEmailReceipt(
  protection: DispatchProtection,
  provider: string,
  input: import("./index").EmailMessage,
  authorizeRead: (request: Context) => Promise<boolean>,
) {
  const p = modeOf({ protection })!;
  const message = structuredClone(input);
  const key = message.idempotencyKey;
  requireValid(
    valid(provider) &&
      message.tenant === p.tenant &&
      key?.startsWith(p.cutover + ":") &&
      key.length > p.cutover.length + 1,
  );
  const request = { channel: "email", message, providers: [provider] };
  const businessKey = digest([p.tenant, p.account, key, null]);
  const fingerprint = digest([p.cutover, request]);
  const ctx = {
    tenant: p.tenant,
    account: p.account,
    cutover: p.cutover,
    businessKey,
    fingerprint,
    request,
  };
  requireValid((await authorizeRead(structuredClone(ctx))) === true);
  const ledger = p.ledger as ToolLedger<DispatchRecord> & {
    lookup?: (q: {
      name: string;
      businessKey: string;
      fingerprint: string;
    }) => Promise<DispatchRecord | undefined>;
  };
  requireValid(typeof ledger.lookup === "function");
  const value = await ledger.lookup({
    name: "dispatch.v1",
    businessKey,
    fingerprint,
  });
  requireValid((await authorizeRead(structuredClone(ctx))) === true);
  if (value === undefined) return;
  requireValid(
    value.businessKey === businessKey &&
      value.fingerprint === fingerprint &&
      (value.kind === "accepted" || value.kind === "suppressed") &&
      value.attempt === 1 &&
      valid(value.authorizationId),
  );
  if (value.kind === "accepted")
    requireValid(
      value.receipt.provider === provider && Number.isFinite(value.receipt.at),
    );
  return structuredClone(value);
}
