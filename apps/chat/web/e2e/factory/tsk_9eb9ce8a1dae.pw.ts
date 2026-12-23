import { test, expect } from "@playwright/test";
import { mockApi, fixtures } from "./support/mock-api";

test("кнопка отправки имеет подсказку и сохраняет поведение", async ({ page }) => {
  await mockApi(page);
  await page.goto("/");
  await page.getByRole("button", { name: fixtures.conversation.title, exact: true }).click();

  const input = page.getByLabel("Сообщение", { exact: true });
  const send = page.getByRole("button", { name: "Отправить", exact: true });

  await expect(input).toBeVisible();
  await expect(send).toBeVisible();
  await expect(send).toHaveAttribute("title", "Отправить сообщение");
  await expect(send).toBeDisabled();

  await input.fill("Проверка отправки");
  await expect(send).toBeEnabled();
  await expect(send).toHaveAttribute("title", "Отправить сообщение");

  await input.fill("");
  await expect(send).toBeDisabled();

  await input.fill("Проверка отправки");
  await send.click();
  await expect(page.getByText(fixtures.reply, { exact: true })).toBeVisible();
  await expect(input).toHaveValue("");
});
