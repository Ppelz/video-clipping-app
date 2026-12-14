import { z } from "zod";

export const checkStatusSchema = z.enum(["up", "down", "not_configured"]);

export const healthReportSchema = z.object({
  service: z.string(),
  status: z.enum(["ok", "unavailable"]),
  checks: z.record(z.string(), checkStatusSchema),
});

export type CheckStatus = z.infer<typeof checkStatusSchema>;
export type HealthReport = z.infer<typeof healthReportSchema>;
