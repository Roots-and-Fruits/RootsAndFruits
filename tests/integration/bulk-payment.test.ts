import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";

test("bulk payment and receipt writes are atomic, retry-safe and independently editable afterwards", async () => {
  const db = new PGlite();
  const actor = "00000000-0000-4000-8000-000000000001";
  try {
    await db.exec(
      `create role anon; create role authenticated; create role service_role; create schema auth; create table auth.users(id uuid primary key); create function auth.uid() returns uuid language sql as $$select null::uuid$$; insert into auth.users values('${actor}');`,
    );
    for (const file of [
      "202609200001_catalog.sql",
      "202609260001_operations.sql",
      "202610020002_payment_method.sql",
      "202610030002_cancel_before_export.sql",
      "202610160001_pos_receipt.sql",
      "202612020001_payment_method_correction.sql",
      "202612020002_bulk_payment.sql",
    ])
      await db.exec(await readFile(`supabase/migrations/${file}`, "utf8"));
    await db.exec(
      `insert into private.staff values(1,'${actor}','owner','owner@example.test');`,
    );
    async function create() {
      return (
        await db.query<{ id: string }>(
          `insert into checkouts(request_id,request_payload,category,sender,subtotal,discount,total) values(gen_random_uuid(),'{}','product','{}',12000,2000,10000) returning id`,
        )
      ).rows[0].id;
    }
    const [a, b, c, d] = await Promise.all([
      create(),
      create(),
      create(),
      create(),
    ]);
    const pay = (
      request: string,
      ids: string[],
      method: string | null = "card",
      total: number | null = ids.length * 10000,
      staff: string | null = actor,
    ) =>
      db.query<{
        result: {
          orders: { id: string; order_number: number }[];
          total: number;
        };
      }>("select pay_checkouts($1,$2,$3,$4,$5) result", [
        request,
        ids,
        method,
        total,
        staff,
      ]);
    const receipt = (
      ids: string[],
      number: number | null = null,
      expected: Record<string, number | null> | null = null,
      allow = false,
      staff: string | null = actor,
    ) =>
      db.query<{
        result: {
          saved?: boolean;
          expected: Record<string, number | null>;
          duplicates?: number[];
        };
      }>("select manage_pos_receipts($1,$2,$3,$4,$5) result", [
        ids,
        staff,
        number,
        expected === null ? null : JSON.stringify(expected),
        allow,
      ]);
    const request = randomUUID();
    await assert.rejects(pay(request, [a, b], "card", 19999), /합산 결제금액/);
    await assert.rejects(pay(request, [a, a]), /결제할 주문/);
    await assert.rejects(pay(request, []), /결제할 주문/);
    await assert.rejects(pay(request, [a, randomUUID()]), /결제 대기가 아닌/);
    await assert.rejects(pay(request, [a, b], null), /결제 방식/);
    await assert.rejects(
      pay(request, [a, b], "other", 20000, null),
      /관리자 권한/,
    );
    const result = (await pay(request, [b, a])).rows[0].result;
    assert.equal(result.total, 20000);
    assert.deepEqual(result.orders.map((o) => o.id).sort(), [a, b].sort());
    assert.deepEqual((await pay(request, [a, b])).rows[0].result, result);
    await assert.rejects(pay(request, [a, b], "cash"), /요청 내용/);
    await assert.rejects(pay(request, [a, c]), /요청 내용/);
    await assert.rejects(pay(randomUUID(), [a, c]), /결제 대기가 아닌/);
    assert.equal(
      (
        await db.query<{ status: string }>(
          "select status from checkouts where id=$1",
          [c],
        )
      ).rows[0].status,
      "pending",
    );
    const paid = (
      await db.query<{
        paid_at: string;
        payment_method: string;
        total: number;
        discount: number;
      }>(
        "select paid_at::text,payment_method,total,discount from checkouts where id=any($1)",
        [[a, b]],
      )
    ).rows;
    assert.equal(paid[0].paid_at, paid[1].paid_at);
    assert.ok(
      paid.every(
        (o) =>
          o.payment_method === "card" &&
          o.total === 10000 &&
          o.discount === 2000,
      ),
    );
    assert.equal(
      (
        await db.query<{ n: number }>(
          "select count(*)::int n from staff_events where action='pay'",
        )
      ).rows[0].n,
      2,
    );
    assert.equal(
      (
        await db.query<{ n: number }>(
          "select count(*)::int n from staff_events where action='bulk_payment'",
        )
      ).rows[0].n,
      1,
    );
    assert.equal(
      (
        await db.query<{ n: number }>(
          "select count(*)::int n from pos_receipts",
        )
      ).rows[0].n,
      0,
    ); // skipping is valid
    const initial = (await receipt([a, b])).rows[0].result.expected;
    assert.deepEqual(initial, { [a]: null, [b]: null });
    await pay(randomUUID(), [c]);
    await db.query("select manage_pos_receipt($1,$2,26)", [c, actor]);
    const duplicate = (await receipt([a, b], 26, initial)).rows[0].result;
    assert.equal(duplicate.saved, false);
    assert.equal(duplicate.duplicates?.length, 1);
    assert.equal(
      (await receipt([a, b], 26, initial, true)).rows[0].result.saved,
      true,
    );
    assert.equal(
      (await receipt([a, b], 26, initial, true)).rows[0].result.saved,
      true,
    );
    assert.equal(
      (
        await db.query<{ n: number }>(
          "select count(*)::int n from staff_events where action='pos_receipt' and target_id=any($1)",
          [[a, b]],
        )
      ).rows[0].n,
      2,
    );
    // Internal same-number assignments do not produce a duplicate warning.
    assert.equal(
      (await receipt([a, b], 27, { [a]: 26, [b]: 26 })).rows[0].result.saved,
      true,
    );
    await db.query("select manage_pos_receipt($1,$2,28,27)", [a, actor]);
    await assert.rejects(
      receipt([a, b], 29, { [a]: 27, [b]: 27 }),
      /다른 관리자/,
    );
    assert.equal(
      (
        await db.query<{ receipt_number: number }>(
          "select receipt_number from pos_receipts where checkout_id=$1",
          [b],
        )
      ).rows[0].receipt_number,
      27,
    );
    await db.query("select correct_payment_method($1,$2,'cash',0)", [a, actor]);
    assert.equal(
      (
        await db.query<{ payment_method: string }>(
          "select payment_method from checkouts where id=$1",
          [b],
        )
      ).rows[0].payment_method,
      "card",
    );
    await db.query("update checkouts set status='cancelled' where id=$1", [b]);
    await assert.rejects(
      receipt([a, b], 30, { [a]: 28, [b]: 27 }),
      /결제 완료 주문만/,
    );
    await assert.rejects(pay(randomUUID(), [b, d]), /결제 대기가 아닌/);
    await assert.rejects(receipt([a, d]), /결제 완료 후/);
    await assert.rejects(receipt([a, a]), /적용할 주문/);
    await assert.rejects(receipt([a], 0, { [a]: 28 }), /1 이상/);
    await assert.rejects(
      receipt([a], 30, { [a]: 28 }, false, null),
      /관리자 권한/,
    );
    for (const role of ["anon", "authenticated"]) {
      await db.exec(`set role ${role}`);
      await assert.rejects(pay(randomUUID(), [d]), /permission denied/);
      await assert.rejects(receipt([a]), /permission denied/);
      await db.exec("reset role");
    }
  } finally {
    await db.close();
  }
});
