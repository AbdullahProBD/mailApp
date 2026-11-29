import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { chromium } from "@playwright/test";
import { startFlow } from "lighthouse";
import puppeteer from "puppeteer-core";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STATIC_ROOT = path.join(ROOT, "storybook-static");
const OUTPUT_PATH = path.join(ROOT, "test-results", "storybook-cls.json");
const CLS_THRESHOLD = 0.1;
const RUNS_PER_STORY = 3;
const VIEWPORT = { width: 1200, height: 900 };
const STORIES = [
  "primitives-display--skeleton-layouts",
  "primitives-display--skeleton-layout-shift",
];
const LIGHTHOUSE_FLAGS = {
  output: "json",
  onlyAudits: ["cumulative-layout-shift"],
  formFactor: "desktop",
  screenEmulation: {
    width: VIEWPORT.width,
    height: VIEWPORT.height,
    deviceScaleFactor: 1,
    mobile: false,
    disabled: false,
  },
  throttlingMethod: "provided",
  pauseAfterLoadMs: 1000,
  maxWaitForLoad: 30000,
  disableFullPageScreenshot: true,
  channel: "mailapp-storybook-cls",
};

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function getAvailablePort() {
  const reservation = createServer();
  await new Promise((resolve, reject) => {
    reservation.once("error", reject);
    reservation.listen(0, "127.0.0.1", resolve);
  });
  const address = reservation.address();
  if (!address || typeof address === "string") {
    await new Promise((resolve) => reservation.close(resolve));
    throw new Error("Could not reserve a loopback port for Storybook");
  }
  await new Promise((resolve, reject) => {
    reservation.close((error) => (error ? reject(error) : resolve()));
  });
  return address.port;
}

function getSafeEnvironment() {
  const {
    DBUS_SESSION_BUS_ADDRESS,
    DISPLAY,
    HOME,
    LANG,
    LC_ALL,
    PATH,
    TMPDIR,
    WAYLAND_DISPLAY,
    XDG_RUNTIME_DIR,
  } = process.env;
  return Object.fromEntries(
    [
      ["DBUS_SESSION_BUS_ADDRESS", DBUS_SESSION_BUS_ADDRESS],
      ["DISPLAY", DISPLAY],
      ["HOME", HOME],
      ["LANG", LANG],
      ["LC_ALL", LC_ALL],
      ["PATH", PATH],
      ["TMPDIR", TMPDIR],
      ["WAYLAND_DISPLAY", WAYLAND_DISPLAY],
      ["XDG_RUNTIME_DIR", XDG_RUNTIME_DIR],
    ].filter((entry) => entry[1]),
  );
}

async function waitForStorybook(server, baseUrl, getOutput) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (server.exitCode !== null) {
      throw new Error(`Storybook server exited early. ${getOutput()}`);
    }
    try {
      const response = await fetch(`${baseUrl}/index.json`);
      if (response.ok) return;
    } catch {
      // The listener may not have bound yet.
    }
    await delay(250);
  }
  throw new Error(`Storybook server did not become ready. ${getOutput()}`);
}

function storyUrl(baseUrl, storyId) {
  const url = new URL("/iframe.html", baseUrl);
  url.searchParams.set("id", storyId);
  url.searchParams.set("viewMode", "story");
  url.searchParams.set("globals", "theme:light;accent:indigo;density:comfortable");
  return url.toString();
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)];
}

function readCls(step, storyId) {
  const audit = step?.lhr.audits["cumulative-layout-shift"];
  if (step?.lhr.runtimeError || typeof audit?.numericValue !== "number") {
    throw new Error(
      `Lighthouse did not produce CLS for ${storyId}: ${audit?.errorMessage ?? step?.lhr.runtimeError?.message ?? "missing numeric value"}`,
    );
  }
  return audit.numericValue;
}

async function measureStory(browser, baseUrl, storyId) {
  const samples = [];
  for (let runIndex = 0; runIndex < RUNS_PER_STORY; runIndex += 1) {
    const page = await browser.newPage();
    try {
      await page.setViewport(VIEWPORT);
      const flow = await startFlow(page, {
        name: storyId,
        flags: LIGHTHOUSE_FLAGS,
      });
      await flow.navigate(storyUrl(baseUrl, storyId), { name: "story-navigation" });

      const results = [];
      if (storyId === "primitives-display--skeleton-layout-shift") {
        await flow.startTimespan({ name: "skeleton-to-content" });
        const buttons = await page.$$("button");
        let loadButton;
        for (const button of buttons) {
          const label = await button.evaluate((element) => element.textContent?.trim());
          if (label === "Load message") {
            loadButton = button;
            break;
          }
        }
        if (!loadButton) {
          throw new Error(`Expected the Load message button in ${storyId}`);
        }
        await loadButton.click();
        await page.waitForFunction(
          () =>
            document.querySelector('[data-testid="skeleton-content-state"]')?.textContent ===
            "content",
        );
        await page.evaluate(
          () =>
            new Promise((resolve) => {
              requestAnimationFrame(() => requestAnimationFrame(resolve));
            }),
        );
        await flow.endTimespan();
      }

      const flowResult = await flow.createFlowResult();
      for (const step of flowResult.steps) {
        results.push({ name: step.name, cls: readCls(step, storyId) });
      }
      const navigationResult = results.find((step) => step.name === "story-navigation");
      if (!navigationResult) {
        throw new Error(`Lighthouse navigation result was missing for ${storyId}`);
      }
      const interactionResult = results.find((step) => step.name === "skeleton-to-content");
      samples.push({
        navigationCls: navigationResult.cls,
        ...(storyId === "primitives-display--skeleton-layout-shift"
          ? { interactionCls: interactionResult?.cls }
          : {}),
      });
      if (storyId === "primitives-display--skeleton-layout-shift" && !interactionResult) {
        throw new Error(`Lighthouse interaction result was missing for ${storyId}`);
      }
    } finally {
      await page.close();
    }
  }
  return {
    storyId,
    viewport: VIEWPORT,
    runs: samples,
    medianNavigationCls: median(samples.map((sample) => sample.navigationCls)),
    ...(storyId === "primitives-display--skeleton-layout-shift"
      ? {
          medianInteractionCls: median(
            samples
              .map((sample) => sample.interactionCls)
              .filter((value) => typeof value === "number"),
          ),
        }
      : {}),
    threshold: CLS_THRESHOLD,
  };
}

async function run() {
  const storyIndex = JSON.parse(await readFile(path.join(STATIC_ROOT, "index.json"), "utf8"));
  const availableStoryIds = Object.keys(storyIndex.entries);
  for (const storyId of STORIES) {
    if (!availableStoryIds.includes(storyId)) {
      throw new Error(`Required Storybook story is missing from the static build: ${storyId}`);
    }
  }

  const port = Number(process.env.STORYBOOK_PORT ?? 0) || (await getAvailablePort());
  const baseUrl = `http://127.0.0.1:${port}`;
  let serverOutput = "";
  const server = spawn(process.execPath, ["--import", "tsx", "scripts/serve-storybook.ts"], {
    cwd: ROOT,
    env: {
      ...getSafeEnvironment(),
      NODE_ENV: "production",
      STORYBOOK_PORT: String(port),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.setEncoding("utf8");
  server.stderr.setEncoding("utf8");
  server.stdout.on("data", (chunk) => {
    serverOutput += chunk;
  });
  server.stderr.on("data", (chunk) => {
    serverOutput += chunk;
  });

  let browser;
  try {
    await waitForStorybook(server, baseUrl, () => serverOutput.trim());
    browser = await puppeteer.launch({
      executablePath: chromium.executablePath(),
      headless: true,
      env: getSafeEnvironment(),
      // GitHub's Ubuntu runners disable unprivileged user namespaces, so the
      // Chromium sandbox cannot start. This browser only loads the local static
      // Storybook build; no external page is ever opened.
      args: [
        "--disable-gpu",
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
      ],
    });

    const measurements = [];
    for (const storyId of STORIES) {
      measurements.push(await measureStory(browser, baseUrl, storyId));
    }

    await mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
    await writeFile(
      OUTPUT_PATH,
      `${JSON.stringify(
        {
          lighthouseVersion: "13.6.0",
          measuredAt: new Date().toISOString(),
          mode: "desktop Storybook navigation and skeleton-to-content interaction; localhost static build only",
          runsPerStory: RUNS_PER_STORY,
          measurements,
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );

    let failed = false;
    for (const measurement of measurements) {
      const results = [
        ["navigation", measurement.medianNavigationCls],
        ...(measurement.medianInteractionCls === undefined
          ? []
          : [["skeleton-to-content", measurement.medianInteractionCls]]),
      ];
      for (const [label, value] of results) {
        const status = value <= CLS_THRESHOLD ? "PASS" : "FAIL";
        process.stdout.write(
          `${status} ${measurement.storyId} ${label}: median CLS ${value.toFixed(4)} (threshold ${CLS_THRESHOLD.toFixed(2)})\n`,
        );
        if (value > CLS_THRESHOLD) failed = true;
      }
    }
    process.stdout.write(`CLS measurements written to ${path.relative(ROOT, OUTPUT_PATH)}\n`);
    if (failed) process.exitCode = 1;
  } finally {
    if (browser) await browser.close();
    server.kill("SIGTERM");
    await new Promise((resolve) => {
      if (server.exitCode !== null) resolve();
      else {
        server.once("exit", resolve);
        setTimeout(resolve, 5000).unref();
      }
    });
  }
}

run().catch((error) => {
  const message = error instanceof Error ? error.message : "Unknown Lighthouse CLS check failure";
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
