import { readFile, writeFile } from "node:fs/promises";
import { createDatabase, type Database } from "@job-monitor/db";
import type { EmailMessage } from "@job-monitor/email";
import { expect, test, type Page } from "@playwright/test";
import { E2E_CLOCK_FILE, E2E_CRON_SECRET, E2E_MAILBOX_FILE, E2E_STATE_FILE } from "./paths";

type Counts = {
  jobs: number;
  versions: number;
  events: number;
  outbox: number;
  notifications: number;
};

async function setFixture(standard: string, goal = "job"): Promise<void> {
  await writeFile(E2E_STATE_FILE, JSON.stringify({ standard, goal }), "utf8");
}

async function setClock(value: string): Promise<void> {
  await writeFile(E2E_CLOCK_FILE, `${value}\n`, "utf8");
}

async function mailbox(): Promise<EmailMessage[]> {
  const contents = (await readFile(E2E_MAILBOX_FILE, "utf8")).trim();
  if (!contents) return [];
  return contents.split("\n").map((line) => JSON.parse(line) as EmailMessage);
}

async function counts(db: Database): Promise<Counts> {
  const [row] = await db.$client<
    Array<{
      jobs: number;
      versions: number;
      events: number;
      outbox: number;
      notifications: number;
    }>
  >`
    select
      (select count(*)::int from jobs) as jobs,
      (select count(*)::int from job_versions) as versions,
      (select count(*)::int from job_events) as events,
      (select count(*)::int from notification_outbox) as outbox,
      (select count(*)::int from notifications) as notifications
  `;
  if (!row) throw new Error("E2E count query returned no row");
  return row;
}

async function addSource(
  page: Page,
  input: { company: string; kind: "standard" | "goal"; token: string },
): Promise<string> {
  await page.goto("/sources/new");
  await page.getByLabel("Company name").fill(input.company);
  await page.getByLabel("Company kind").selectOption(input.kind);
  await page.getByLabel("Source name").fill(`${input.company} careers`);
  await page.getByLabel("Career URL").fill(`https://job-boards.greenhouse.io/${input.token}`);
  await page.getByRole("button", { name: "Add source" }).click();
  await expect(page.getByRole("status")).toContainText("Source saved");
  const href = await page.getByRole("link", { name: "View source" }).getAttribute("href");
  if (!href) throw new Error("Created source link was not rendered");
  await page.goto(href);
  await expect(page.getByRole("heading", { name: input.company, level: 1 })).toBeVisible();
  return href;
}

async function scanSource(page: Page, sourceHref: string, outcome: "success" | "failure") {
  await page.goto(sourceHref);
  await page.getByRole("button", { name: "Scan now" }).click();
  if (outcome === "success") {
    await expect(page.getByRole("status")).toContainText("Manual scan completed successfully");
  } else {
    await expect(
      page.getByRole("region", { name: "Source controls" }).getByRole("alert"),
    ).toContainText("The manual scan finished with a source failure");
  }
}

test("complete deterministic lifecycle is idempotent and preserves notification boundaries", async ({
  page,
}) => {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (!databaseUrl) throw new Error("TEST_DATABASE_URL is required for Playwright E2E");
  const db = createDatabase(databaseUrl);

  try {
    await setFixture("initial");
    await setClock("2098-08-27T23:00:00.000Z");
    const standardSource = await addSource(page, {
      company: "E2E Standard",
      kind: "standard",
      token: "e2e-standard",
    });

    await scanSource(page, standardSource, "success");
    await page.goto("/jobs");
    const standardRow = page.getByRole("row").filter({ hasText: "Software Engineer II" });
    await expect(standardRow).toContainText("Active");
    await expect(standardRow).toContainText("Remote — United States");
    await standardRow.getByRole("link", { name: "View Software Engineer II" }).click();
    const qualifications = page.getByRole("region", { name: "Qualifications" });
    await expect(
      qualifications.getByRole("heading", { name: "Minimum requirements" }),
    ).toBeVisible();
    await expect(
      qualifications.getByText("Three years building TypeScript services"),
    ).toBeVisible();
    await expect(
      qualifications.getByRole("heading", { name: "Preferred qualifications" }),
    ).toBeVisible();
    await expect(qualifications.getByText("PostgreSQL experience", { exact: true })).toBeVisible();

    await page.goto("/notifications");
    const immediateRow = page.getByRole("row").filter({ hasText: "Immediate" });
    await expect(immediateRow).toContainText("Delivered");
    expect(await counts(db)).toEqual({
      jobs: 1,
      versions: 1,
      events: 1,
      outbox: 1,
      notifications: 1,
    });

    await scanSource(page, standardSource, "success");
    expect(await counts(db)).toEqual({
      jobs: 1,
      versions: 1,
      events: 1,
      outbox: 1,
      notifications: 1,
    });

    await setFixture("updated");
    await setClock("2098-08-27T23:15:00.000Z");
    await scanSource(page, standardSource, "success");
    expect(await counts(db)).toEqual({
      jobs: 1,
      versions: 2,
      events: 2,
      outbox: 1,
      notifications: 1,
    });
    await page.goto("/jobs");
    await page
      .getByRole("row")
      .filter({ hasText: "Software Engineer II" })
      .getByRole("link", { name: "View Software Engineer II" })
      .click();
    await expect(page.getByText("2 shown", { exact: true })).toHaveCount(2);
    await expect(
      page
        .getByRole("region", { name: "Qualifications" })
        .getByText("Distributed systems experience"),
    ).toBeVisible();

    await setFixture("failure");
    await setClock("2098-08-27T23:25:00.000Z");
    await scanSource(page, standardSource, "failure");
    await page.goto("/jobs");
    await expect(page.getByRole("row").filter({ hasText: "Software Engineer II" })).toContainText(
      "Active",
    );

    await setFixture("incomplete");
    await setClock("2098-08-27T23:30:00.000Z");
    await scanSource(page, standardSource, "failure");
    await page.goto("/jobs");
    await expect(page.getByRole("row").filter({ hasText: "Software Engineer II" })).toContainText(
      "Active",
    );

    await setFixture("empty");
    await setClock("2098-08-27T23:45:00.000Z");
    await scanSource(page, standardSource, "success");
    await page.goto("/jobs");
    await expect(page.getByRole("row").filter({ hasText: "Software Engineer II" })).toContainText(
      "Inactive",
    );

    await setFixture("empty", "job");
    await setClock("2098-08-27T23:55:00.000Z");
    const goalSource = await addSource(page, {
      company: "E2E Goal",
      kind: "goal",
      token: "e2e-goal",
    });
    await scanSource(page, goalSource, "success");
    await page.goto("/jobs");
    const goalRow = page.getByRole("row").filter({ hasText: "Backend Software Engineer" });
    await expect(goalRow).toContainText("Goal company");
    expect((await counts(db)).notifications).toBe(1);
    expect((await counts(db)).outbox).toBe(1);
    const [immediate] = await mailbox();
    expect(immediate?.subject).toBe("1 new apply-now match");
    expect(immediate?.html).toContain("Software Engineer II");
    expect(immediate?.html).not.toContain("Backend Software Engineer");

    await setClock("2098-08-28T00:15:00.000Z");
    const firstDigest = await page.request.get("/api/cron/digest?slot=daily-digest&offset=mdt", {
      headers: { authorization: `Bearer ${E2E_CRON_SECRET}` },
    });
    expect(firstDigest.ok()).toBe(true);
    expect(await firstDigest.json()).toMatchObject({
      skipped: false,
      notifications: { delivered: 1, failed: 0 },
    });
    const messagesAfterDigest = await mailbox();
    expect(messagesAfterDigest).toHaveLength(2);
    expect(messagesAfterDigest[1]?.html).toContain("New goal-company jobs");
    expect(messagesAfterDigest[1]?.html).toContain("Backend Software Engineer");

    await setClock("2098-08-29T00:15:00.000Z");
    const emptyDigest = await page.request.get("/api/cron/digest?slot=daily-digest&offset=mdt", {
      headers: { authorization: `Bearer ${E2E_CRON_SECRET}` },
    });
    expect(emptyDigest.ok()).toBe(true);
    expect(await emptyDigest.json()).toMatchObject({
      skipped: false,
      notifications: { delivered: 1, failed: 0 },
    });
    const messages = await mailbox();
    expect(messages).toHaveLength(3);
    expect(messages[2]?.subject).toBe("Daily job digest: 0 new jobs");
    expect(messages[2]?.html).toContain("No new jobs");
    expect(messages[2]?.html).toContain("Source health");

    await page.goto("/notifications");
    await expect(page.getByRole("row").filter({ hasText: "Digest" })).toHaveCount(2);
    await expect(page.getByText("Delivered", { exact: true })).toHaveCount(3);
  } finally {
    await db.close();
  }
});
