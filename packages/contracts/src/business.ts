import { z } from "zod";

/**
 * Business agent contracts (Phase 5).
 *
 * The one rule these schemas exist to enforce: every number that crosses this
 * boundary is a MEASURED value, and its provenance is carried alongside it.
 *
 * `evidence` on a finding and `needsProviderData` on a comparison are not
 * decoration. They are what separates a report a customer can check from one
 * they have to believe, and a UI that dropped them would produce exactly the
 * kind of confident-sounding output this project exists to avoid.
 */

export const SEVERITIES = ["critical", "warning", "note"] as const;
export type Severity = (typeof SEVERITIES)[number];

export const pageSignalsSchema = z.object({
  title: z.string().nullable(),
  metaDescription: z.string().nullable(),
  canonical: z.string().nullable(),
  lang: z.string().nullable(),
  viewport: z.string().nullable(),
  robots: z.string().nullable(),
  openGraph: z.object({
    title: z.string().nullable(),
    description: z.string().nullable(),
    image: z.string().nullable(),
  }),
  twitterCard: z.string().nullable(),
  headings: z.array(z.object({ level: z.number().int(), text: z.string() })),
  /** Approximate. Always labelled as such in any report. */
  wordCount: z.number().int().nonnegative(),
  internalLinkCount: z.number().int().nonnegative(),
  externalLinkCount: z.number().int().nonnegative(),
  externalHosts: z.array(z.string()),
  imageCount: z.number().int().nonnegative(),
  imagesMissingAlt: z.number().int().nonnegative(),
  schemaTypes: z.array(z.string()),
});

export const findingSchema = z.object({
  code: z.string(),
  severity: z.enum(SEVERITIES),
  /** Written for a business owner. */
  message: z.string(),
  /** The measured fact behind the finding. Never empty. */
  evidence: z.string(),
});
export type Finding = z.infer<typeof findingSchema>;

export const pageAuditSchema = z.object({
  requestedUrl: z.string(),
  finalUrl: z.string().nullable(),
  ok: z.boolean(),
  error: z.string().optional(),
  fetchedAt: z.string(),
  signals: pageSignalsSchema.nullable(),
  findings: z.array(findingSchema),
  worstSeverity: z.enum(SEVERITIES).nullable(),
});
export type PageAudit = z.infer<typeof pageAuditSchema>;

export const auditRequestSchema = z.object({
  url: z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .refine((v) => /^https?:\/\//i.test(v), { message: "Must be an http:// or https:// URL" }),
});

export const gapSchema = z.object({
  kind: z.enum([
    "missing_onpage",
    "schema_gap",
    "content_depth",
    "internal_linking",
    "heading_structure",
    "image_alt",
  ]),
  code: z.string(),
  summary: z.string(),
  /** The measured numbers behind the gap. */
  evidence: z.string(),
  severity: z.enum(SEVERITIES),
  effortHours: z.number().positive(),
});
export type Gap = z.infer<typeof gapSchema>;

export const prioritySchema = z.object({
  code: z.string(),
  summary: z.string(),
  severity: z.enum(SEVERITIES),
  effortHours: z.number().positive(),
  score: z.number(),
});
export type Priority = z.infer<typeof prioritySchema>;

export const siteComparisonSchema = z.object({
  subject: pageAuditSchema,
  competitors: z.array(pageAuditSchema),
  unreachable: z.array(z.object({ url: z.string(), reason: z.string() })),
  gaps: z.array(gapSchema),
  /** What this report deliberately does not answer. Must not be dropped. */
  needsProviderData: z.array(z.string()),
  priorities: z.array(prioritySchema),
  competitorsRequested: z.number().int().nonnegative(),
  competitorsMeasured: z.number().int().nonnegative(),
});
export type SiteComparison = z.infer<typeof siteComparisonSchema>;

export const compareRequestSchema = z.object({
  subject: auditRequestSchema.shape.url,
  competitors: z.array(auditRequestSchema.shape.url).min(1).max(12),
});

export const blueprintStepSchema = z.object({
  id: z.string().optional(),
  role: z.string(),
  permissions: z.array(z.string()),
  requiresHumanApproval: z.boolean().default(false),
});
export type BlueprintStep = z.infer<typeof blueprintStepSchema>;

export const blueprintSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  valueLine: z.string(),
  steps: z.array(blueprintStepSchema),
});
export type Blueprint = z.infer<typeof blueprintSchema>;

export const listBlueprintsResponseSchema = z.object({
  blueprints: z.array(blueprintSchema),
});

export const applyBlueprintRequestSchema = z.object({
  blueprint: z.string().trim().min(1),
});

export const applyBlueprintResponseSchema = z.object({
  job: z.object({ id: z.string(), title: z.string().nullable() }),
  blueprint: z.object({ id: z.string(), name: z.string() }),
  participantIds: z.array(z.string()),
  steps: z.array(blueprintStepSchema),
  /** Always false — composing and running are separate, on purpose. */
  started: z.boolean(),
  next: z.string(),
});
export type ApplyBlueprintResponse = z.infer<typeof applyBlueprintResponseSchema>;
// ── human approvals ────────────────────────────────────────────────

export const JOB_APPROVAL_STATUSES = ["pending", "approved", "rejected"] as const;
export type JobApprovalStatus = (typeof JOB_APPROVAL_STATUSES)[number];

/**
 * A decision point a PERSON resolves.
 *
 * Distinct from the `approver` agent role in a blueprint, which is another
 * model forming an opinion. Both exist because they answer different
 * questions: "does this read well?" versus "do we ship this to a customer".
 */
export const jobApprovalSchema = z.object({
  id: z.string(),
  jobId: z.string(),
  jobAgentId: z.string(),
  title: z.string(),
  /** The output under review, so the approver never has to go looking. */
  body: z.string().nullable(),
  detail: z.record(z.string(), z.unknown()),
  status: z.enum(JOB_APPROVAL_STATUSES),
  decisionNote: z.string().nullable(),
  decidedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type JobApprovalDto = z.infer<typeof jobApprovalSchema>;

export const listApprovalsResponseSchema = z.object({
  approvals: z.array(jobApprovalSchema),
  /** The one blocking the job, if any. Drives the "waiting on you" banner. */
  pending: jobApprovalSchema.nullable(),
});
export type ListApprovalsResponse = z.infer<typeof listApprovalsResponseSchema>;

export const decideApprovalRequestSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  note: z.string().trim().max(4_000).optional(),
  /**
   * Resume the job after an approval. Default true.
   *
   * Off is legitimate: it lets someone clear several drafts and run the
   * pipeline once, instead of paying for a model pass per click.
   */
  resume: z.boolean().default(true),
});

/**
 * The INPUT type, not the output type.
 *
 * `resume` has a default, so the parsed output requires it while a caller
 * may legitimately omit it. Typing the parameter as the output would force
 * every caller to write out a value the server was going to pick anyway.
 */
export type DecideApprovalRequest = z.input<typeof decideApprovalRequestSchema>;

export const decideApprovalResponseSchema = z.object({
  approval: jobApprovalSchema,
  participantStatus: z.string(),
  resumed: z.boolean(),
  queued: z.boolean().optional(),
  report: z.unknown().optional(),
});
export type DecideApprovalResponse = z.infer<typeof decideApprovalResponseSchema>;
