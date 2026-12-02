import { z } from "zod";
import { paymentMethodSchema } from "./schema";

export const bulkPaymentSchema = z.object({
  requestId: z.string().uuid(),
  ids: z
    .array(z.string().uuid())
    .min(1)
    .max(1000)
    .refine((ids) => new Set(ids).size === ids.length),
  paymentMethod: paymentMethodSchema,
  total: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});
export type BulkPaymentRequest = z.infer<typeof bulkPaymentSchema>;
export type BulkPaymentResult = {
  orders: { id: string; order_number: number }[];
  total: number;
};
export const bulkPaymentStorageKey = "admin:bulk-payment";
