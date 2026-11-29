import { defineConfig, devices } from "@playwright/test";

const PORT = "3101";
const DATABASE_PORT = "5434";
const HIBP_PORT = "5435";
const BASE_URL = `https://localhost:${PORT}`;

/**
 * App-level screenshots against the production build.
 *
 * Storybook owns the component/state matrix; this suite covers the assembled
 * screens a component change can break: auth screens, the empty inbox, security
 * settings and the account step-up gate. It runs the same PGlite + HTTPS
 * harness as the end-to-end tests, so no external database is required.
 */
export default defineConfig({
  testDir: "./tests/app-visual",
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  // Owner setup mutates the shared PGlite database; retries cannot replay setup
  // against that already-initialized server state.
  retries: 0,
  reporter: process.env.CI
    ? [["github"], ["html", { open: "never", outputFolder: "playwright-report-app-visual" }]]
    : "list",
  timeout: 240_000,
  expect: {
    timeout: 20_000,
    toHaveScreenshot: {
      animations: "disabled",
      caret: "hide",
      scale: "css",
      maxDiffPixelRatio: 0.001,
    },
  },
  use: {
    baseURL: BASE_URL,
    ignoreHTTPSErrors: true,
    viewport: { width: 1200, height: 900 },
    deviceScaleFactor: 1,
    colorScheme: "light",
    trace: "off",
    // Setup screens briefly display a TOTP secret and recovery codes. Explicit
    // baselines mask them; automatic failure screenshots cannot, so disable them.
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1200, height: 900 },
        deviceScaleFactor: 1,
      },
    },
  ],
  webServer: {
    command: "pnpm build && pnpm exec tsx scripts/e2e-server.ts",
    url: BASE_URL,
    ignoreHTTPSErrors: true,
    reuseExistingServer: !process.env.CI,
    timeout: 300_000,
    env: {
      NODE_ENV: "production",
      NODE_TLS_REJECT_UNAUTHORIZED: "0",
      E2E_PORT: PORT,
      E2E_DATABASE_PORT: DATABASE_PORT,
      E2E_HIBP_PORT: HIBP_PORT,
      OWNER_EMAIL: "owner@example.com",
      SETUP_TOKEN: "app-visual-only-not-a-production-secret-000",
      DATABASE_URL: `postgresql://e2e:e2e@127.0.0.1:${DATABASE_PORT}/mailapp`,
      SUPABASE_URL: "https://e2e.supabase.invalid",
      SUPABASE_SERVICE_ROLE_KEY: "e2e-only-not-a-production-secret-000000",
      ENCRYPTION_KEYS: `v1:${Buffer.alloc(32, 1).toString("base64")}`,
      SESSION_PEPPER: "e2e-only-not-a-production-secret-0000000",
      CRON_SECRET: "e2e-only-not-a-production-secret-0000000",
      UPSTASH_REDIS_REST_URL: "http://127.0.0.1:5439",
      UPSTASH_REDIS_REST_TOKEN: "e2e-only-not-a-production-secret",
      APP_URL: BASE_URL,
      TRUSTED_PROXY_HEADERS: "true",
      HIBP_API_URL: `http://127.0.0.1:${HIBP_PORT}`,
    },
  },
});
