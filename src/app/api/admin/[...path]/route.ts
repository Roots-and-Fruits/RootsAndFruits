import {
  summarizeExport,
  type ExportSummarySource,
} from "@/features/admin/export-summary";
import { notificationRecipientAllowed } from "@/features/notifications/messages";
import { addDays, dateInSeoul } from "@/features/orders/calculations";
import { z } from "zod";
import { bulkPaymentSchema } from "@/features/admin/bulk-payment";
import { createClient } from "@/lib/supabase/server";
import { createServiceClient } from "@/lib/supabase/service";
import { getStaff } from "@/features/admin/auth";
import {
  markCustomerSession,
  clearCustomerSession,
} from "@/features/auth/server";
import {
  adminTimingLabel,
  createAdminTiming,
  type AdminTiming,
} from "@/lib/admin-timing";
import {
  readBody,
  apiError,
  checkDb,
  checkProductSave,
  checkFruitNoticeDb,
  HttpError,
} from "@/features/admin/http";
import {
  productSchema,
  paymentSchema,
  paymentMethodSchema,
  settingsSchema,
  reorderSubmitSchema,
  type Checkout,
  type Shipment,
} from "@/features/admin/schema";
import { shippingFilename, shippingWorkbook } from "@/features/admin/excel";
import { trackingSaveSchema } from "@/features/admin/tracking";
import {
  scheduleNotifications,
  processShippingDelay,
  notificationsReady,
  notificationRuntime,
  checkNotificationConnection,
} from "@/features/notifications/server";
import {
  NotificationError,
  notificationErrorText,
} from "@/features/notifications/provider";
export const maxDuration = 60;
const uuid = z.string().uuid();
const idsSchema = z
  .array(uuid)
  .min(1)
  .max(1000)
  .refine((a) => new Set(a).size === a.length);
type Context = { params: Promise<{ path: string[] }> };
export async function GET(request: Request, context: Context) {
  const { path } = await context.params;
  const timing = createAdminTiming(`api.${adminTimingLabel(path[0])}`);
  const response = await readAdmin(request, context, timing);
  timing.finish(response);
  return response;
}
async function readAdmin(
  request: Request,
  context: Context,
  timing: AdminTiming,
) {
  try {
    const staffUser = await getStaff(timing);
    if (!staffUser) throw new HttpError("관리자 로그인이 필요합니다.", 401);
    const { path } = await context.params;
    const db = createServiceClient();
    const url = new URL(request.url);
    if (path[0] === "pos-receipts") {
      const result = await db.rpc("manage_pos_receipts", {
        p_ids: idsSchema.parse(url.searchParams.getAll("id")),
        p_actor: staffUser.id,
      });
      if (result.error && ["PGRST202", "42883"].includes(result.error.code))
        throw new HttpError(
          "일괄 결제 DB 업데이트가 필요합니다. 202612020002_bulk_payment.sql을 적용해주세요.",
          503,
        );
      checkDb(result.error);
      return Response.json(result.data, {
        headers: { "Cache-Control": "no-store" },
      });
    }
    if (path[0] === "pos-receipt") {
      const result = await db.rpc("manage_pos_receipt", {
        p_id: uuid.parse(path[1]),
        p_actor: staffUser.id,
      });
      if (result.error && ["PGRST202", "42883"].includes(result.error.code))
        throw new HttpError(
          "영수증번호 DB 업데이트가 필요합니다. 202610160001_pos_receipt.sql을 적용해주세요.",
          503,
        );
      checkDb(result.error);
      return Response.json(result.data, {
        headers: { "Cache-Control": "no-store" },
      });
    }
    if (path[0] === "notifications") {
      const page = z.coerce
        .number()
        .int()
        .min(0)
        .max(1000000)
        .parse(url.searchParams.get("page") || 0);
      const [settings, notifications] = await Promise.all([
        timing.measure("db_notification_settings", () =>
          db
            .from("notification_settings")
            .select("enabled,provider,test_mode")
            .eq("id", 1)
            .single(),
        ),
        timing.measure("db_notifications", () =>
          db
            .from("order_notifications")
            .select(
              "id,event,phone,payload,status,attempts,provider,test_mode,recipient_role,prepared_message,provider_id,provider_code,error_code,created_at,updated_at",
              { count: "exact" },
            )
            .order("created_at", { ascending: false })
            .order("id")
            .range(page * 30, page * 30 + 29),
        ),
      ]);
      checkDb(settings.error);
      checkDb(notifications.error);
      return Response.json(
        {
          enabled: settings.data?.enabled,
          activeProvider: settings.data?.provider,
          activeTestMode: settings.data?.test_mode,
          ...notificationRuntime(),
          rows: notifications.data,
          count: notifications.count,
        },
        { headers: { "Cache-Control": "private, no-store" } },
      );
    }
    if (path[0] === "fruit-notices") {
      const { data, error } = await db
        .from("fruit_notices")
        .select("fruit_type, notice");
      checkFruitNoticeDb(error);
      return Response.json(data, { headers: { "Cache-Control": "no-store" } });
    }
    if (path[0] === "products") {
      const { data, error } = await timing.measure("db_products", () =>
        db.from("products").select("*").order("sort_order").order("id"),
      );
      checkDb(error);
      return Response.json(data);
    }
    if (path[0] === "settings") {
      const [a, b] = await Promise.all([
        timing.measure("db_delivery_settings", () =>
          db.from("delivery_settings").select("*").eq("id", 1).single(),
        ),
        timing.measure("db_shipping_settings", () =>
          db.from("shipping_settings").select("*").eq("id", 1).single(),
        ),
      ]);
      checkDb(a.error);
      checkDb(b.error);
      return Response.json({ ...a.data, ...b.data });
    }
    if (path[0] === "shipping") {
      const { data, error } = await timing.measure("db_shipping", () =>
        db.rpc("list_shipping_work", { p_actor: staffUser.id }),
      );
      if (error && ["PGRST202", "42883"].includes(error.code))
        throw new HttpError(
          "발송관리 DB 업데이트가 필요합니다. 배송 목록 SQL 적용 후 새로고침해주세요.",
          503,
        );
      checkDb(error);
      return Response.json(
        { ...data, serverTime: new Date().toISOString() },
        {
          headers: { "Cache-Control": "private, no-store" },
        },
      );
    }
    if (path[0] === "orders") {
      const filters: Record<string, string> = {};
      for (const name of [
        "number",
        "sender",
        "recipient",
        "status",
        "shipping",
        "date",
        "processing",
        "product",
      ]) {
        const value = url.searchParams.get(name);
        if (value) filters[name] = z.string().max(100).parse(value);
      }
      if (path[1]) filters.id = uuid.parse(path[1]);
      if (filters.number)
        z.coerce.number().int().positive().parse(filters.number);
      if (filters.product) uuid.parse(filters.product);
      for (const key of ["date", "processing"])
        if (filters[key])
          z.string()
            .regex(/^\d{4}-\d{2}-\d{2}$/)
            .parse(filters[key]);
      if (filters.status)
        z.enum(["pending", "paid", "cancelled"]).parse(filters.status);
      if (filters.shipping)
        z.enum(["waiting", "exported", "shipped"]).parse(filters.shipping);
      const page = z.coerce
        .number()
        .int()
        .min(0)
        .max(1000000)
        .parse(url.searchParams.get("page") || 0);
      const { data, error } = await timing.measure("db_orders", () =>
        db.rpc("list_checkouts", {
          p_filters: filters,
          p_page: page,
          p_actor: staffUser.id,
        }),
      );
      checkDb(error);
      return Response.json(data, {
        headers: { "Cache-Control": "private, no-store" },
      });
    }
    if (path[0] === "exports") {
      if (path[1] && path[2] === "summary") {
        const id = uuid.parse(path[1]);
        const batch = await db
          .from("export_batches")
          .select("id")
          .eq("id", id)
          .single();
        checkDb(batch.error);
        const members = await db
          .from("export_members")
          .select(
            "delivery_id,deliveries(order_items(product_id,label,weight_grams,quantity),checkouts(category))",
            { count: "exact" },
          )
          .eq("batch_id", id)
          .range(0, 999)
          .returns<
            {
              delivery_id: string;
              deliveries: {
                order_items: ExportSummarySource["items"];
                checkouts: { category: ExportSummarySource["category"] } | null;
              } | null;
            }[]
          >();
        checkDb(members.error);
        if (
          !members.data?.length ||
          members.data.length !== members.count ||
          members.data.some(
            (m) =>
              !m.deliveries?.checkouts || !m.deliveries.order_items?.length,
          )
        )
          throw new HttpError(
            "출력 묶음의 상품 정보를 모두 불러오지 못했습니다. 다시 시도해주세요.",
            503,
          );
        const sources = members.data.map((m) => ({
          category: m.deliveries!.checkouts!.category,
          items: m.deliveries!.order_items,
        })) as ExportSummarySource[];
        return Response.json(summarizeExport(sources), {
          headers: { "Cache-Control": "private, no-store" },
        });
      }
      if (path[1]) {
        const { data, error } = await timing.measure("db_export_file", () =>
          db
            .from("export_batches")
            .select("filename,file_base64")
            .eq("id", uuid.parse(path[1]))
            .single(),
        );
        checkDb(error);
        return new Response(Buffer.from(data!.file_base64, "base64"), {
          headers: {
            "Content-Type":
              "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(data!.filename)}`,
            "Cache-Control": "private, no-store",
          },
        });
      }
      const page = z.coerce
        .number()
        .int()
        .min(0)
        .parse(url.searchParams.get("page") || 0);
      const { data, error, count } = await timing.measure("db_exports", () =>
        db
          .from("export_batches")
          .select(
            "id,filename,created_at,created_by,export_members(delivery_id,deliveries(recipient,status,processing_date,checkouts(order_number)))",
            { count: "exact" },
          )
          .order("created_at", { ascending: false })
          .range(page * 30, page * 30 + 29),
      );
      checkDb(error);
      const staff = await timing.measure("db_staff_directory", () =>
        db.rpc("staff_directory"),
      );
      checkDb(staff.error);
      const names = new Map(
        (staff.data as { user_id: string; username: string }[]).map((s) => [
          s.user_id,
          s.username,
        ]),
      );
      return Response.json({
        batches: data?.map((b) => ({
          ...b,
          created_by: names.get(b.created_by) ?? b.created_by,
        })),
        count,
      });
    }
    throw new HttpError("찾을 수 없는 요청입니다.", 404);
  } catch (error) {
    return apiError(error);
  }
}
export async function POST(request: Request, context: Context) {
  try {
    const body = await readBody(request);
    const { path } = await context.params;
    if (path[0] === "login") {
      const { username, password } = z
        .object({
          username: z.string().regex(/^[a-zA-Z0-9_-]{3,40}$/),
          password: z.string().min(1).max(200),
        })
        .parse(body);
      const db = createServiceClient();
      const { data: email, error } = await db.rpc("staff_email", {
        p_username: username,
      });
      const client = await createClient();
      // Still authenticate unknown IDs to avoid revealing the staff directory through responses.
      const result = await client.auth.signInWithPassword({
        email: !error && email ? email : "unknown@invalid.local",
        password,
      });
      if (result.error || !(await getStaff())) {
        await client.auth.signOut();
        throw new HttpError("아이디 또는 비밀번호를 확인해주세요.", 401);
      }
      await markCustomerSession(request);
      return Response.json({ ok: true });
    }
    if (path[0] === "logout") {
      const client = await createClient();
      const { error } = await client.auth.signOut({ scope: "local" });
      if (error)
        throw new HttpError("로그아웃하지 못했어요. 다시 시도해주세요.", 503);
      await clearCustomerSession(request);
      return Response.json({ ok: true });
    }
    const staff = await getStaff();
    if (!staff) throw new HttpError("관리자 로그인이 필요합니다.", 401);
    const db = createServiceClient();
    let result;
    if (path[0] === "shipping-delay") {
      if (path[1] === "preview") {
        result = await db.rpc("preview_shipping_delay", {
          p_ids: idsSchema.parse(body.ids),
          p_actor: staff.id,
        });
        if (!result.error)
          result.data = {
            ...result.data,
            testMode: notificationRuntime().testMode,
          };
      } else if (path[1] === "queue") {
        if (!notificationsReady())
          throw new HttpError("서버의 알림 발송 설정을 확인해주세요.");
        const expected = z
          .array(
            z.object({
              phone: z.string().regex(/^01\d{9}$/),
              latestId: uuid.nullable(),
            }),
          )
          .min(1)
          .max(1000)
          .parse(body.expected);
        result = await db.rpc("queue_shipping_delay", {
          p_request: uuid.parse(body.requestId),
          p_ids: idsSchema.parse(body.ids),
          p_expected: expected,
          p_test_mode: notificationRuntime().testMode,
          p_actor: staff.id,
        });
      } else if (path[1] === "process") {
        const id = uuid.parse(body.requestId);
        const requestRow = await db
          .from("shipping_delay_requests")
          .select("id,test_mode")
          .eq("id", id)
          .single();
        checkDb(requestRow.error);
        const runtime = notificationRuntime();
        if (!runtime.ready || requestRow.data!.test_mode !== runtime.testMode)
          throw new HttpError(
            "현재 알림 연결을 확인해주세요. 다른 모드의 요청은 재발송하지 않습니다.",
          );
        const settings = await db
          .from("notification_settings")
          .select("enabled,test_mode,provider")
          .eq("id", 1)
          .single();
        checkDb(settings.error);
        if (
          !settings.data?.enabled ||
          settings.data?.provider !== "aligo" ||
          settings.data?.test_mode !== runtime.testMode
        )
          throw new HttpError("알림톡 연결과 발송 설정을 확인해주세요.");
        await processShippingDelay(id);
        const jobs = await db
          .from("order_notifications")
          .select("status")
          .eq("delay_request_id", id);
        checkDb(jobs.error);
        const counts: Record<string, number> = {};
        for (const job of jobs.data ?? [])
          counts[job.status] = (counts[job.status] ?? 0) + 1;
        return Response.json(
          { counts, testMode: requestRow.data!.test_mode },
          { headers: { "Cache-Control": "no-store" } },
        );
      } else throw new HttpError("찾을 수 없는 요청입니다.", 404);
      if (result.error && ["PGRST202", "42883"].includes(result.error.code))
        throw new HttpError(
          "배송 지연 알림 DB 업데이트가 필요합니다. 202610190002_shipping_delay_notifications.sql을 적용해주세요.",
          503,
        );
    } else if (path[0] === "notifications") {
      if (path[1] === "configure") {
        const enabled = z.boolean().parse(body.enabled);
        if (enabled && !notificationsReady())
          throw new HttpError(
            notificationErrorText("NOTIFICATION_NOT_CONFIGURED"),
          );
        if (enabled) {
          const runtime = await checkNotificationConnection();
          result = await db.rpc("configure_notification_delivery", {
            p_enabled: true,
            p_provider: runtime.provider,
            p_test_mode: runtime.testMode,
            p_actor: staff.id,
          });
        } else
          result = await db.rpc("configure_order_notifications", {
            p_enabled: false,
            p_actor: staff.id,
          });
      } else if (path[1] === "check") {
        return Response.json(await checkNotificationConnection(), {
          headers: { "Cache-Control": "private, no-store" },
        });
      } else if (path[1] === "retry") {
        if (!notificationsReady())
          throw new HttpError("서버의 알림 발송 설정을 확인해주세요.");
        const id = uuid.parse(body.id);
        const notification = await db
          .from("order_notifications")
          .select("provider,recipient_role,event,payload")
          .eq("id", id)
          .single();
        checkDb(notification.error);
        if (
          notification.data?.provider !== "aligo" ||
          !notificationRecipientAllowed(notification.data!)
        )
          throw new HttpError(
            "현재 발송 대상에 해당하는 알림톡만 재시도할 수 있습니다.",
          );
        result = await db.rpc("retry_order_notification", {
          p_id: id,
          p_actor: staff.id,
        });
      } else throw new HttpError("찾을 수 없는 요청입니다.", 404);
    } else if (path[0] === "fruit-notices") {
      const value = z
        .object({
          fruit_type: z.string().trim().min(1).max(80),
          notice: z
            .string()
            .trim()
            .max(500, "안내사항은 500자 이하로 입력해주세요."),
        })
        .parse(body);
      result = await db.rpc("save_fruit_notice", {
        p_fruit: value.fruit_type,
        p_notice: value.notice,
        p_actor: staff.id,
      });
      checkFruitNoticeDb(result.error);
    } else if (path[0] === "products" && path[1] === "order") {
      const value = z
        .object({
          category: z.enum(["product", "experience"]),
          ids: idsSchema,
          expected: z
            .array(
              z.object({
                id: uuid,
                fruit_type: z.string().nullable(),
                sort_order: z.number().int(),
              }),
            )
            .max(1000),
        })
        .parse(body);
      result = await db.rpc("reorder_products", {
        p_category: value.category,
        p_ids: value.ids,
        p_expected: value.expected,
        p_actor: staff.id,
      });
    } else if (path[0] === "products") {
      const { id, ...value } = productSchema.parse(body);
      result = await db.rpc("save_product_with_special_discount", {
        p_id: id,
        p_data: value,
        p_actor: staff.id,
      });
      checkProductSave(result.error, value.category);
    } else if (path[0] === "settings") {
      result = await db.rpc("save_settings", {
        p_data: settingsSchema.parse(body),
        p_actor: staff.id,
      });
    } else if (path[0] === "bulk-payment") {
      const value = bulkPaymentSchema.parse(body);
      result = await db.rpc("pay_checkouts", {
        p_request: value.requestId,
        p_ids: value.ids,
        p_method: value.paymentMethod,
        p_total: value.total,
        p_actor: staff.id,
      });
      if (result.error && ["PGRST202", "42883"].includes(result.error.code))
        throw new HttpError(
          "일괄 결제 DB 업데이트가 필요합니다. 202612020002_bulk_payment.sql을 적용해주세요.",
          503,
        );
    } else if (path[0] === "pos-receipts") {
      const value = z
        .object({
          ids: idsSchema,
          number: z.number().int().min(1).max(2147483647),
          expected: z.record(
            z.string().uuid(),
            z.number().int().positive().nullable(),
          ),
          allowDuplicate: z.boolean().default(false),
        })
        .parse(body);
      result = await db.rpc("manage_pos_receipts", {
        p_ids: value.ids,
        p_actor: staff.id,
        p_number: value.number,
        p_expected: value.expected,
        p_allow_duplicate: value.allowDuplicate,
      });
      if (result.error && ["PGRST202", "42883"].includes(result.error.code))
        throw new HttpError(
          "일괄 결제 DB 업데이트가 필요합니다. 202612020002_bulk_payment.sql을 적용해주세요.",
          503,
        );
    } else if (path[0] === "orders" && path[2] === "reorder") {
      const value = reorderSubmitSchema.parse(body);
      result = await db.rpc(
        value.reorderKind ? "submit_reorder_checkout" : "submit_checkout",
        {
          p_request: value.requestId,
          p_payload: value.order,
          p_actor: staff.id,
          p_original: uuid.parse(path[1]),
          ...(value.reorderKind ? { p_kind: value.reorderKind } : {}),
        },
      );
      if (result.error?.code === "PGRST202")
        throw new HttpError(
          "재접수 구분 DB 업데이트가 필요합니다. 202610110001_reorder_kind.sql을 적용해주세요.",
          503,
        );
    } else if (path[0] === "orders" && path[2] === "payment-method") {
      const value = z
        .object({
          paymentMethod: paymentMethodSchema,
          expectedRevision: z.number().int().nonnegative(),
        })
        .parse(body);
      result = await db.rpc("correct_payment_method", {
        p_id: uuid.parse(path[1]),
        p_actor: staff.id,
        p_method: value.paymentMethod,
        p_expected_revision: value.expectedRevision,
      });
      if (result.error && ["PGRST202", "42883"].includes(result.error.code))
        throw new HttpError(
          "결제 방식 수정 DB 업데이트가 필요합니다. 202612020001_payment_method_correction.sql을 적용해주세요.",
          503,
        );
    } else if (path[0] === "orders") {
      const action = z.enum(["pay", "cancel"]).parse(path[2]);
      const paymentMethod =
        action === "pay" ? paymentSchema.parse(body).paymentMethod : null;
      result = await db.rpc("change_checkout", {
        p_id: uuid.parse(path[1]),
        p_action: action,
        p_payment_method: paymentMethod,
        p_actor: staff.id,
      });
    } else if (path[0] === "pos-receipt") {
      const value = z
        .object({
          number: z.number().int().min(1).max(2147483647),
          expected: z.number().int().positive().nullable(),
          allowDuplicate: z.boolean().default(false),
        })
        .parse(body);
      result = await db.rpc("manage_pos_receipt", {
        p_id: uuid.parse(path[1]),
        p_actor: staff.id,
        p_number: value.number,
        p_expected: value.expected,
        p_allow_duplicate: value.allowDuplicate,
      });
    } else if (path[0] === "notes") {
      result = await db.rpc("save_note", {
        p_id: uuid.parse(path[1]),
        p_note: z.string().max(3000).parse(body.note),
        p_actor: staff.id,
      });
    } else if (path[0] === "tracking" && path[1] === "save") {
      const value = trackingSaveSchema.parse(body);
      result = await db.rpc("save_delivery_tracking", {
        p_changes: value.changes,
        p_request: value.requestId,
        p_actor: staff.id,
      });
      if (result.error && ["PGRST202", "42883"].includes(result.error.code))
        throw new HttpError(
          "송장번호 DB 업데이트가 필요합니다. 송장번호 SQL을 적용해주세요.",
          503,
        );
    } else if (path[0] === "ship") {
      result = await db.rpc("mark_shipped", {
        p_ids: idsSchema.parse(body.ids),
        p_actor: staff.id,
      });
    } else if (path[0] === "exports") {
      const ids = idsSchema.parse(body.ids);
      const batchId = uuid.parse(body.requestId);
      const existing = await db
        .from("export_batches")
        .select("id,export_members(delivery_id)")
        .eq("id", batchId)
        .maybeSingle();
      checkDb(existing.error);
      if (existing.data) {
        if (
          JSON.stringify(
            existing.data.export_members.map((m) => m.delivery_id).sort(),
          ) !== JSON.stringify([...ids].sort())
        )
          throw new HttpError("출력 요청 내용이 변경되었습니다.");
        return Response.json({ id: batchId });
      }
      const [orders, settings] = await Promise.all([
        db.rpc("export_rows", { p_ids: ids, p_actor: staff.id }),
        db.from("shipping_settings").select("*").eq("id", 1).single(),
      ]);
      checkDb(orders.error);
      checkDb(settings.error);
      if (!settings.data?.postal_code || !settings.data?.address)
        throw new HttpError(
          "설정에서 송장 발송지 주소와 우편번호를 입력해주세요.",
        );
      const rows = orders.data as { checkout: Checkout; delivery: Shipment }[];
      if (
        rows.length !== ids.length ||
        rows.some((r) => r.delivery.status !== "waiting")
      )
        throw new HttpError("출력 대상 상태를 다시 확인해주세요.");
      const confirmedFutureIds = z
        .array(uuid)
        .max(1000)
        .default([])
        .parse(body.confirmedFutureIds);
      const tomorrow = addDays(dateInSeoul(), 1);
      if (
        rows.some(
          (r) =>
            r.delivery.processing_date > tomorrow &&
            !confirmedFutureIds.includes(r.delivery.id),
        )
      )
        throw new HttpError(
          "내일 이후 출발 예정인 배송지가 포함되어 있습니다. 목록에서 개별 선택하여 조기 출력을 확인해주세요.",
        );
      const file = await shippingWorkbook(rows, settings.data);
      const filename = shippingFilename();
      result = await db.rpc("commit_export", {
        p_id: batchId,
        p_ids: ids,
        p_filename: filename,
        p_file: file.toString("base64"),
        p_actor: staff.id,
      });
      checkDb(result.error);
      return Response.json({ id: batchId });
    } else throw new HttpError("찾을 수 없는 요청입니다.", 404);
    checkDb(result.error);
    if (
      path[0] === "ship" ||
      (path[0] === "orders" && path[2] === "reorder") ||
      (path[0] === "notifications" && path[1] === "retry")
    )
      scheduleNotifications();
    return Response.json(result.data ?? { ok: true });
  } catch (error) {
    if (error instanceof NotificationError)
      return apiError(new HttpError(notificationErrorText(error.code)));
    return apiError(error);
  }
}
