import { test, expect } from "@playwright/test";

test("payment correction from list and detail, cancel/error handling and paid-only controls", async ({
  page,
}, testInfo) => {
  const order = {
    id: "20000000-0000-4000-8000-000000000099",
    order_number: 99,
    category: "product",
    sender: { name: "방식수정테스트", phone: "01012345678" },
    subtotal: 30000,
    discount: 0,
    total: 30000,
    status: "paid",
    payment_method: "card",
    payment_method_revision: 0,
    paid_at: "2026-12-01T01:00:00Z",
    original_id: null,
    created_at: "2026-12-01T01:00:00Z",
    deliveries: [],
  };
  let saves = 0;
  let fail = false;
  await page.route("**/api/admin/orders?*", (route) =>
    route.fulfill({ json: { orders: [order], count: 1 } }),
  );
  await page.route(
    `**/api/admin/orders/${order.id}/payment-method`,
    (route) => {
      saves++;
      const body = route.request().postDataJSON();
      expect(body.expectedRevision).toBe(order.payment_method_revision);
      if (fail)
        return route.fulfill({
          status: 400,
          json: {
            error:
              "결제 방식이 변경되었습니다. 창을 닫고 목록을 새로고침한 뒤 다시 열어주세요.",
          },
        });
      order.payment_method = body.paymentMethod;
      order.payment_method_revision++;
      return route.fulfill({
        json: {
          payment_method: order.payment_method,
          payment_method_revision: order.payment_method_revision,
        },
      });
    },
  );
  await page.goto("/namu-admin/login");
  await page.getByLabel("아이디", { exact: true }).fill("owner");
  await page.getByLabel("비밀번호", { exact: true }).fill("test-password-123");
  await page
    .getByRole("button", { name: "관리자 로그인", exact: true })
    .click();
  const editor = page.getByRole("dialog", {
    name: "99번 주문 · 결제 방식 수정",
    exact: true,
  });
  await page
    .getByRole("button", { name: "결제 방식 수정", exact: true })
    .click();
  await expect(editor.getByLabel("카드", { exact: true })).toBeChecked();
  await expect(page.getByText("일시정지", { exact: false })).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("payment-method-editor.png"),
    fullPage: true,
  });
  await expect(
    editor.getByRole("button", { name: "변경 저장" }),
  ).toBeDisabled();
  await expect(
    page.getByRole("dialog", { name: "99번 주문", exact: true }),
  ).toHaveCount(0);
  await editor.getByLabel("현금", { exact: true }).check();
  await editor.getByRole("button", { name: "돌아가기" }).click();
  expect(saves).toBe(0);
  await page
    .getByRole("button", { name: "결제 방식 수정", exact: true })
    .click();
  await editor.getByLabel("입금", { exact: true }).check();
  await editor.getByRole("button", { name: "변경 저장" }).click();
  await expect(editor).toHaveCount(0);
  await expect(page.getByText("· 입금", { exact: true })).toBeVisible();
  await page
    .getByRole("button", { name: "99번 방식수정테스트 주문 상세" })
    .click();
  const detail = page.getByRole("dialog", { name: "99번 주문", exact: true });
  await detail.getByRole("button", { name: "결제 방식 수정" }).click();
  await expect(editor.getByLabel("입금", { exact: true })).toBeChecked();
  await editor.getByLabel("기타", { exact: true }).check();
  fail = true;
  await editor.getByRole("button", { name: "변경 저장" }).click();
  await expect(editor.getByRole("alert")).toContainText(
    "결제 방식이 변경되었습니다",
  );
  fail = false;
  await editor.getByRole("button", { name: "변경 저장" }).click();
  await expect(editor).toHaveCount(0);
  await expect(detail).toContainText("기타");
  expect(order.paid_at).toBe("2026-12-01T01:00:00Z");
  await page.keyboard.press("Escape");
  await page.goto("/namu-admin/orders");
  await expect(
    page.getByRole("button", { name: "결제 방식 수정" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "결제 방식 수정" }).focus();
  await page.keyboard.press("Enter");
  await expect(editor).toBeVisible();
  await page.keyboard.press("Escape");
  for (const status of ["cancelled", "pending"]) {
    order.status = status;
    await page.reload();
    await expect(
      page.getByRole("button", { name: "99번 방식수정테스트 주문 상세" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "결제 방식 수정" }),
    ).toHaveCount(0);
  }
});
