import { z } from "zod";

export const premergeItemStatusSchema = z.enum(["pass", "fail", "unchecked"]);

export const premergeCheckItemSchema = z
  .object({
    status: premergeItemStatusSchema,
    evidence: z.string()
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.status === "pass" && val.evidence.trim().length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["evidence"],
        message: "evidence must be non-empty when status is pass"
      });
    }
  });

export const floorGuardVerdictSchema = z
  .object({
    status: premergeItemStatusSchema,
    exit_code: z.number().int(),
    notes: z.preprocess((val) => (val === null ? undefined : val), z.array(z.string()).optional())
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.status === "pass" && val.exit_code !== 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["exit_code"],
        message: "exit_code must be 0 when floor_guard status is pass"
      });
    }
  });

export const premergeCheckStepSchema = z
  .object({
    title: z.string().trim().min(1).max(140),
    path: z
      .string()
      .trim()
      .regex(
        /^\/(?!\/)[^\s\\]*$/,
        "path must be a relative path starting with a single / and without backslashes"
      )
      .max(200)
      .nullable()
      .optional(),
    instruction: z.string().trim().min(1).max(400),
    expected: z.string().trim().min(1).max(400)
  })
  .strict();

export const premergeVerdictSchema = z
  .object({
    regression: premergeCheckItemSchema,
    side_effects: premergeCheckItemSchema,
    think_ahead: premergeCheckItemSchema,
    compatibility: premergeCheckItemSchema,
    floor_guard: floorGuardVerdictSchema,
    human_summary: z.preprocess(
      (val) => (val === null || (typeof val === "string" && val.trim() === "") ? undefined : val),
      z.string().trim().min(1).max(800).optional()
    ),
    user_visible_changes: z.preprocess(
      (val) => (val === null ? undefined : val),
      z.boolean().optional()
    ),
    check_path: z
      .string()
      .trim()
      .regex(
        /^\/(?!\/)[^\s\\]*$/,
        "check_path must be a relative path starting with a single / and without backslashes"
      )
      .max(200)
      .nullable()
      .optional(),
    check_steps: z.preprocess(
      (val) => (val === null ? undefined : val),
      z.array(premergeCheckStepSchema).max(8).optional()
    )
  })
  .strict();

export type PremergeItemStatus = z.infer<typeof premergeItemStatusSchema>;
export type PremergeCheckItem = z.infer<typeof premergeCheckItemSchema>;
export type PremergeCheckStep = z.infer<typeof premergeCheckStepSchema>;
export type FloorGuardVerdict = z.infer<typeof floorGuardVerdictSchema>;
export type PremergeVerdict = z.infer<typeof premergeVerdictSchema>;

export function isPremergeGreen(verdict: PremergeVerdict): boolean {
  const parsed = premergeVerdictSchema.safeParse(verdict);
  if (!parsed.success) {
    return false;
  }

  const v = parsed.data;
  const items = [v.regression, v.side_effects, v.think_ahead, v.compatibility];
  const allItemsGreen = items.every(
    (item) => item.status === "pass" && item.evidence.trim().length > 0
  );

  return allItemsGreen && v.floor_guard.status === "pass" && v.floor_guard.exit_code === 0;
}
