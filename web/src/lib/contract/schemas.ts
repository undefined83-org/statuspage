// The admin API contract (status-page#66, skill app-server-contract).
// Imports only zod: the admin app, the server, tests and scripts/openapi.mjs
// all read these schemas, so a field renamed on one side fails on the other.
import { z } from "zod";

// ---- Shared pieces --------------------------------------------------------

/** The server's own UUID check (web/src/lib/server/http.ts `uuid`). */
export const Uuid = z
  .string()
  .regex(/^[a-fA-F\d]{8}-[a-fA-F\d]{4}-[a-fA-F\d]{4}-[a-fA-F\d]{4}-[a-fA-F\d]{12}$/);
const Int32 = z.number().int().min(-2147483648).max(2147483647);
/** Component statuses an incident sets, by component id; null clears an override. */
const ComponentStatuses = z.record(Uuid, z.string().nullable());
/** An id the server generated. Typed as a string so fixtures stay readable. */
const Id = z.string().meta({ format: "uuid" });
const Timestamp = z.string().meta({ format: "date-time" });

export const INCIDENT_STATUS = ["investigating", "identified", "monitoring", "resolved"] as const;
export const INCIDENT_IMPACT = ["none", "minor", "major", "critical"] as const;
export const OVERRIDE_STATUS = [
  "operational",
  "degraded",
  "partial_outage",
  "major_outage",
  "maintenance",
] as const;
export const SOURCE_KIND = ["http", "tcp", "tls", "dns"] as const;
export const COMPONENT_STATUS = [...OVERRIDE_STATUS, "unknown"] as const;
export const MAINTENANCE_STATUS = ["scheduled", "in_progress", "verifying", "completed"] as const;
export const NOTIFICATION_STATE = ["pending", "sending", "sent", "failed", "cancelled"] as const;
export const NOTIFICATION_KIND = [
  "verify",
  "incident_created",
  "incident_updated",
  "incident_resolved",
  "maintenance_scheduled",
  "maintenance_reminder",
  "maintenance_started",
  "maintenance_completed",
] as const;

// ---- Requests -------------------------------------------------------------
// These mirror what the server enforced before zod (legacy_body in
// web/src/lib/server/admin.ts): a required field is present and not null, an
// optional one may be null, unknown fields are ignored. Ranges, enums and
// trimming are still checked by each route after parsing, with their own
// messages, so the schemas declare the wire types only. Key order is the
// order the server reports the first invalid field in.

export const PageCreateRequest = z.looseObject({
  slug: z.string(),
  name: z.string(),
  /** Stored as given; defaults to `{}`. */
  branding: z.unknown().optional(),
});
export const PagePatchRequest = z.looseObject({ name: z.string().nullish() });
export const ComponentCreateRequest = z.looseObject({
  name: z.string(),
  description: z.string().nullish(),
  group: z.string().nullish(),
});
export const ComponentPatchRequest = z.looseObject({
  name: z.string().nullish(),
  description: z.string().nullish(),
  group: z.string().nullish(),
  position: Int32.nullish(),
});
export const SourceCreateRequest = z.looseObject({
  kind: z.string(),
  /** Any JSON value, including null; checked per kind by the prober. */
  config: z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(z.unknown()),
    z.record(z.string(), z.unknown()),
  ]),
  interval_seconds: Int32.nullish(),
  timeout_ms: Int32.nullish(),
});
export const SourcePatchRequest = z.looseObject({
  /** Replaces the whole config. */
  config: z.record(z.string(), z.unknown()).optional(),
  interval_seconds: Int32.nullish(),
  timeout_ms: Int32.nullish(),
  /** false stops the check and keeps its history. */
  enabled: z.boolean().nullish(),
});
export const ComponentStatusRequest = z.looseObject({
  /** One of the override statuses, or null to clear the override. */
  status: z.string().nullish(),
});
export const IncidentCreateRequest = z.looseObject({
  /** A template supplies whichever of title and body the request leaves out. */
  template_id: Uuid.nullish(),
  title: z.string().nullish(),
  body: z.string().nullish(),
  status: z.string().nullish(),
  impact: z.string().nullish(),
  component_ids: z.array(Uuid).nullish(),
  component_id: Uuid.nullish(),
  components: ComponentStatuses.nullish(),
});
export const IncidentUpdateCreateRequest = z.looseObject({
  status: z.string(),
  body: z.string(),
  component_ids: z.array(Uuid).nullish(),
  components: ComponentStatuses.nullish(),
});
export const PostmortemRequest = z.looseObject({ body: z.string() });
export const WithdrawRequest = z.looseObject({ reason: z.string() });
export const IncidentComponentsRequest = z.looseObject({ component_ids: z.array(Uuid) });
const maintenance = {
  title: z.string(),
  body: z.string().nullish(),
  scheduled_start: z.string(),
  scheduled_end: z.string(),
  status: z.string().nullish(),
  component_ids: z.array(Uuid).nullish(),
  /** `FREQ=DAILY` or `FREQ=WEEKLY;BYDAY=…`, optionally with INTERVAL; null for a one-off. */
  rrule: z.string().nullish(),
  /** One-offs only: start and complete on their own at the window's edges. */
  auto_start: z.boolean().nullish(),
  auto_complete: z.boolean().nullish(),
};
export const MaintenanceCreateRequest = z.looseObject(maintenance);
export const MaintenancePatchRequest = z.looseObject({ ...maintenance, status: z.string() });

// ---- Responses ------------------------------------------------------------

export const PageSummary = z.object({ id: Id, slug: z.string(), name: z.string() });
export const PageList = z.array(PageSummary);
export const Created = z.object({ id: Id });
export const ComponentSummary = z.object({
  id: Id,
  name: z.string(),
  description: z.string().nullable(),
  group: z.string().nullable(),
  status: z.enum(COMPONENT_STATUS),
  status_override: z.enum(OVERRIDE_STATUS).nullable(),
  public: z.boolean(),
});
export const IncidentSummary = z.object({
  id: Id,
  title: z.string(),
  status: z.enum(INCIDENT_STATUS),
  impact: z.enum(INCIDENT_IMPACT),
  /** The affected components, as a set (status-page#20). Empty = page-wide. */
  component_ids: z.array(Id),
});
export const MaintenanceSummary = z.object({
  id: Id,
  title: z.string(),
  body: z.string().nullable(),
  /** For a series the window is the first occurrence; status is scheduled (active) or completed (ended). */
  status: z.enum(MAINTENANCE_STATUS),
  scheduled_start: Timestamp,
  scheduled_end: Timestamp,
  rrule: z.string().nullable(),
  auto_start: z.boolean(),
  auto_complete: z.boolean(),
  public: z.boolean(),
  component_ids: z.array(Id),
  /** Recorded past occurrences (e.g. imported Kener history). */
  occurrences_recorded: z.number().int(),
  /** The rule for people: "Daily at 02:00 UTC for 45 min". */
  recurrence: z.string().nullable(),
});
export const PageDetail = PageSummary.extend({
  components: z.array(ComponentSummary),
  incidents: z.array(IncidentSummary),
  maintenances: z.array(MaintenanceSummary),
});
export const SourceSummary = z.object({
  id: Id,
  component_id: Id,
  kind: z.enum(SOURCE_KIND),
  /** As stored; its shape depends on the kind. */
  config: z.unknown(),
  interval_seconds: z.number().int(),
  timeout_ms: z.number().int(),
  enabled: z.boolean(),
  /** The latest result, or null before the first check. */
  last_check: z
    .object({
      status: z.enum(OVERRIDE_STATUS),
      latency_ms: z.number().int().nullable(),
      observed_at: Timestamp,
      detail: z.record(z.string(), z.unknown()).nullable(),
    })
    .nullable(),
});
export const SourceList = z.array(SourceSummary);
export const ComponentStatusResult = z.object({ status: z.enum(COMPONENT_STATUS) });
export const IncidentTemplate = z.object({
  id: Id,
  page_id: Id,
  name: z.string(),
  title: z.string(),
  body: z.string(),
  status: z.enum(INCIDENT_STATUS),
  impact: z.enum(INCIDENT_IMPACT),
  /** Components the incident lists without changing their status. */
  component_ids: z.array(Id),
  /** Components whose status the incident sets, by id. */
  components: z.record(z.string(), z.enum(OVERRIDE_STATUS)),
  created_at: Timestamp,
  updated_at: Timestamp,
});
export const IncidentTemplateList = z.array(IncidentTemplate);
export const NotificationRow = z.object({
  id: Id,
  subscriber_id: Id.nullable(),
  channel: z.enum(["email", "webhook"]),
  kind: z.enum(NOTIFICATION_KIND),
  event_id: Id.nullable(),
  state: z.enum(NOTIFICATION_STATE),
  attempts: z.number().int(),
  last_error: z.string().nullable(),
  created_at: Timestamp,
  updated_at: Timestamp,
  next_attempt_at: Timestamp.nullable(),
  sent_at: Timestamp.nullable(),
  cancelled_by: z.string().nullable(),
});
export const NotificationsView = z.object({
  counts: z.object(Object.fromEntries(NOTIFICATION_STATE.map((s) => [s, z.number().int()])) as Record<
    (typeof NOTIFICATION_STATE)[number],
    z.ZodNumber
  >),
  subscribers: z.object({
    pending: z.number().int(),
    confirmed: z.number().int(),
    unsubscribed: z.number().int(),
  }),
  rows: z.array(NotificationRow),
});
export const RetryFailedResult = z.object({ retried: z.number().int() });
export const NotificationActionResult = z.object({
  id: Id,
  state: z.enum(["pending", "cancelled"]),
});

// ---- Part 2 (status-page#66): the rest of the admin API and subscribe ----
// These routes check their own bodies and answer 400 with a message; the
// schemas give the wire types, which every accepted request matches.

/** Metric settings. A new metric needs a name; a change sends only what it changes. */
const metricSettings = {
  show_on_page: z.boolean().optional(),
  name: z.string(),
  suffix: z.string().optional(),
  decimal_places: z.number().int().optional(),
  y_axis_min: z.number().nullable().optional(),
  y_axis_max: z.number().nullable().optional(),
};
export const MetricCreateRequest = z.looseObject(metricSettings);
export const MetricPatchRequest = z.looseObject({ ...metricSettings, name: z.string().optional() });
const MetricPointInput = z.looseObject({
  /** Unix seconds, within the last 28 days and at most 5 minutes ahead. */
  timestamp: z.number(),
  value: z.number(),
});
export const MetricDataRequest = z.looseObject({
  /** One point or a batch of 1–3000. */
  data: z.union([MetricPointInput, z.array(MetricPointInput)]),
});
export const MetricDataQuery = z.object({
  from: z.string().optional().meta({ description: "ISO date or timestamp with a zone; default 24 h before `to`" }),
  to: z.string().optional().meta({ description: "ISO date or timestamp with a zone; default now" }),
});
export const IncidentTemplateCreateRequest = z.looseObject({
  name: z.string(),
  title: z.string(),
  body: z.string(),
  status: z.enum(INCIDENT_STATUS).optional(),
  impact: z.enum(INCIDENT_IMPACT).optional(),
  component_ids: z.array(Uuid).nullish(),
  components: z.record(Uuid, z.enum(OVERRIDE_STATUS)).nullish(),
});
export const IncidentTemplatePatchRequest = IncidentTemplateCreateRequest.partial();
export const IncidentCorrectionRequest = z.looseObject({ title: z.string() });
export const IncidentUpdateCorrectionRequest = z.looseObject({ body: z.string() });
export const VisibilityRequest = z.looseObject({ public: z.boolean() });
export const WebhookRequest = z.looseObject({
  /** An https URL that resolves to a public address. */
  url: z.string(),
  /** Required, except for a Slack, Discord or Telegram address. */
  signing_secret: z.string().optional(),
});
export const SubscriberCsv = z.string().meta({
  description: "CSV with a header row naming an `email` column; at most the import row limit.",
});
export const SubscriberListQuery = z.object({
  state: z.enum(["pending", "confirmed", "unsubscribed"]).optional(),
  limit: z.string().regex(/^\d+$/).optional().meta({ description: "1–100, default 100" }),
  cursor: Uuid.optional().meta({ description: "`nextCursor` of the previous page" }),
});
export const SubscriberExportQuery = z.object({
  state: z.enum(["pending", "confirmed", "unsubscribed"]).optional(),
});
export const ActivityQuery = z.object({
  entity_type: z.string().optional(),
  entity_id: Uuid.optional(),
  limit: z.string().regex(/^\d+$/).optional(),
  cursor: Uuid.optional().meta({ description: "`nextCursor` of the previous page" }),
});
/** The public subscribe form, sent as JSON (forms post the same fields). */
export const SubscribeRequest = z.looseObject({
  /** The page's slug. */
  page: z.string(),
  email: z.string(),
  type: z.enum(["page", "components", "incident", "manage"]).optional(),
  component_ids: z.array(z.string()).optional(),
  incident_id: z.string().optional(),
});

export const Metric = z.object({
  show_on_page: z.boolean().optional(),
  id: Id,
  page_id: Id,
  name: z.string(),
  suffix: z.string(),
  decimal_places: z.number().int(),
  y_axis_min: z.number().nullable(),
  y_axis_max: z.number().nullable(),
  created_at: Timestamp,
  updated_at: Timestamp,
});
export const MetricPoint = z.object({ ts: Timestamp, value: z.number() });
export const MetricList = z.array(Metric.extend({ last_point: MetricPoint.nullable() }));
export const MetricPoints = z.array(MetricPoint);
export const MetricDataAccepted = z.object({ accepted: z.number().int() });
export const ComponentPatchResult = z.object({
  id: Id,
  name: z.string(),
  description: z.string().nullable(),
  group: z.string().nullable(),
  position: z.number().int(),
});
export const IncidentCorrection = z.object({ id: Id, title: z.string() });
export const IncidentUpdateCorrection = z.object({ id: Id, incident_id: Id, body: z.string() });
export const VisibilityResult = z.object({ id: Id, public: z.boolean() });
export const IncidentComponentsResult = z.object({ id: Id, component_ids: z.array(Id) });
export const WithdrawResult = z.object({ id: Id, withdrawn: z.literal(true) });
export const Postmortem = z.object({
  id: Id,
  postmortem_body: z.string().nullable(),
  postmortem_updated_at: Timestamp.nullable(),
  postmortem_published_at: Timestamp.nullable(),
});
export const MaintenanceOccurrences = z.object({
  maintenance_id: Id,
  /** All recorded occurrences; the list holds the latest 100. */
  total: z.number().int(),
  occurrences: z.array(
    z.object({
      starts_at: Timestamp,
      ends_at: Timestamp,
      source_status: z.string().nullable(),
      import_source: z.string().nullable(),
      import_id: z.string().nullable(),
    }),
  ),
});
export const Subscriber = z.object({
  id: Id,
  email: z.string(),
  state: z.enum(["pending", "confirmed", "unsubscribed"]),
  created_at: Timestamp,
  /** What the address follows; a pending address shows what it asked for. */
  scope: z.array(z.enum(["component", "incident", "page"])),
});
export const SubscriberList = z.object({
  subscribers: z.array(Subscriber),
  nextCursor: Id.nullable(),
});
export const SubscriberImportResult = z.object({
  invited: z.number().int(),
  existing: z.number().int(),
});
export const ActivityEntry = z.object({
  id: Id,
  actor: z.string(),
  action: z.string(),
  entity_type: z.string(),
  entity_id: Id.nullable(),
  before: z.unknown(),
  after: z.unknown(),
  created_at: Timestamp,
});
export const ActivityPage = z.object({
  activity: z.array(ActivityEntry),
  nextCursor: Id.nullable(),
});
export const Webhook = z.object({ url: z.string(), secret_set: z.literal(true) });
export const SubscribePending = z.object({ status: z.literal("pending"), message: z.string() });

// status-page#32: API keys. The secret is only in ApiTokenCreated, once.
const TokenScope = z.enum(["read", "admin", "incident:write"]);
// Strict, so a stray field (a hash, a secret) fails the contract check.
const TokenTime = z.iso.datetime({ offset: true });
export const ApiToken = z.strictObject({
  ident: z.string().regex(/^[0-9a-f]{16}$/),
  name: z.string(),
  scope: TokenScope,
  page_id: Uuid.nullable(),
  reporter: z.strictObject({ agent_id: z.string(), name: z.string() }).nullable(),
  created_by: z.string(),
  created_at: TokenTime,
  expires_at: TokenTime.nullable(),
  revoked_at: TokenTime.nullable(),
  revoked_by: z.string().nullable(),
  last_used_at: TokenTime.nullable(),
});
export const ApiTokenList = z.array(ApiToken);
export const ApiTokenCreated = ApiToken.extend({
  token: z.string().startsWith("spat_p_").meta({ description: "The full key. Shown only in this response." }),
});
export const ApiTokenCreateRequest = z.looseObject({
  name: z.string(),
  scope: TokenScope,
  /** Required for incident:write; refused for admin, which covers every page. */
  page_id: Uuid.nullish(),
  /** Only for incident:write: the agent its incident updates are attributed to. */
  reporter: z.object({ agent_id: z.string(), name: z.string() }).nullish(),
  /** RFC 3339 with an offset, or YYYY-MM-DD (UTC midnight); must be in the future. */
  expires_at: z.string().nullish(),
});
export const PageDeleteQuery = z.object({
  confirm: z.string().meta({ description: "The page's slug, repeated to confirm the deletion" }),
});
const RemovedCount = z.int().nonnegative();
export const PageDeletion = z.strictObject({
  page_id: Uuid,
  slug: z.string(),
  name: z.string(),
  created_at: TokenTime,
  deleted_by: z.string(),
  deleted_at: TokenTime,
  removed: z.strictObject({
    components: RemovedCount,
    component_groups: RemovedCount,
    incidents: RemovedCount,
    maintenances: RemovedCount,
    subscribers: RemovedCount,
    metrics: RemovedCount,
    incident_templates: RemovedCount,
    api_tokens: RemovedCount,
    webhooks: RemovedCount,
    audit_entries: RemovedCount,
  }),
});
// status-page#32: per-page roles (web/src/lib/server/page-roles.ts).
export const PAGE_ROLE = ["viewer", "editor", "owner"] as const;
export const PageRole = z.strictObject({
  user_id: z.string().meta({ description: "The user's sign-in subject" }),
  email: z.string().nullable(),
  name: z.string().nullable(),
  role: z.enum(PAGE_ROLE),
  granted_by: z.string(),
  granted_at: TokenTime,
});
export const PageRoleList = z.array(PageRole);
export const PageRolePutRequest = z.looseObject({
  role: z.enum(PAGE_ROLE).meta({
    description: "viewer reads the page; editor also runs incidents and maintenance; owner also manages the page, its components and its roles",
  }),
});
export const ApiTokenListQuery = z.object({
  all: z.enum(["true", "false"]).optional().meta({ description: "`true` also lists revoked keys" }),
});
