import { z } from "zod";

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
    severity: auditFindingSeveritySchema.default("recommended"),
    verification_step: z.string().trim().min(1).optional(),
    replacement_hint: z.string().trim().min(1).optional()
  })
  .strict();

export const councilReviewVerdictSchema = z
  .object({
    verdict: z.enum(["AGREED", "OBJECTIONS"]),
    summary: z.string().trim().min(1),
    objections: z.array(auditFindingSchema).default([])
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
    tier: auditTierSchema.default("standard"),
    local_eligible: z.boolean().default(false),
    relevance: auditRelevanceVerdictSchema.optional(),
    size: auditSizeSchema.optional(),
    findings: z.array(auditFindingSchema).optional(),
    updated_plan_md: z.string().trim().min(1).optional(),
    audit_summary: z.string().trim().min(1).optional()
  })
  .strict();

export type AuditTier = z.infer<typeof auditTierSchema>;
export type AuditStatus = z.infer<typeof auditStatusSchema>;
export type AuditRelevanceVerdict = z.infer<typeof auditRelevanceVerdictSchema>;
export type AuditSize = z.infer<typeof auditSizeSchema>;
export type AuditFinding = z.infer<typeof auditFindingSchema>;
export type CouncilReviewVerdict = z.infer<typeof councilReviewVerdictSchema>;
export type AuditReport = z.infer<typeof auditReportSchema>;
