import type { MessagingCapabilityReport, PushFanoutResult } from "./index";

/** Project existing observations into a fixed, identifier-free Doctor report.
 * Use the oldest observation time in the sample. Never contacts a provider. */
export function inspectDispatchReadiness(input: {
  observedAt: number;
  providers?: readonly MessagingCapabilityReport[];
  fanouts?: readonly PushFanoutResult[];
}) {
  const { observedAt, providers = [], fanouts = [] } = input;
  if (!Number.isSafeInteger(observedAt) || observedAt <= 0)
    throw new Error("Invalid observation time");
  let checks = 0,
    failures = 0,
    pending = 0,
    webhookFailures = 0,
    retries = 0;
  for (const report of providers) {
    if (
      !report.checks.length ||
      report.ready !== report.checks.every((c) => c.status === "pass")
    )
      throw new Error("Inconsistent provider readiness");
    for (const check of report.checks) {
      checks++;
      if (check.status === "fail") {
        failures++;
        if (/webhook|callback|durable-inbox|lifecycle-store/i.test(check.id))
          webhookFailures++;
      } else if (check.status === "pending") pending++;
      else if (check.status !== "pass")
        throw new Error("Unknown capability status");
    }
  }
  const totals = {
    accepted: 0,
    delivered: 0,
    failed: 0,
    suppressed: 0,
    indeterminate: 0,
    retired: 0,
    skipped: 0,
  };
  let targeted = 0;
  for (const result of fanouts) {
    const sample = {
      accepted: 0,
      delivered: 0,
      failed: 0,
      suppressed: 0,
      indeterminate: 0,
      retired: 0,
      skipped: 0,
    };
    if (result.targeted !== result.outcomes.length)
      throw new Error("Incomplete push outcomes");
    targeted += result.targeted;
    for (const { status, attempts } of result.outcomes) {
      if (
        !Object.hasOwn(sample, status) ||
        !Number.isSafeInteger(attempts) ||
        attempts < 0 ||
        (status === "skipped"
          ? attempts !== 0
          : // A send record that can't be read stops a push before its first try.
            status !== "suppressed" &&
            status !== "indeterminate" &&
            status !== "failed" &&
            !attempts)
      )
        throw new Error("Invalid push outcome");
      sample[status]++;
      retries += Math.max(0, attempts - 1);
    }
    for (const key of Object.keys(sample) as (keyof typeof sample)[]) {
      if (sample[key] !== result[key])
        throw new Error("Inconsistent push counts");
      totals[key] += sample[key];
    }
  }
  if (!Number.isSafeInteger(retries)) throw new Error("Invalid retry total");
  return {
    contract: 1,
    package: "@absolutejs/dispatch",
    kind: "dispatch-readiness",
    observedAt,
    providers: providers.length,
    checks,
    failures,
    pending,
    webhookFailures,
    targeted,
    retries,
    ...totals,
  } as const;
}
