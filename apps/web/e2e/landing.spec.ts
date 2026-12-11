/**
 * Redesign 2 (D-082): the landing page. A first visit to "/" shows it; "Open the simulator" enters
 * the app and is remembered; "/#intro" and the header brand bring it back; shared-venue links never
 * show it; the 3D scroll story plays the concert jam and the 3 / 5 lanes toggle clears it; reduced
 * motion gets still frames. The other specs skip the landing page through playwright.config.ts.
 */

import { expect, test, type Page } from "@playwright/test";

// A first-time visitor: none of the config's "landing seen" storage.
test.use({ storageState: { cookies: [], origins: [] } });

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    // CSP violations and script errors count; a failed request (the optional API probe on a dev
    // server without the backend answers 502) does not.
    if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) errors.push(m.text());
  });
  return errors;
}

/** Scrolls the landing page so the story is at `progress` (0..1) of its length. */
async function scrollStory(page: Page, progress: number) {
  await page.getByTestId("landing").evaluate((root, p) => {
    const story = root.querySelector('[data-testid="story"]') as HTMLElement;
    const top = story.offsetTop;
    root.scrollTo({ top: top + (story.offsetHeight - root.clientHeight) * p, behavior: "instant" as ScrollBehavior });
  }, progress);
}

test("[test] first visit shows the landing page; entering the app is remembered", async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto("/");
  const landing = page.getByTestId("landing");
  await expect(landing).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toContainText("See the jam before the doors open.");
  await expect(page).toHaveURL(/#intro$/);
  // The proof numbers come from the engine runs: over a thousand queuing with 3 lanes.
  await expect(page.getByTestId("landing-proof")).toContainText("3 lanes");

  await page.getByRole("button", { name: "Open the simulator" }).first().click();
  await expect(page.getByRole("tab", { name: "Simulate" })).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(/#app$/);
  await expect(landing).toHaveCount(0);

  // Back returns to the landing page, Forward to the app.
  await page.goBack();
  await expect(page.getByTestId("landing")).toBeVisible();
  await page.goForward();
  await expect(page.getByRole("tab", { name: "Simulate" })).toBeVisible();

  // Remembered: "/" now opens the app.
  await page.goto("/");
  await expect(page.getByRole("tab", { name: "Simulate" })).toBeVisible();
  await expect(page.getByTestId("landing")).toHaveCount(0);

  // The header brand goes back to the landing page, and so does /#intro.
  await page.getByRole("button", { name: "Bottleneck home" }).click();
  await expect(page.getByTestId("landing")).toBeVisible();
  await expect(page).toHaveURL(/#intro$/);
  await page.goto("/#app");
  await expect(page.getByTestId("landing")).toHaveCount(0);
  await page.goto("/#intro");
  await expect(page.getByTestId("landing")).toBeVisible();
  expect(errors).toEqual([]);
});

test("[test] a shared-venue link never shows the landing page", async ({ page }) => {
  await page.goto("/v/abcdefghijklmnop");
  await expect(page.getByRole("tablist", { name: "Sections" })).toBeVisible();
  await expect(page.getByTestId("landing")).toHaveCount(0);
});

test("[test] the scroll story plays the jam, and five lanes clear it", async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto("/");
  const stage = page.getByTestId("story-stage");
  await scrollStory(page, 0);
  await expect(stage).toHaveAttribute("data-step", "0");
  await expect(stage).toHaveAttribute("data-scene", /ready|none/);

  const turnstiles = page.getByTestId("readout-row").nth(1);
  const queued = async () => Number((await turnstiles.locator(".font-mono").first().innerText()).replace(/[^0-9]/g, ""));

  // Step 3: the jam, with three lanes.
  await scrollStory(page, 0.74);
  await expect(stage).toHaveAttribute("data-step", "2");
  await expect(page.getByRole("button", { name: "3 lanes" })).toHaveAttribute("aria-pressed", "true");
  await expect.poll(queued).toBeGreaterThan(1000);
  await expect(turnstiles).toContainText("jammed");

  // The toggle: five lanes at the same moment.
  await page.getByRole("button", { name: "5 lanes" }).click();
  await expect.poll(queued).toBeLessThan(150);

  // Step 4 is the fix by itself.
  await scrollStory(page, 0.95);
  await expect(stage).toHaveAttribute("data-step", "3");
  await expect(page.getByRole("button", { name: "5 lanes" })).toHaveAttribute("aria-pressed", "true");
  expect(errors).toEqual([]);
});

test("[test] reduced motion: the story shows still frames", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  const stage = page.getByTestId("story-stage");
  await expect(stage).toHaveAttribute("data-motion", "still");
  await scrollStory(page, 0.6);
  await expect(stage).toHaveAttribute("data-step", "2");
  await expect(page.getByRole("button", { name: "Open the simulator" }).first()).toBeVisible();
});
