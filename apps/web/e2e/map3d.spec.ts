/**
 * The 3D view (3D trial, D-079): Simulate opens in 3D with camera presets, plays without errors
 * under the strict CSP, switches between the night and daylight looks and remembers it, switches to
 * the 2D floor plan and remembers it; the venue editor's 3D preview opens and closes.
 */

import { expect, test } from "@playwright/test";

test("[test] the 3D view: default, presets, playing, the 2D switch and the editor preview", async ({ page }) => {
  test.setTimeout(180_000);
  const problems: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error" && !/status of 502/.test(m.text())) problems.push(m.text());
  });
  page.on("pageerror", (e) => problems.push(e.message));
  await page.addInitScript(() => {
    window.localStorage.setItem("bottleneck.welcome.v1", "closed");
    document.addEventListener("securitypolicyviolation", (e) => console.error(`CSP violation: ${e.violatedDirective} ${e.blockedURI}`));
  });
  await page.goto("/");
  const mode = page.getByRole("group", { name: "Map view" });
  await expect(mode.getByRole("button", { name: "3D" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("main canvas")).toHaveCount(1);

  // Presets and playing at the busiest moment.
  await page.getByRole("button", { name: "Jump to peak" }).click();
  for (const p of ["Top", "Overview", "Worst queue"]) await page.getByRole("button", { name: p, exact: true }).click();
  await page.waitForTimeout(1500);
  await expect(page.locator("main canvas")).toBeVisible();

  // The night "flow" look is the default; Daylight is a toggle, remembered after a reload (D-083 R8).
  const daylight = page.getByRole("button", { name: "Daylight", exact: true });
  await expect(daylight).toHaveAttribute("aria-pressed", "false");
  await daylight.click();
  await expect(daylight).toHaveAttribute("aria-pressed", "true");
  await page.waitForTimeout(800);
  await page.reload();
  await expect(page.getByRole("button", { name: "Daylight", exact: true })).toHaveAttribute("aria-pressed", "true");
  expect(await page.evaluate(() => window.localStorage.getItem("bottleneck.look3d.v1"))).toBe("daylight");
  await page.getByRole("button", { name: "Daylight", exact: true }).click();
  await expect(page.getByRole("button", { name: "Daylight", exact: true })).toHaveAttribute("aria-pressed", "false");

  // 2D, remembered after a reload; then back to 3D.
  await mode.getByRole("button", { name: "2D" }).click();
  await expect(page.getByRole("button", { name: "Worst queue", exact: true })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("group", { name: "Map view" }).getByRole("button", { name: "2D" })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("group", { name: "Map view" }).getByRole("button", { name: "3D" }).click();
  await expect(page.getByRole("button", { name: "Worst queue", exact: true })).toBeVisible();

  // The editor's 3D preview.
  await page.getByRole("tab", { name: "Edit venue" }).click();
  await page.getByRole("button", { name: "3D preview" }).click();
  const preview = page.getByTestId("venue-3d-preview");
  await expect(preview.locator("canvas")).toHaveCount(1);
  await expect(preview.getByRole("alert")).toHaveCount(0);
  await preview.getByRole("button", { name: "Close" }).click();
  await expect(preview).toHaveCount(0);

  expect(problems).toEqual([]);
});
