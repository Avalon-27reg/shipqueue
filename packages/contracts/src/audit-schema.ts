import { z } from "zod";

const nullToUndefined = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((val) => (val === null ? undefined : val), schema);

const optionalNonEmptyString = z.preprocess(
  (val) => (val === null || (typeof val === "string" && val.trim() === "") ? undefined : val),
  z.string().trim().min(1).optional()
);

export const auditStatusSchema = z.enum(["ready", "needs_owner_input", "blocked"]);

export const auditTierSchema = z.enum(["standard", "complex"]);

export const auditRelevanceVerdictSchema = z.enum([
  "not_started",
  "partially_implemented",
  "already_implemented",
  "superseded"
]);

export const auditSizeSchema = z.enum(["S", "M", "L"]);

export const auditFindingSeveritySchema = z.enum(["critical", "recommended", "minor"]);

export const auditFindingSchema = z
  .object({
    phase: z.string().trim().min(1),
    title: z.string().trim().min(1),
    problem: z.string().trim().min(1),
    proposal: z.string().trim().min(1),
    severity: nullToUndefined(auditFindingSeveritySchema.default("recommended")),
    verification_step: optionalNonEmptyString,
    replacement_hint: optionalNonEmptyString
  })
  .strict();

export const auditPlanEditSchema = z
  .object({
    target: z
      .string()
      .min(1)
      .refine((s) => s.trim().length > 0, "target must not be blank"),
    replacement: z.string()
  })
  .strict();

export const councilReviewVerdictSchema = z
  .object({
    verdict: z.enum(["AGREED", "OBJECTIONS"]),
    summary: z.string().trim().min(1),
    objections: nullToUndefined(z.array(auditFindingSchema).default([]))
  })
  .strict();

/**
 * Schema for model-generated audit reports.
 * Strict mode rejects hash fields (plan_sha256, audit_code_sha, audit_trunk_sha):
 * cryptographic and git hashes are always computed by harness code, never by models.
 */
export const auditReportSchema = z
  .object({
    status: auditStatusSchema,
    plan_path: z.string().trim().min(1),
    scope_files: z.array(z.string().trim().min(1)).min(1),
    open_questions: z.array(z.string().trim().min(1)),
    tier: nullToUndefined(auditTierSchema.default("standard")),
    local_eligible: nullToUndefined(z.boolean().default(false)),
    relevance: nullToUndefined(auditRelevanceVerdictSchema.optional()),
    size: nullToUndefined(auditSizeSchema.optional()),
    findings: nullToUndefined(z.array(auditFindingSchema).optional()),
    plan_edits: nullToUndefined(z.array(auditPlanEditSchema).optional()),
    updated_plan_md: optionalNonEmptyString,
    audit_summary: optionalNonEmptyString
  })
  .strict();

export type AuditTier = z.infer<typeof auditTierSchema>;
export type AuditStatus = z.infer<typeof auditStatusSchema>;
export type AuditRelevanceVerdict = z.infer<typeof auditRelevanceVerdictSchema>;
export type AuditSize = z.infer<typeof auditSizeSchema>;
export type AuditFinding = z.infer<typeof auditFindingSchema>;
export type AuditPlanEdit = z.infer<typeof auditPlanEditSchema>;
export type CouncilReviewVerdict = z.infer<typeof councilReviewVerdictSchema>;
export type AuditReport = z.infer<typeof auditReportSchema>;
