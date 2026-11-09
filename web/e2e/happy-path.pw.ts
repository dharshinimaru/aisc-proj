import { expect, test } from "@playwright/test";

// Runs against a freshly built server with seeded mock data (4 asks, 17 handled). Tests share server
// state, so this is one ordered story: login → deck → dial → trust → agents → export → delete.
test.describe.configure({ mode: "serial" });

test("happy path", async ({ page }) => {
  // Unauthed → login; wrong key rejected
  await page.goto("/");
  await expect(page).toHaveURL(/\/login$/);
  await page.getByLabel("User key").fill("wrong");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("That key isn't right.")).toBeVisible();

  await page.getByLabel("User key").fill("e2e-key-not-a-secret");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("4 waiting")).toBeVisible();
  const cookie = (await page.context().cookies()).find((c) => c.name === "nod_session");
  expect(cookie?.httpOnly).toBe(true);
  expect(cookie?.value).not.toContain("e2e-key");

  // Deck: yes via button, no via key, not-like-that + chip
  await expect(page.getByText("Push 3 commits to origin/main")).toBeVisible();
  await expect(page.getByText("You usually check pushes to main before they go out.")).toBeVisible();
  await page.getByRole("button", { name: "Yes" }).click();
  await expect(page.getByText("Book United 8:05am nonstop SFO → JFK, $412")).toBeVisible();
  await page.keyboard.press("n");
  await expect(page.getByText("Decline Thursday's vendor call")).toBeVisible();
  await page.getByRole("button", { name: "Not like that" }).click();
  await page.getByRole("button", { name: /^later/ }).click();
  await expect(page.getByText("Renew personify.dev for $14")).toBeVisible();
  await page.getByRole("button", { name: "Yes" }).click();
  await expect(page.getByText("Nothing needs you.")).toBeVisible();
  await expect(page.getByText("Agents handled 17 things today.")).toBeVisible();
  await page.reload(); // answered asks stay answered
  await expect(page.getByText("Nothing needs you.")).toBeVisible();

  // Dial persists across reload
  await page.getByRole("link", { name: "Dial" }).click();
  await expect(page.getByRole("heading", { name: "How much can my agents do without asking?" })).toBeVisible();
  await page.getByRole("radiogroup", { name: "travel autonomy" }).getByRole("radio", { name: "A lot" }).click();
  await page.reload();
  await expect(page.getByRole("radiogroup", { name: "travel autonomy" }).getByRole("radio", { name: "A lot" })).toHaveAttribute("aria-checked", "true");

  // Trust reflects the 4 asks we just answered
  await page.getByRole("link", { name: "Trust" }).click();
  await expect(page.getByText("Agents acted 17 times today.")).toBeVisible();
  await expect(page.getByText("Asked you 4.")).toBeVisible();
  await expect(page.getByText(/than last week|Same number of asks/)).toBeVisible();

  // Revoke
  await page.getByRole("link", { name: "Agents" }).click();
  await page.getByRole("button", { name: "Revoke Inbox agent" }).click();
  await page.reload();
  await expect(page.getByText("Inbox agent")).toHaveCount(0);
  await expect(page.getByText("Travel agent")).toBeVisible();

  // Export downloads JSON for this user
  await page.getByRole("link", { name: "Settings" }).click();
  const [dl] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download my data" }).click()]);
  expect(dl.suggestedFilename()).toMatch(/^nod-export-\d{4}-\d{2}-\d{2}\.json$/);
  const body = JSON.parse(await (await import("node:fs/promises")).readFile((await dl.path())!, "utf8"));
  expect(body.user).toMatch(/^usr_(founder|e2e)$/);
  if (process.env.E2E_MODE !== "mock") {
    // Live: the export is the real DB. Our 4 swipes are in it as explicit outcomes.
    expect(body.outcomes.map((o: { outcome: string; signal: string; note?: string }) => `${o.outcome}/${o.signal}/${o.note ?? ""}`).sort())
      .toEqual(["accepted/explicit/", "accepted/explicit/", "edited/explicit/later", "rejected/explicit/"]);
  }

  // Delete needs the typed phrase, then signs out and wipes data
  const del = page.getByRole("button", { name: "Delete everything" });
  await expect(del).toBeDisabled();
  await page.getByLabel(/type/i).fill("delete everything");
  await del.click();
  await expect(page).toHaveURL(/\/login$/);
});
