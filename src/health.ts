/**
 * `@absolutejs/dispatch/health` — outgoing messages' own health checks, for
 * `@absolutejs/health`. Each check is described, so a status page can import
 * it: what it is called, what a failure means for the people using the app,
 * and whether the public sees it.
 *
 *   const checker = createHealthChecker({ checks: createDispatchHealthChecks() });
 *
 * Nothing to wire but `dispatch_delivery`, which counts the delivery events you
 * hand to `recordMessagingDelivery`. Quiet is never broken, and one person's
 * wrong address, opt-out or removed app never counts against the app.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  dispatchCountKeys,
  dispatchCounts,
  dispatchHealthEvents,
  dispatchWaitingSince,
  type DispatchFailureKind,
  type DispatchHealthEvent,
  type DispatchHealthSeries,
} from "./healthLog";

export {
  clearDispatchHealthLog,
  recordMessagingDelivery,
  type DispatchFailureHint,
  type DispatchHealthEvent,
} from "./healthLog";

export type DispatchHealthCheckName =
  | "dispatch_email"
  | "dispatch_messaging"
  | "dispatch_push"
  | "dispatch_delivery"
  | "dispatch_failover"
  | "dispatch_push_devices"
  | "dispatch_push_tokens"
  | "dispatch_receipts"
  | "dispatch_policies"
  | "dispatch_audit";

export type DispatchHealthOptions = {
  /** Suggested status page heading for the public checks. */
  group?: string;
  /** The window failures are counted over. Default 5 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3.
   *  Refused keys, used-up allowances and unapproved senders fail at once. */
  failAfter?: number;
  /** Share of sends failing, or of accepted messages never delivered, that
   *  warns. Default 0.01 and 0.2. */
  warnShare?: { delivery?: number; sends?: number };
  /** A send unanswered for this long warns. Default 1 min. */
  stuckAfterMs?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly DispatchHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<
    Record<DispatchHealthCheckName, Partial<HealthDescription>>
  >;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/dispatch";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PERCENT = 100;
const DEFAULT_WINDOW_MS = 5 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_STUCK_MS = MINUTE;
const DEFAULT_FAIL_AFTER = 3;
const DEFAULT_WARN_SENDS = 0.01;
const DEFAULT_WARN_DELIVERY = 0.2;
/* Half of them failing is the app, even when others get through. */
const BROKEN_SHARE = 0.5;
const SENDS_TO_JUDGE = 5;
/* Fewer messages or phones say little about a share. */
const PEOPLE_TO_JUDGE = 20;

const REASONS: Partial<Record<DispatchFailureKind, string>> = {
  allowance: ": the provider's allowance is used up or the account is held",
  busy: ": the provider is turning requests away",
  credentials: ": the provider refused the app's key",
  down: ": the provider can't be reached",
  "not-configured": ": no provider is set up for it",
  refused: ": the provider rejects what the app sends",
  sender: ": the sending address or number isn't approved",
  timeout: ": it doesn't answer in time",
};
const LASTING = new Set<DispatchHealthEvent["kind"]>([
  "allowance",
  "credentials",
  "not-configured",
  "sender",
]);

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly DispatchHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? "" : "s"}`;

const percent = (share: number) => Math.round(share * PERCENT * 10) / 10;

const reason = (events: readonly DispatchHealthEvent[]) => {
  const [first] = events;

  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (REASONS[first.kind] ?? "")
    : "";
};

export const createDispatchHealthChecks = (
  options: DispatchHealthOptions = {},
) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const stuckAfterMs = options.stuckAfterMs ?? DEFAULT_STUCK_MS;
  const warnSends = options.warnShare?.sends ?? DEFAULT_WARN_SENDS;
  const warnDelivery = options.warnShare?.delivery ?? DEFAULT_WARN_DELIVERY;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: DispatchHealthCheckName,
    description: HealthDescription,
    check: () => CheckResult,
  ) => {
    if (excluded.has(name)) return;
    checks.push({
      check: async () => graced(check()),
      describe: {
        ...(options.group &&
          description.audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  /* Each provider is judged by itself, so one that always fails can't hide
   * behind the others. */
  const judge = (
    series: DispatchHealthSeries,
    words: { failed: string; working: string },
  ) => {
    const since = now() - windowMs;
    const events = dispatchHealthEvents(series).filter(
      (event) => event.at >= since,
    );
    const steps = [...new Set(events.map((event) => event.key))].map((key) => {
      const own = events.filter((event) => event.key === key);
      const counts = dispatchCounts(series, key, since);
      const failures = own.filter((event) => !event.ok);

      return {
        counts,
        failures,
        row: failuresInRow(own),
        share: counts.failed / Math.max(1, counts.failed + counts.ok),
      };
    });
    const worst = steps.toSorted((a, b) => b.row.length - a.row.length);
    const stuck = dispatchWaitingSince(series).filter(
      (startedAt) => now() - startedAt >= stuckAfterMs,
    ).length;
    const failed = steps.reduce((sum, step) => sum + step.counts.failed, 0);
    const observed = {
      failures: failed,
      failuresInRow: worst[0]?.row.length ?? 0,
      stuck,
      successes: steps.reduce((sum, step) => sum + step.counts.ok, 0),
      windowMs,
    };
    const lasting = worst.find(({ row }) =>
      LASTING.has(row.at(-1)?.kind ?? "success"),
    );
    if (lasting)
      return verdict(
        "fail",
        `${words.failed}${reason(lasting.row.slice(-1))}`,
        observed,
      );
    const rowMessage = (row: readonly DispatchHealthEvent[]) =>
      `${words.failed} ${plural(row.length, "time")} in a row${reason(row)}`;
    // Rejected content may be what one person typed, so it takes more of it,
    // and it never fails a check by itself.
    const rejected = (row: readonly DispatchHealthEvent[]) =>
      row.every((event) => event.kind === "refused");
    const down = worst.find(
      ({ row }) => row.length >= failAfter && !rejected(row),
    );
    if (down) return verdict("fail", rowMessage(down.row), observed);
    const message = (failures: readonly DispatchHealthEvent[]) =>
      `${words.failed} ${plural(failed, "time")} in the last ${windowMs / MINUTE} min${reason(failures)}`;
    const broken = steps.find(
      ({ counts, failures, share }) =>
        counts.failed + counts.ok >= SENDS_TO_JUDGE &&
        share >= BROKEN_SHARE &&
        !rejected(failures),
    );
    if (broken) return verdict("fail", message(broken.failures), observed);
    const refused = worst.find(({ row }) => row.length >= failAfter * 2);
    if (refused) return verdict("warn", rowMessage(refused.row), observed);
    const some = steps.find(
      ({ failures, share }) =>
        failures.length > 0 && !rejected(failures) && share >= warnSends,
    );
    if (some) return verdict("warn", message(some.failures), observed);
    if (stuck > 0)
      return verdict(
        "warn",
        `${words.failed}: ${stuck} unanswered for over ${Math.round(stuckAfterMs / 1_000)} seconds`,
        observed,
      );

    return verdict("pass", words.working, observed);
  };

  add(
    "dispatch_email",
    {
      audience: "public",
      impact: "partial_outage",
      summary:
        "Emails such as sign-in links, receipts and alerts aren't being sent.",
      title: "Sending email",
    },
    () =>
      judge("email", {
        failed: "Sending email failed",
        working: "Email is being sent",
      }),
  );

  add(
    "dispatch_messaging",
    {
      audience: "public",
      impact: "partial_outage",
      summary: "Text messages such as sign-in codes aren't being sent.",
      title: "Sending text messages",
    },
    () =>
      judge("messaging", {
        failed: "Sending text messages failed",
        working: "Text messages are being sent",
      }),
  );

  add(
    "dispatch_push",
    {
      audience: "public",
      impact: "degraded",
      summary: "Notifications don't reach people's phones and browsers.",
      title: "Sending notifications",
    },
    () =>
      judge("push", {
        failed: "Sending notifications failed",
        working: "Notifications are being sent",
      }),
  );

  /* Outcomes for many people, where single failures are normal. */
  const judgeShare = (
    series: DispatchHealthSeries,
    within: number,
    limits: { fail: number; warn: number },
    words: { failed: (share: number) => string; working: string },
  ) => {
    const rows = dispatchCountKeys(series)
      .map((key) => dispatchCounts(series, key, now() - within))
      .map(({ failed, ok }) => ({
        failed,
        share: failed / Math.max(1, failed + ok),
        total: failed + ok,
      }))
      .filter(({ total }) => total >= PEOPLE_TO_JUDGE)
      .toSorted((a, b) => b.share - a.share);
    const [worst] = rows;
    const observed = {
      failed: worst?.failed ?? 0,
      failedPercent: percent(worst?.share ?? 0),
      total: worst?.total ?? 0,
    };
    if (!worst || worst.share < limits.warn)
      return verdict("pass", words.working, observed);

    return verdict(
      worst.share >= limits.fail ? "fail" : "warn",
      words.failed(percent(worst.share)),
      observed,
    );
  };

  add(
    "dispatch_delivery",
    {
      audience: "public",
      impact: "degraded",
      summary:
        "Text messages are accepted but never arrive, often because carriers block the sender.",
      title: "Text message delivery",
    },
    () =>
      judgeShare(
        "delivery",
        HOUR,
        { fail: Math.max(BROKEN_SHARE, warnDelivery), warn: warnDelivery },
        {
          failed: (share) =>
            `${share}% of text messages in the last hour were accepted but never delivered`,
          working: "Text messages are arriving",
        },
      ),
  );

  add(
    "dispatch_failover",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "The main text message provider turns messages away and a backup is sending them. People notice nothing yet.",
      title: "Main text message provider",
    },
    () =>
      judge("primary", {
        failed: "The main provider turned messages away",
        working: "The main provider is taking messages",
      }),
  );

  add(
    "dispatch_push_devices",
    {
      audience: "team",
      impact: "partial_outage",
      summary:
        "The list of people's devices can't be read or changed, so notifications can't be turned on or sent.",
      title: "Notification devices",
    },
    () =>
      judge("devices", {
        failed: "Reading or saving devices failed",
        working: "Devices can be read and saved",
      }),
  );

  add(
    "dispatch_push_tokens",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "Most devices are refused and switched off. Usually the app's push keys belong to another app or environment, and people have to turn notifications on again.",
      title: "Devices being refused",
    },
    () =>
      judgeShare(
        "tokens",
        HOUR,
        { fail: 0.9, warn: BROKEN_SHARE },
        {
          failed: (share) =>
            `${share}% of devices were refused and switched off in the last hour: check the push keys' app and environment`,
          working: "Devices are accepting notifications",
        },
      ),
  );

  add(
    "dispatch_receipts",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "The record of what was already sent can't be kept, so messages may be skipped, or someone has to check whether they went out.",
      title: "Record of sent messages",
    },
    () =>
      judge("receipts", {
        failed: "Recording sent messages failed",
        working: "Sent messages are being recorded",
      }),
  );

  add(
    "dispatch_policies",
    {
      audience: "team",
      impact: "partial_outage",
      summary:
        "A rule that decides whether a message may be sent breaks, and every message it covers is stopped.",
      title: "Sending rules",
    },
    () =>
      judge("policies", {
        failed: "A sending rule broke",
        working: "Sending rules are working",
      }),
  );

  add(
    "dispatch_audit",
    {
      audience: "team",
      impact: "degraded",
      summary: "Messages are sent without a line in the audit record.",
      title: "Audit record of messages",
    },
    () =>
      judge("audit", {
        failed: "Writing the audit record failed",
        working: "The audit record is being written",
      }),
  );

  return checks;
};
