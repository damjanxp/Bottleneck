/**
 * Records the README demo (docs/media/demo.gif source video and docs/media/screenshot.png).
 * Skipped unless RECORD_DEMO=1, so CI never runs it:  RECORD_DEMO=1 npx playwright test record-demo
 * Output goes to RECORD_DEMO_DIR (default: ./demo-out, git-ignored by being outside docs/).
 * Convert the .webm to a GIF with ffmpeg afterwards (PROJECT.md, section 8, has the command).
 *
 * It follows a first visit (Phase 6, D-077): the welcome tour, the busiest moment, the comparison
 * with the gate-opening answer first, then the venue editor.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";

const outDir = process.env.RECORD_DEMO_DIR ?? join(process.cwd(), "demo-out");

test.skip(process.env.RECORD_DEMO !== "1", "media recording only; set RECORD_DEMO=1");

test("record the README demo", async ({ browser }) => {
  test.setTimeout(400_000);
  mkdirSync(outDir, { recursive: true });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    recordVideo: { dir: outDir, size: { width: 1280, height: 720 } },
  });
  const page = await context.newPage();
  await page.goto("/#app"); // straight into the app (this context does not get the config storageState)
  const welcome = page.getByTestId("welcome");
  await expect(welcome).toBeVisible();
  await expect(page.getByLabel("Event clock")).toBeVisible();
  await page.waitForTimeout(3500);

  // Step 1: the busiest moment (an exact seek: headless software WebGL is too slow to play there in real time).
  await welcome.getByRole("button", { name: "Jump to the busiest moment" }).click({ timeout: 30_000 });
  await expect(page.getByText(/Re-running the simulation/)).toBeHidden({ timeout: 180_000 });
  await page.waitForTimeout(1500);
  await page.getByRole("button", { name: "Play", exact: true }).click({ timeout: 5000 }).catch(() => undefined);
  await page.waitForTimeout(5000);
  // The still for the README: the crowd at the gates, without the tour line.
  await page.getByRole("button", { name: "Pause", exact: true }).click({ timeout: 3000 }).catch(() => undefined);
  await welcome.evaluate((el) => ((el as HTMLElement).style.visibility = "hidden"));
  await page.screenshot({ path: join(outDir, "screenshot.png") });
  await welcome.evaluate((el) => ((el as HTMLElement).style.visibility = ""));
  await page.waitForTimeout(1000);

  // Step 2: compare 3 vs 5 lanes; the gate-opening question comes first.
  await welcome.getByRole("button", { name: "Compare" }).click();
  const words = page.getByTestId("compare-verdict");
  await expect(words).toContainText("Concert, 5 lanes is better", { timeout: 240_000 });
  await page.waitForTimeout(2500);
  // The gate-opening search itself takes about a minute (too long for a GIF); its card leads the page.
  await expect(page.getByTestId("gate-opening")).toBeVisible();
  await page.waitForTimeout(1500);
  await words.scrollIntoViewIfNeeded();
  await page.waitForTimeout(3500);
  await page.screenshot({ path: join(outDir, "compare.png") });
  await page.mouse.wheel(0, 450);
  await page.waitForTimeout(3500);

  // Step 3: the venue editor.
  await page.getByRole("tab", { name: "Edit venue" }).click();
  await page.waitForTimeout(4000);
  await context.close(); // finalises the video
});
