import { test, expect } from "@playwright/test";
import { mockApi } from "./support/mock-api";

test("на странице логина нет блока «Как работает доступ»", async ({ page }) => {
  await mockApi(page, {
    "GET /api/me": {
      status: 401,
      body: { code: "unauthorized", message: "Требуется вход.", retryable: false, operation_id: "op_factory_mock" },
    },
  });
  await page.goto("/");

  await expect(page.getByRole("heading", { name: "Вход в vibe-chat", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Войти", exact: true })).toBeVisible();

  await expect(page.getByText("Как работает доступ")).toHaveCount(0);
  await expect(page.getByText("При повторном входе вы увидите свои диалоги на любом устройстве.")).toHaveCount(0);
  await expect(page.getByText("Сеанс действует семь дней.")).toHaveCount(0);
  await expect(page.getByText("Выход завершает сеанс только в этом браузере.")).toHaveCount(0);
});
