import { test, expect } from "@playwright/test";
import type { Checkout } from "../../src/features/admin/schema";

test("bulk payment uses real APIs, resumes lost responses, shares one receipt and keeps later edits independent", async ({
  page,
}, info) => {
  await page.goto("/namu-admin/login");
  await page.getByLabel("아이디", { exact: true }).fill("owner");
  await page.getByLabel("비밀번호", { exact: true }).fill("test-password-123");
  await page
    .getByRole("button", { name: "관리자 로그인", exact: true })
    .click();
  await expect(page).toHaveURL(/counter/, { timeout: 20000 });
  const orders = await page.evaluate(async (project) => {
    const orders: Checkout[] = [];
    for (let i = 0; i < 4; i++) {
      const response = await fetch("/api/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          requestId: crypto.randomUUID(),
          order: {
            category: "product",
            sender: {
              name: `일괄${project}${i}`,
              phone: "01012345678",
              privacyConsent: true,
              marketingConsent: false,
            },
            deliveries: [
              {
                recipient: {
                  name: "가상수령인",
                  phone: "01012345678",
                  postalCode: "00000",
                  address: "가상 주소",
                  addressDetail: "상세",
                },
                items: [
                  {
                    productId: "10000000-0000-4000-8000-000000000001",
                    quantity: i === 0 ? 2 : 1,
                  },
                ],
                deliveryMode: "regular",
                requestedDate: "",
              },
            ],
          },
        }),
      });
      if (!response.ok) throw new Error(await response.text());
      const result = await response.json();
      const list = await (
        await fetch(`/api/admin/orders?number=${result.orderNumber}`)
      ).json();
      orders.push(list.orders[0]);
    }
    const post = async (path: string, body: unknown) => {
      const res = await fetch(`/api/admin/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(await res.text());
    };
    await post(`orders/${orders[2].id}/pay`, { paymentMethod: "cash" });
    await post(`pos-receipt/${orders[2].id}`, {
      number: 26,
      expected: null,
      allowDuplicate: true,
    });
    return orders;
  }, info.project.name);
  await page.reload();
  const openCalculator = () =>
    page.getByRole("button", { name: "결제금액 합산", exact: true }).click();
  await openCalculator();
  const calculator = page.getByRole("dialog", {
    name: "결제금액 합산",
    exact: true,
  });
  await expect(
    calculator.getByRole("button", { name: "선택 주문 결제 완료" }),
  ).toBeDisabled();
  for (const order of orders.slice(0, 2))
    await calculator
      .getByRole("checkbox", {
        name: `${order.order_number}번 ${order.sender.name} 선택`,
        exact: true,
      })
      .check();
  await expect(
    calculator.getByRole("region", { name: "선택 주문 합산 결과" }),
  ).toContainText("87,000원");
  let firstRequest: unknown;
  await page.route(
    "**/api/admin/bulk-payment",
    async (route) => {
      firstRequest = route.request().postDataJSON();
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      await route.abort("failed"); // DB committed, browser did not receive acknowledgement
    },
    { times: 1 },
  );
  await calculator.getByRole("button", { name: "선택 주문 결제 완료" }).click();
  const confirmation = page.getByRole("dialog", {
    name: "선택 주문 결제 완료",
    exact: true,
  });
  await expect(confirmation.getByRole("radio", { checked: true })).toHaveCount(
    0,
  );
  await confirmation.getByRole("button", { name: "확인", exact: true }).click();
  await expect(confirmation.getByRole("alert")).toContainText(
    "결제 방식을 선택",
  );
  await confirmation.getByLabel("입금", { exact: true }).check();
  await page.screenshot({
    path: info.outputPath("bulk-payment-confirmation.png"),
    animations: "disabled",
  });
  await confirmation.getByRole("button", { name: "확인", exact: true }).click();
  await expect(
    calculator.getByRole("button", { name: "결제 결과 다시 확인" }),
  ).toBeVisible();
  await page.reload();
  await openCalculator();
  const retry = page.waitForRequest(
    (r) => r.url().endsWith("/api/admin/bulk-payment") && r.method() === "POST",
  );
  await calculator.getByRole("button", { name: "결제 결과 다시 확인" }).click();
  expect((await retry).postDataJSON()).toEqual(firstRequest);
  const picker = page.getByRole("dialog", {
    name: "선택 주문 2건 · POS 영수증번호",
    exact: true,
  });
  await expect(picker).toBeVisible();
  await picker.getByRole("button", { name: "다음 25개" }).click();
  await picker
    .getByRole("button", { name: "영수증번호 26", exact: true })
    .click();
  await expect(picker).toContainText("26번이 이미 사용 중이에요");
  await picker.getByRole("button", { name: "같은 번호로 저장" }).click();
  await expect(picker).toHaveCount(0);
  const saved = await page.evaluate(
    async (ids) => {
      const receipts = await Promise.all(
        ids.map(async (id) =>
          (await fetch(`/api/admin/pos-receipt/${id}`)).json(),
        ),
      );
      const { orders } = await (await fetch("/api/admin/orders")).json();
      return {
        receipts,
        orders: orders.filter((o: Checkout) => ids.includes(o.id)),
      };
    },
    orders.slice(0, 2).map((o) => o.id),
  );
  expect(saved.receipts.map((r) => r.number)).toEqual([26, 26]);
  expect(saved.orders.map((o: Checkout) => o.payment_method)).toEqual([
    "transfer",
    "transfer",
  ]);
  expect(saved.orders[0].paid_at).toBe(saved.orders[1].paid_at);
  const independent = await page.evaluate(
    async ([a, b]) => {
      const post = async (path: string, body: unknown) => {
        const res = await fetch(`/api/admin/${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        if (!res.ok) throw new Error(await res.text());
      };
      await post(`orders/${a}/payment-method`, {
        paymentMethod: "cash",
        expectedRevision: 0,
      });
      await post(`pos-receipt/${a}`, {
        number: 27,
        expected: 26,
        allowDuplicate: true,
      });
      return (await fetch(`/api/admin/pos-receipt/${b}`)).json();
    },
    orders.slice(0, 2).map((o) => o.id),
  );
  expect(independent.number).toBe(26);
  // A separate payment may skip its shared receipt step.
  await openCalculator();
  await calculator
    .getByRole("checkbox", {
      name: `${orders[3].order_number}번 ${orders[3].sender.name} 선택`,
      exact: true,
    })
    .check();
  await calculator.getByRole("button", { name: "선택 주문 결제 완료" }).click();
  await confirmation.getByLabel("카드", { exact: true }).check();
  await confirmation.getByRole("button", { name: "확인", exact: true }).click();
  const skip = page.getByRole("dialog", {
    name: "선택 주문 1건 · POS 영수증번호",
    exact: true,
  });
  await skip.getByRole("button", { name: "건너뛰기 · 닫기" }).click();
  const skipped = await page.evaluate(
    async (id) => (await fetch(`/api/admin/pos-receipt/${id}`)).json(),
    orders[3].id,
  );
  expect(skipped.number).toBeNull();
});
