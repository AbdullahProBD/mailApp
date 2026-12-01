import "server-only";

import { getServerEnv } from "@/lib/env";

export const GOOGLE_WEBHOOK_PATH = "/api/webhooks/google";

export interface GooglePushConfiguration {
  /** Pub/Sub topic resource name passed to Gmail's users.watch. */
  topic: string;
  /** OIDC service account Google uses to sign Pub/Sub deliveries. */
  serviceAccount: string;
  /** Exact audience configured on the Pub/Sub push subscription. */
  audience: string;
}

/**
 * Returns the configured Pub/Sub topic for Gmail watch registration.
 *
 * The topic alone is enough to call users.watch. OIDC verification also needs
 * the service account below; production validation requires both settings to
 * be configured together so a watch cannot be registered without a verifiable
 * webhook.
 */
export function getGooglePushTopic(): string | null {
  return getServerEnv().GMAIL_PUBSUB_TOPIC ?? null;
}

/**
 * Resolves the full Gmail push configuration or returns null when it is
 * incomplete.
 *
 * Push is optional: installations that do not configure it keep working with
 * polling. A webhook is only usable when the matching audience is reachable
 * over HTTPS, because otherwise Google could never deliver the notification we
 * asked it to send.
 */
export function getGooglePushConfiguration(): GooglePushConfiguration | null {
  const env = getServerEnv();
  const topic = env.GMAIL_PUBSUB_TOPIC;
  const serviceAccount = env.GMAIL_PUBSUB_SERVICE_ACCOUNT;
  if (!topic || !serviceAccount) return null;

  try {
    const audience = new URL(GOOGLE_WEBHOOK_PATH, env.APP_URL);
    if (audience.protocol !== "https:") return null;
    return { topic, serviceAccount, audience: audience.toString() };
  } catch {
    return null;
  }
}
