import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const hibernateSchema = z.object({
  provider: z.string(),
  wakeAt: z.number().nullable(),
  pct: z.number().nullable(),
  pid: z.number().nullable(),
});

export type HibernateStatusItem = z.infer<typeof hibernateSchema>;

export const snapshotOutput = z.object({
  hibernate: z.array(hibernateSchema),
});

export type HibernateSnapshot = z.infer<typeof snapshotOutput>;

/**
 * One poll per sidebar surface: the host-local hibernate state files the agent hooks publish.
 * Usage itself is read from every online host through Paseo's client API.
 */
export const snapshotRpc = defineRpc({
  name: "paseo-tuned.snapshot",
  input: z.object({}),
  output: snapshotOutput,
});
