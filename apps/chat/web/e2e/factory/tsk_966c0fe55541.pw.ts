import { test, expect, type Page } from "@playwright/test";
import { mockApi, fixtures } from "./support/mock-api";

async function openComposer(page: Page) {
  await mockApi(page);
  await page.goto("/");
  await page.getByRole("button", { name: fixtures.conversation.title, exact: true }).click();
  await expect(page.getByText("Сообщений пока нет. Напишите первый запрос.", { exact: true })).toBeVisible();
  const composer = page.getByLabel("Сообщение", { exact: true });
  await expect(composer).toBeVisible();
  return composer;
}

test("в поле сообщения можно ввести 4500 символов", async ({ page }) => {
  const composer = await openComposer(page);
  const text = "а".repeat(4500);

  await composer.fill(text);

  await expect(composer).toHaveValue(text);
  await expect(page.getByTestId("composer-counter")).toHaveText("4500 / 4500");
});

test("4501-й символ ввести нельзя", async ({ page }) => {
  const composer = await openComposer(page);
  const text = "а".repeat(4500);

  await composer.fill(text + "б");
  await expect(composer).toHaveValue(text);

  await composer.press("End");
  await composer.pressSequentially("в");
  await expect(composer).toHaveValue(text);
  await expect(page.getByTestId("composer-counter")).toHaveText("4500 / 4500");
});
