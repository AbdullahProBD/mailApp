import "server-only";

import nodemailer from "nodemailer";
import { z } from "zod";

import { MailSendProviderError } from "@/lib/mail/send";
import {
  createImapClient,
  folderKind,
  type ImapClientFactory,
} from "@/server/services/mail-sync/imap.provider";
import type { OutboundMessage } from "./message";

const smtpServerSchema = z.object({
  host: z.string().min(1).max(255),
  port: z.int().min(1).max(65_535),
  secure: z.boolean(),
});

export interface SmtpTransportConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
}

export interface SmtpTransport {
  sendMail(input: { envelope: { from: string; to: string[] }; raw: Buffer }): Promise<unknown>;
  close(): void;
}

export type SmtpTransportFactory = (config: SmtpTransportConfig) => SmtpTransport;

export type SmtpConfigurationReason = "server-missing" | "credentials-missing";

export class SmtpConfigurationError extends Error {
  constructor(
    message: string,
    readonly reason: SmtpConfigurationReason,
  ) {
    super(message);
    this.name = "SmtpConfigurationError";
  }
}

export interface SmtpSendOptions {
  /** Test seam; production always creates a real nodemailer transport. */
  transportFactory?: SmtpTransportFactory;
  /** Test seam for the best-effort Sent-folder copy. */
  imapClientFactory?: ImapClientFactory;
}

export function createSmtpTransport(config: SmtpTransportConfig): SmtpTransport {
  const transport = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    requireTLS: !config.secure,
    auth: { user: config.user, pass: config.password },
    tls: { rejectUnauthorized: true, minVersion: "TLSv1.2" },
    connectionTimeout: 30_000,
    greetingTimeout: 30_000,
    socketTimeout: 30_000,
  });

  return {
    sendMail: (input) => transport.sendMail(input),
    close: () => {
      transport.close();
    },
  };
}

function resolveSmtpConfig(
  account: { address: string },
  credentials: Record<string, unknown> | null,
): SmtpTransportConfig {
  const server = smtpServerSchema.safeParse(credentials?.smtp);
  if (!server.success) {
    throw new SmtpConfigurationError(
      "This account has no SMTP server configured.",
      "server-missing",
    );
  }
  const user =
    typeof credentials?.user === "string" && credentials.user.length > 0
      ? credentials.user
      : account.address;
  const password =
    typeof credentials?.password === "string" && credentials.password.length <= 1024
      ? credentials.password
      : null;
  if (!password) {
    throw new SmtpConfigurationError(
      "This account needs an app password to send mail.",
      "credentials-missing",
    );
  }

  return {
    host: server.data.host,
    port: server.data.port,
    secure: server.data.secure,
    user,
    password,
  };
}

function smtpFailure(error: unknown): MailSendProviderError {
  const code = (error as { code?: unknown }).code;
  const responseCode = (error as { responseCode?: unknown }).responseCode;
  const message = error instanceof Error ? error.message : "";
  const combined = `${typeof code === "string" ? code : ""} ${message}`;

  const status = typeof responseCode === "number" ? responseCode : undefined;
  if (
    status === 530 ||
    status === 534 ||
    status === 535 ||
    status === 538 ||
    /auth|credential|login|password|authentication failed/i.test(combined)
  ) {
    return new MailSendProviderError(
      "The mail server rejected this account's sign-in.",
      "auth",
      status,
    );
  }
  if (/timeout|timed out|ETIMEDOUT/i.test(combined)) {
    return new MailSendProviderError("The mail server took too long to respond.", "timeout");
  }
  if (status !== undefined && status >= 500) {
    return new MailSendProviderError(
      "The mail server rejected this message. Check the recipients and try again.",
      "rejected",
      status,
    );
  }
  return new MailSendProviderError("Could not send through the mail server.", "network", status);
}

/**
 * Best-effort copy into the account's Sent folder. Some providers reject
 * APPEND or do not expose a Sent mailbox; that must never turn a delivered
 * message into a failed send.
 */
async function appendToSent(
  server: z.infer<typeof smtpServerSchema>,
  config: SmtpTransportConfig,
  raw: Buffer,
  clientFactory: ImapClientFactory,
): Promise<void> {
  let client: ReturnType<ImapClientFactory> | null = null;
  try {
    client = clientFactory(server, config.user, config.password);
    await client.connect();
    const mailboxes = await client.list();
    const sent = mailboxes.find(
      (mailbox) => folderKind(mailbox.path, mailbox.specialUse) === "sent",
    );
    if (sent?.path) await client.append(sent.path, raw, ["\\Seen"]);
  } catch {
    // Best effort only; the SMTP delivery already succeeded.
  } finally {
    if (client) await client.logout().catch(() => undefined);
  }
}

/** Sends the raw message over SMTP using the account's encrypted settings. */
export async function sendSmtpMessage(
  account: { address: string },
  credentials: Record<string, unknown> | null,
  message: OutboundMessage,
  options: SmtpSendOptions = {},
): Promise<void> {
  const config = resolveSmtpConfig(account, credentials);
  const transport = (options.transportFactory ?? createSmtpTransport)(config);

  try {
    await transport.sendMail({ envelope: message.envelope, raw: message.raw });
  } catch (error) {
    throw smtpFailure(error);
  } finally {
    try {
      transport.close();
    } catch {
      // Preserve the delivery result/error above.
    }
  }

  const imap = smtpServerSchema.safeParse(credentials?.imap);
  if (imap.success) {
    await appendToSent(
      imap.data,
      config,
      message.raw,
      options.imapClientFactory ?? createImapClient,
    );
  }
}
