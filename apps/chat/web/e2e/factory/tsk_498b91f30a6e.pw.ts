import { test, expect } from "@playwright/test";
import { mockApi, fixtures } from "./support/mock-api";

test("кнопка отправки имеет подсказку и по-прежнему отправляет сообщение", async ({ page }) => {
  await mockApi(page);
  await page.goto("/");
  await page.getByRole("button", { name: fixtures.conversation.title, exact: true }).click();

  const input = page.getByLabel("Сообщение", { exact: true });
  await expect(input).toBeVisible();

  const send = page.getByRole("button", { name: "Отправить", exact: true });
  await expect(send).toBeVisible();
  await expect(send).toHaveAttribute("title", "Отправить сообщение");

  const text = "Проверочное сообщение QA";
  await input.fill(text);
  await expect(send).toBeEnabled();
  await send.click();

  const log = page.getByRole("log", { name: "Сообщения диалога", exact: true });
  await expect(log.getByText(text, { exact: true })).toBeVisible();
  await expect(input).toHaveValue("");
});
