import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const usageWindowSchema = z.object({
  id: z.string(),
  label: z.string(),
  shortLabel: z.string().optional(),
  usedPct: z.number().nullable().optional(),
  remainingPct: z.number().nullable().optional(),
  resetsAt: z.string().nullable().optional(),
  tone: z.string().optional(),
});

const usageReportDataSchema = z.object({
  status: z.string(),
  planLabel: z.string().optional(),
  windows: z.array(usageWindowSchema).optional(),
});

const usageReportSchema = z.object({
  id: z.string(),
  sourceId: z.string(),
  sourceLabel: z.string(),
  account: z.object({ label: z.string().optional() }).optional(),
  icon: z.string().optional(),
  report: usageReportDataSchema.optional(),
  lastSuccessful: z
    .object({
      fetchedAt: z.string().optional(),
      report: usageReportDataSchema.optional(),
    })
    .optional(),
});

const hibernateSchema = z.object({
  provider: z.string(),
  wakeAt: z.number().nullable(),
  pct: z.number().nullable(),
  pid: z.number().nullable(),
});

export const snapshotOutput = z.object({
  reports: z.array(usageReportSchema),
  hibernate: z.array(hibernateSchema),
  error: z.string().nullable(),
});

export type UsageSnapshot = z.infer<typeof snapshotOutput>;

/**
 * The sidebar footer polls one snapshot: subscription reports from the host's
 * `paseo usage ls` and the hibernate state files the agent hooks publish.
 */
export const snapshotRpc = defineRpc({
  name: "paseo-tuned.snapshot",
  input: z.object({}),
  output: snapshotOutput,
});
