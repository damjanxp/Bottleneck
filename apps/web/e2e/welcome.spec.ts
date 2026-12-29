/**
 * Phase 6 (D-077): a first-time visitor follows the welcome tour without instructions: the busiest
 * moment, a comparison of two scenarios with the answer in words, and the gate-opening question
 * leading the comparison (E6, D-076). Closing the tour is remembered.
 */

import { expect, test } from "@playwright/test";

test("[test] first visit: the welcome tour leads to the busiest moment and a comparison", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/");
  const welcome = page.getByTestId("welcome");
  await expect(welcome).toContainText("Three things to try");
  await expect(welcome).toContainText("Concert, 3 lanes against Concert, 5 lanes");

  // Step 1: the busiest moment; the card shrinks to one line.
  await welcome.getByRole("button", { name: "Jump to the busiest moment" }).click({ timeout: 30_000 });
  await expect(welcome).toContainText("Press Play to watch the queues grow");

  // Step 2: compare, which runs at once and says which is better.
  await welcome.getByRole("button", { name: "Compare" }).click();
  await expect(page.getByRole("tab", { name: "Compare" })).toHaveAttribute("aria-selected", "true");
  // The verdict panel leads with the answer in words, and its tiles carry the verdict per measure.
  const verdict = page.getByTestId("compare-verdict");
  await expect(verdict).toContainText("Concert, 5 lanes is better", { timeout: 240_000 });
  await expect(verdict.locator('[data-measure="stillOutside"]')).toHaveAttribute("data-verdict", "better");

  // The gate-opening question comes first.
  const gate = page.getByTestId("gate-opening");
  await expect(gate).toBeVisible();
  const before = await gate.evaluate((g) => {
    const headline = document.getElementById("compare-headline-heading");
    return headline !== null && (g.compareDocumentPosition(headline) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  });
  expect(before).toBe(true);

  // Closed for good: a reload does not show it again, and the sidebar link brings it back.
  await page.reload();
  await expect(page.getByRole("button", { name: "Show the welcome tour" })).toBeVisible();
  await expect(page.getByTestId("welcome")).toHaveCount(0);
  await page.getByRole("button", { name: "Show the welcome tour" }).click();
  await expect(page.getByTestId("welcome")).toBeVisible();
  expect(errors).toEqual([]);
});

test("[test] the gate-opening question answers in words (E6)", async ({ page }) => {
  test.setTimeout(480_000);
  await page.goto("/");
  await page.getByTestId("welcome").getByRole("button", { name: "Compare" }).click();
  const gate = page.getByTestId("gate-opening");
  await expect(gate).toBeVisible({ timeout: 240_000 });
  await gate.getByRole("button", { name: "Find the latest opening" }).click();
  const answers = gate.getByTestId("gate-answer");
  await expect(answers).toHaveCount(2, { timeout: 200_000 });
  await expect(answers.nth(0)).toContainText("Concert, 3 lanes: not even 2 h before the start is enough");
  await expect(answers.nth(1)).toContainText("Concert, 5 lanes: open the gates 1 h 15 min before the start (18:45) or earlier.");
});
