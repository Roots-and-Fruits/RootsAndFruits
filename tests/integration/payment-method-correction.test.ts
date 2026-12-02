import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";

test("payment correction preserves payment/receipt, audits changes and rejects stale, unpaid and unauthorized writes", async () => {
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
    ])
      await db.exec(await readFile(`supabase/migrations/${file}`, "utf8"));
    await db.exec(
      `insert into private.staff values(1,'${actor}','owner','owner@example.test');`,
    );
    const {
      rows: [{ id }],
    } = await db.query<{ id: string }>(
      `insert into checkouts(request_id,request_payload,category,sender,status,paid_at,payment_method,subtotal,total) values(gen_random_uuid(),'{}','product','{}','paid','2026-12-01T01:00:00Z','card',30000,30000) returning id`,
    );
    await db.query("select manage_pos_receipt($1,$2,26)", [id, actor]);
    const snapshot = async () =>
      (
        await db.query(
          "select paid_at,subtotal,total,status,(select receipt_number from pos_receipts where checkout_id=$1) receipt from checkouts where id=$1",
          [id],
        )
      ).rows;
    const before = await snapshot();
    const correct = (
      method: string | null,
      revision: number | null,
      staff: string | null = actor,
    ) =>
      db.query("select correct_payment_method($1,$2,$3,$4)", [
        id,
        staff,
        method,
        revision,
      ]);
    await correct("cash", 0);
    assert.deepEqual(await snapshot(), before);
    await assert.rejects(correct("transfer", 0), /변경되었습니다/);
    await assert.rejects(correct("cash", 0), /변경되었습니다/);
    await correct("cash", 1); // unchanged current value produces no duplicate event
    await correct("card", 1);
    await assert.rejects(correct("other", 0), /변경되었습니다/); // detects card -> cash -> card
    await assert.rejects(correct("invalid", 2), /결제 방식/);
    await assert.rejects(correct(null, 2), /결제 방식/);
    await assert.rejects(correct("other", null), /변경되었습니다/);
    await assert.rejects(correct("other", 2, null), /관리자 권한/);
    await assert.rejects(
      correct("other", 2, "00000000-0000-4000-8000-000000000099"),
      /관리자 권한/,
    );
    const events = (
      await db.query<{ actor: string; details: unknown; created_at: unknown }>(
        "select actor,details,created_at from staff_events where action='payment_method_correction' order by id",
      )
    ).rows;
    assert.equal(events.length, 2);
    assert.equal(events[0].actor, actor);
    assert.ok(events[0].created_at);
    assert.deepEqual(
      events.map((e) => e.details),
      [
        { before: "card", after: "cash", revision: 1 },
        { before: "cash", after: "card", revision: 2 },
      ],
    );
    await db.query("update checkouts set payment_method=null where id=$1", [
      id,
    ]);
    await correct("transfer", 2); // legacy paid order without recorded method
    await db.query("update checkouts set status='cancelled' where id=$1", [id]);
    await assert.rejects(correct("other", 3), /결제 완료 주문만/);
    await db.query(
      "update checkouts set status='pending',payment_method=null where id=$1",
      [id],
    );
    await assert.rejects(correct("other", 3), /결제 완료 주문만/);
    for (const role of ["anon", "authenticated"]) {
      await db.exec(`set role ${role}`);
      await assert.rejects(correct("cash", 3), /permission denied/);
      await db.exec("reset role");
    }
  } finally {
    await db.close();
  }
});
