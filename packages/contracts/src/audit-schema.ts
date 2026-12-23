import { z } from "zod";

export const auditStatusSchema = z.enum(["ready", "needs_owner_input", "blocked"]);

export const auditTierSchema = z.enum(["standard", "complex"]);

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
    local_eligible: z.boolean().default(false)
  })
  .strict();

export type AuditTier = z.infer<typeof auditTierSchema>;
export type AuditStatus = z.infer<typeof auditStatusSchema>;
export type AuditReport = z.infer<typeof auditReportSchema>;
