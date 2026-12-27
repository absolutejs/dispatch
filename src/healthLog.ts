// What the package saw while it ran, for the checks in
// `@absolutejs/dispatch/health`: sends per provider, backups taking over, push
// devices, receipts, policies, audit records and final deliveries.
//
// The log is per process and lives on `globalThis` under a registered symbol,
// so every bundled entry point shares one log. No recipients, content or error
// text are kept.

import type { MessagingEvent } from "./index";

export type DispatchHealthSeries =
  | "audit"
  | "delivery"
  | "devices"
  | "email"
  | "messaging"
  | "policies"
  | "primary"
  | "push"
  | "receipts"
  | "tokens";

/** A failure's meaning. The first four last until someone acts. */
export type DispatchFailureKind =
  | "credentials"
  | "allowance"
  | "sender"
  | "not-configured"
  | "busy"
  | "timeout"
  | "down"
  | "refused"
  | "error";

export type DispatchHealthEvent = {
  at: number;
  /** The provider or part, so each is judged by itself. */
  key: string;
  kind: DispatchFailureKind | "success";
  ok: boolean;
};

export type DispatchHealthCounts = { failed: number; ok: number };

type DispatchHealthLog = {
  /** Every outcome by minute: events are spaced and capped, shares are not. */
  counts: Map<string, Map<number, DispatchHealthCounts>>;
  lastSuccess: Map<string, number>;
  series: Map<DispatchHealthSeries, DispatchHealthEvent[]>;
  waiting: Map<symbol, { series: DispatchHealthSeries; startedAt: number }>;
};

const MINUTE = 60_000;
const RETENTION_MS = 60 * MINUTE;
const MAX_EVENTS = 500;
const SUCCESS_SPACING_MS = 1_000;
const STATE = Symbol.for("@absolutejs/dispatch/health-log");

const isLog = (value: unknown): value is DispatchHealthLog =>
  value instanceof Object &&
  Reflect.get(value, "series") instanceof Map &&
  Reflect.get(value, "counts") instanceof Map;

const sharedLog = () => {
  const existing: unknown = Reflect.get(globalThis, STATE);
  if (isLog(existing)) return existing;
  const fresh: DispatchHealthLog = {
    counts: new Map(),
    lastSuccess: new Map(),
    series: new Map(),
    waiting: new Map(),
  };
  Reflect.set(globalThis, STATE, fresh);

  return fresh;
};

const log = sharedLog();

const count = (name: string, ok: boolean, when: number) => {
  const minutes = log.counts.get(name) ?? new Map();
  log.counts.set(name, minutes);
  const minute = Math.floor(when / MINUTE) * MINUTE;
  let counts = minutes.get(minute);
  if (!counts) {
    counts = { failed: 0, ok: 0 };
    minutes.set(minute, counts);
    for (const at of minutes.keys())
      if (at < when - RETENTION_MS) minutes.delete(at);
  }
  counts[ok ? "ok" : "failed"] += 1;
};

const append = (series: DispatchHealthSeries, event: DispatchHealthEvent) => {
  const events = log.series.get(series) ?? [];
  events.push(event);
  if (events.length >= MAX_EVENTS * 2) events.splice(0, MAX_EVENTS);
  log.series.set(series, events);
};

/** Success events are spaced a second apart, but the first one after a failure
 *  is always kept: "in a row" must mean nothing worked in between. */
export const recordDispatchSuccess = (
  series: DispatchHealthSeries,
  key: string,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, true, when);
  const last = log.lastSuccess.get(name);
  if (last !== undefined && when - last < SUCCESS_SPACING_MS) return;
  log.lastSuccess.set(name, when);
  append(series, { at: when, key, kind: "success", ok: true });
};

export const recordDispatchProblem = (
  series: DispatchHealthSeries,
  key: string,
  kind: DispatchFailureKind,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, false, when);
  log.lastSuccess.delete(name);
  append(series, { at: when, key, kind, ok: false });
};

const read = (value: unknown, name: string): unknown =>
  value instanceof Object ? Reflect.get(value, name) : undefined;

/* One person's address, number or device, or a send this app chose not to
 * make. Twilio: 21211 and 21614 bad number, 21408 region off, 21610 opted out,
 * 21612 unreachable, 21635 landline. Postmark: 300 bad address, 406 inactive. */
const PERSON =
  /Twilio error (?:21211|21214|21217|21408|21610|21612|21614|21635)\b|ErrorCode (?:300|406)\b|unregistered|BadDeviceToken|DeviceUnregistered|InvalidRegistration|DispatchPolicyDenied|InFlight|in-flight|AbortError|opted out|unsubscribed|suppress|inactive recipient|landline|(?:invalid|not a valid|malformed)[^.]{0,40}(?:`to`|recipient|phone|mobile|address|number|mailbox)|recipient[^.]{0,40}(?:invalid|must be|not valid|rejected)/iu;
const GONE_STATUSES = [404, 410];
const CREDENTIALS =
  /Twilio error (?:20003|20005|20404)\b|ErrorCode (?:10|401)\b|InvalidProviderToken|ExpiredProviderToken|MissingProviderToken|BadCertificate|TopicDisallowed|BadEnvironmentKey|SENDER_ID_MISMATCH|THIRD_PARTY_AUTH|UNAUTHENTICATED|PERMISSION_DENIED|invalid_grant|VAPID|(?:api ?key|token|credentials)\b[^.]{0,30}\b(?:invalid|expired|missing|revoked|returned no)|invalid (?:api ?key|credentials|login)|unauthori[sz]ed|authenticat(?:e|ion) (?:failed|error)|EAUTH/iu;
const ALLOWANCE =
  /Twilio error (?:20429|30002|21219|21608)\b|ErrorCode 405\b|insufficient|out of credit|payment required|sending quota|monthly quota|daily quota|quota (?:exceeded|reached)|account (?:is )?suspended/iu;
const SENDER =
  /Twilio error (?:21606|21659|21660|21703|30034)\b|ErrorCode (?:400|412)\b|(?:domain|sender|from address|identity)\b[^.]{0,40}\b(?:not verified|isn't verified|unverified|not (?:been )?approved|pending approval)|only send testing emails|no `?from`? address|MessageRejected/iu;
const BUSY = /rate.?limit|too many requests|TooManyRequests|QUOTA_EXCEEDED/iu;

const KEPT_BACK = /^Tool busy or awaiting review$/u;
const PROTECTED = /^Dispatch conflict, busy or awaiting review$/u;

const FAILURE_KINDS: ReadonlySet<string> = new Set<DispatchFailureKind>([
  "credentials",
  "allowance",
  "sender",
  "not-configured",
  "busy",
  "timeout",
  "down",
  "refused",
  "error",
]);

const isFailureKind = (value: unknown): value is DispatchFailureKind =>
  typeof value === "string" && FAILURE_KINDS.has(value);

/** What an adapter may put on an error it throws, as `dispatchFailure`, when it
 *  knows its provider's codes better than the text matching below: one of the
 *  failure kinds, or "person" for one person's address, number or device. A
 *  plain property, so an adapter needs nothing new from this package and
 *  older versions simply ignore it. */
export type DispatchFailureHint = DispatchFailureKind | "person";

/** What a failure means, or null when it is one person's address or device, or
 *  a send the app itself refused. */
export const dispatchFailureKind = (
  error: unknown,
): DispatchFailureKind | null => {
  const message = read(error, "message");
  // The ledger is keeping this message back (in flight, or waiting for a
  // review). The provider wasn't asked, so it didn't fail.
  if (typeof message === "string" && KEPT_BACK.test(message)) return null;
  // A protected send wraps what went wrong.
  const cause = read(error, "cause");
  if (typeof message === "string" && PROTECTED.test(message) && cause)
    return dispatchFailureKind(cause);
  const hint = read(error, "dispatchFailure");
  if (hint === "person") return null;
  if (isFailureKind(hint)) return hint;
  const status = Number(
    read(error, "status") ??
      read(error, "statusCode") ??
      read(read(error, "$metadata"), "httpStatusCode"),
  );
  const text = ["name", "code", "reason", "message"]
    .map((name) => read(error, name))
    .filter((part) => typeof part === "string")
    .join(" ");
  if (/DispatchUnsupportedError/u.test(text)) return "not-configured";
  if (CREDENTIALS.test(text)) return "credentials";
  if (SENDER.test(text)) return "sender";
  if (PERSON.test(text) || GONE_STATUSES.includes(status)) return null;
  if (BUSY.test(text) || status === 429) return "busy";
  if (ALLOWANCE.test(text) || status === 402) return "allowance";
  if (status === 401 || status === 403) return "credentials";
  if (/TimeoutError|ETIMEDOUT|timed? ?out/iu.test(text) || status === 408)
    return "timeout";
  if (
    (status >= 500 && status < 600) ||
    /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|fetch failed|unable to connect|ConnectionRefused|FailedToOpenSocket|UNAVAILABLE|InternalServerError/iu.test(
      text,
    )
  )
    return "down";
  if (status >= 400 && status < 500) return "refused";

  return "error";
};

export const recordDispatchFailure = (
  series: DispatchHealthSeries,
  key: string,
  error: unknown,
) => {
  const kind = dispatchFailureKind(error);
  if (kind !== null) recordDispatchProblem(series, key, kind);
};

/** Note that something started; call the result when it is over. */
export const startDispatchWait = (series: DispatchHealthSeries) => {
  const wait = Symbol(series);
  log.waiting.set(wait, { series, startedAt: Date.now() });

  return () => void log.waiting.delete(wait);
};

/** Run something against the app's own storage and record whether it worked. */
export const watchDispatch = async <Value>(
  series: DispatchHealthSeries,
  key: string,
  run: () => Promise<Value> | Value,
) => {
  const done = startDispatchWait(series);
  try {
    const value = await run();
    recordDispatchSuccess(series, key);

    return value;
  } catch (error) {
    recordDispatchProblem(
      series,
      key,
      dispatchFailureKind(error) === "timeout" ? "timeout" : "error",
    );
    throw error;
  } finally {
    done();
  }
};

/** Hand a provider's delivery event to the health checks: messages a provider
 *  accepts and then never delivers are invisible otherwise. Other events are
 *  ignored. */
export const recordMessagingDelivery = (event: MessagingEvent) => {
  if (event.kind !== "delivery") return;
  if (event.status === "delivered")
    recordDispatchSuccess("delivery", event.provider);
  if (event.status === "failed" || event.status === "undeliverable")
    recordDispatchProblem("delivery", event.provider, "refused");
};

export const dispatchCounts = (
  series: DispatchHealthSeries,
  key: string,
  since: number,
) => {
  const total: DispatchHealthCounts = { failed: 0, ok: 0 };
  for (const [minute, counts] of log.counts.get(`${series}:${key}`) ?? []) {
    if (minute + MINUTE <= since) continue;
    total.failed += counts.failed;
    total.ok += counts.ok;
  }

  return total;
};

export const dispatchCountKeys = (series: DispatchHealthSeries) =>
  [...log.counts.keys()]
    .filter((name) => name.startsWith(`${series}:`))
    .map((name) => name.slice(series.length + 1));

export const dispatchWaitingSince = (series: DispatchHealthSeries) =>
  [...log.waiting.values()]
    .filter((wait) => wait.series === series)
    .map((wait) => wait.startedAt);

export const dispatchHealthEvents = (series: DispatchHealthSeries) => {
  const oldest = Date.now() - RETENTION_MS;

  return (log.series.get(series) ?? []).filter((event) => event.at >= oldest);
};

/** Forget everything recorded, for tests. */
export const clearDispatchHealthLog = () => {
  log.counts.clear();
  log.lastSuccess.clear();
  log.series.clear();
  log.waiting.clear();
};
