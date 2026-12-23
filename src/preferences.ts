import type {
  DispatchChannel,
  EmailMessage,
  PushMessage,
  MessagingMessage,
} from "./index";
import { digest } from "./protection";
export type NotificationRequest = {
  tenant: string;
  account: string;
  operation: string;
  fingerprint: string;
  recipients: { channel: string; destination: string }[];
};
export type NotificationPolicy = {
  verify(request: NotificationRequest): Promise<boolean>;
};
export class DispatchSuppressedError extends Error {
  constructor() {
    super("Dispatch suppressed by current recipient policy");
  }
}
export function notificationRequest(
  account: string,
  channel: DispatchChannel,
  input: EmailMessage | PushMessage | MessagingMessage,
  registration?: { id: string; revision?: string },
): NotificationRequest {
  const m = structuredClone(input);
  const { tenant, idempotencyKey: key } = m;
  if (!tenant || !key || !account) throw Error("Missing notification scope");
  const recipients: NotificationRequest["recipients"] = [];
  if (channel === "email") {
    const e = m as EmailMessage;
    for (const list of [e.to, e.cc, e.bcc]) {
      if (list === undefined && list !== e.to) continue;
      const addresses = Array.isArray(list) ? list : [list];
      if (!addresses.length) throw Error("Missing address");
      for (const destination of addresses) {
        if (
          typeof destination !== "string" ||
          !/^[-a-zA-Z0-9_.+'%]+@[a-zA-Z0-9.-]+$/.test(destination) ||
          /[\r\n]/.test(destination)
        )
          throw Error("Explicit email required");
        recipients.push({ channel, destination });
      }
    }
    if (
      Object.keys(e.headers ?? {}).some((k) =>
        /^(to|cc|bcc|resent-|x-smtpapi)/i.test(k),
      )
    )
      throw Error("Recipient header");
  } else if (channel === "messaging") {
    const s = m as MessagingMessage;
    if (s.sendAt !== undefined || s.fallbacks !== undefined)
      throw Error("Use host scheduling");
    recipients.push({ channel: s.to.transport, destination: s.to.address });
  } else if (channel === "push") {
    const p = m as PushMessage;
    if (
      (p.metadata?.targetType !== undefined &&
        p.metadata.targetType !== "token") ||
      p.to.startsWith("/topics/")
    )
      throw Error("Explicit device required");
    recipients.push({ channel, destination: p.to });
  } else throw Error("Unknown channel");
  if (
    recipients.some(
      (r) =>
        typeof r.channel !== "string" ||
        !r.channel.trim() ||
        typeof r.destination !== "string" ||
        !r.destination.trim(),
    )
  )
    throw Error("Missing recipient");
  return {
    tenant,
    account,
    operation: digest([tenant, account, key, registration?.id ?? null]),
    fingerprint: digest([channel, m, registration?.revision ?? null]),
    recipients,
  };
}
