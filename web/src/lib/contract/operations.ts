// Every admin API operation under /api/v1 (status-page#66). The route table in
// web/src/lib/server/admin.ts dispatches them; this table describes them for
// openapi.json, the admin client and the tests. An operation without a
// request or response schema is listed so the count of what is left is
// visible; each later MR fills in more of them.
import type { z } from "zod";
import * as s from "./schemas.ts";

export type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
export type Operation = {
  id: string;
  method: Method;
  /** OpenAPI form, under /api/v1: `/pages/{page_id}`. */
  path: string;
  summary: string;
  /** Success status. 204 has no body. */
  status: 200 | 201 | 202 | 204;
  request?: z.ZodType;
  response?: z.ZodType;
  /** Query parameters, all optional strings on the wire. */
  query?: z.ZodObject;
  /** Media types; JSON unless stated (the subscriber CSV routes). */
  requestType?: "application/json" | "text/csv";
  responseType?: "application/json" | "text/csv";
  /** Public: no admin session or token. */
  anonymous?: true;
};

const op = (
  id: string,
  method: Method,
  path: string,
  summary: string,
  rest: Partial<Omit<Operation, "id" | "method" | "path" | "summary">> = {},
): Operation => ({ id, method, path, summary, status: rest.status ?? 200, ...rest });

export const operations: Operation[] = [
  op("listPageMetrics", "GET", "/pages/{page_id}/metrics", "List a page's metrics", { response: s.MetricList }),
  op("createPageMetric", "POST", "/pages/{page_id}/metrics", "Create a metric", {
    status: 201,
    request: s.MetricCreateRequest,
    response: s.Metric,
  }),
  op("updateMetric", "PATCH", "/metrics/{metric_id}", "Change a metric", {
    request: s.MetricPatchRequest,
    response: s.Metric,
  }),
  op("deleteMetric", "DELETE", "/metrics/{metric_id}", "Delete a metric", { status: 204 }),
  op("listMetricData", "GET", "/metrics/{metric_id}/data", "Read a metric's points", {
    query: s.MetricDataQuery,
    response: s.MetricPoints,
  }),
  op("addMetricData", "POST", "/metrics/{metric_id}/data", "Add metric points", {
    status: 201,
    request: s.MetricDataRequest,
    response: s.MetricDataAccepted,
  }),
  op("listApiTokens", "GET", "/tokens", "List API keys", { response: s.ApiTokenList, query: s.ApiTokenListQuery }),
  op("createApiToken", "POST", "/tokens", "Create an API key", {
    status: 201,
    request: s.ApiTokenCreateRequest,
    response: s.ApiTokenCreated,
  }),
  op("getApiToken", "GET", "/tokens/{ident}", "Read an API key", { response: s.ApiToken }),
  op("revokeApiToken", "DELETE", "/tokens/{ident}", "Revoke an API key", { status: 204 }),
  op("listPages", "GET", "/pages", "List pages", { response: s.PageList }),
  op("createPage", "POST", "/pages", "Create a page", {
    status: 201,
    request: s.PageCreateRequest,
    response: s.Created,
  }),
  op("getPage", "GET", "/pages/{page_id}", "Read a page with its components, incidents and maintenance", {
    response: s.PageDetail,
  }),
  op("updatePage", "PATCH", "/pages/{page_id}", "Rename a page", {
    request: s.PagePatchRequest,
    response: s.PageDetail,
  }),
  op("deletePage", "DELETE", "/pages/{page_id}", "Delete a page and everything on it", {
    query: s.PageDeleteQuery,
    response: s.PageDeletion,
  }),
  op("listPageRoles", "GET", "/pages/{page_id}/roles", "List who has a role on a page", { response: s.PageRoleList }),
  op("getPageRole", "GET", "/pages/{page_id}/roles/{user_id}", "Read one user's role on a page", { response: s.PageRole }),
  op("setPageRole", "PUT", "/pages/{page_id}/roles/{user_id}", "Give a user a role on a page", {
    request: s.PageRolePutRequest,
    response: s.PageRole,
  }),
  op("removePageRole", "DELETE", "/pages/{page_id}/roles/{user_id}", "Remove a user's role on a page", { status: 204 }),
  op("updateComponent", "PATCH", "/components/{component_id}", "Change a component", {
    request: s.ComponentPatchRequest,
    response: s.ComponentPatchResult,
  }),
  op("deleteComponent", "DELETE", "/components/{component_id}", "Delete a component", { status: 204 }),
  op("createComponent", "POST", "/pages/{page_id}/components", "Create a component", {
    status: 201,
    request: s.ComponentCreateRequest,
    response: s.Created,
  }),
  op("createIncident", "POST", "/pages/{page_id}/incidents", "Open an incident", {
    status: 201,
    request: s.IncidentCreateRequest,
    response: s.Created,
  }),
  op("createMaintenance", "POST", "/pages/{page_id}/maintenances", "Schedule maintenance", {
    status: 201,
    request: s.MaintenanceCreateRequest,
    response: s.Created,
  }),
  op("listIncidentTemplates", "GET", "/pages/{page_id}/incident-templates", "List incident templates", {
    response: s.IncidentTemplateList,
  }),
  op("createIncidentTemplate", "POST", "/pages/{page_id}/incident-templates", "Create an incident template", {
    status: 201,
    request: s.IncidentTemplateCreateRequest,
    response: s.IncidentTemplate,
  }),
  op("getIncidentTemplate", "GET", "/incident-templates/{template_id}", "Read an incident template", {
    response: s.IncidentTemplate,
  }),
  op("updateIncidentTemplate", "PATCH", "/incident-templates/{template_id}", "Change an incident template", {
    request: s.IncidentTemplatePatchRequest,
    response: s.IncidentTemplate,
  }),
  op("deleteIncidentTemplate", "DELETE", "/incident-templates/{template_id}", "Delete an incident template", {
    status: 204,
  }),
  op("createSource", "POST", "/components/{component_id}/sources", "Add a status check", {
    status: 201,
    request: s.SourceCreateRequest,
    response: s.Created,
  }),
  op("listSources", "GET", "/pages/{page_id}/sources", "List a page's status checks", {
    response: s.SourceList,
  }),
  op("updateSource", "PATCH", "/sources/{source_id}", "Change, stop or restart a status check", {
    request: s.SourcePatchRequest,
    response: s.SourceSummary,
  }),
  op("setComponentStatus", "POST", "/components/{component_id}/status", "Set or clear a status override", {
    request: s.ComponentStatusRequest,
    response: s.ComponentStatusResult,
  }),
  op("createIncidentUpdate", "POST", "/incidents/{incident_id}/updates", "Post an incident update", {
    status: 201,
    request: s.IncidentUpdateCreateRequest,
    response: s.Created,
  }),
  op("correctIncident", "PATCH", "/incidents/{incident_id}", "Correct an incident's title", {
    request: s.IncidentCorrectionRequest,
    response: s.IncidentCorrection,
  }),
  op("correctIncidentUpdate", "PATCH", "/incidents/{incident_id}/updates/{update_id}", "Correct an update's text", {
    request: s.IncidentUpdateCorrectionRequest,
    response: s.IncidentUpdateCorrection,
  }),
  op("setComponentVisibility", "PUT", "/components/{component_id}/visibility", "Show or hide a component", {
    request: s.VisibilityRequest,
    response: s.VisibilityResult,
  }),
  op("setMaintenanceVisibility", "PUT", "/maintenances/{maintenance_id}/visibility", "Show or hide maintenance", {
    request: s.VisibilityRequest,
    response: s.VisibilityResult,
  }),
  op("setIncidentComponents", "PUT", "/incidents/{incident_id}/components", "Replace an incident's components", {
    request: s.IncidentComponentsRequest,
    response: s.IncidentComponentsResult,
  }),
  op("withdrawIncident", "POST", "/incidents/{incident_id}/withdraw", "Withdraw an incident", {
    request: s.WithdrawRequest,
    response: s.WithdrawResult,
  }),
  op("savePostmortem", "PUT", "/incidents/{incident_id}/postmortem", "Save a postmortem draft", {
    request: s.PostmortemRequest,
    response: s.Postmortem,
  }),
  op("deletePostmortem", "DELETE", "/incidents/{incident_id}/postmortem", "Delete a postmortem", {
    response: s.Postmortem,
  }),
  op("publishPostmortem", "POST", "/incidents/{incident_id}/postmortem/publish", "Publish a postmortem", {
    response: s.Postmortem,
  }),
  op("unpublishPostmortem", "POST", "/incidents/{incident_id}/postmortem/unpublish", "Unpublish a postmortem", {
    response: s.Postmortem,
  }),
  op("updateMaintenance", "PATCH", "/maintenances/{maintenance_id}", "Change maintenance", {
    request: s.MaintenancePatchRequest,
    response: s.Created,
  }),
  op("deleteMaintenance", "DELETE", "/maintenances/{maintenance_id}", "Cancel and delete maintenance", {
    status: 204,
  }),
  op("listMaintenanceOccurrences", "GET", "/maintenances/{maintenance_id}/occurrences", "List recorded occurrences", {
    response: s.MaintenanceOccurrences,
  }),
  op("listSubscribers", "GET", "/pages/{page_id}/subscribers", "List subscribers", {
    query: s.SubscriberListQuery,
    response: s.SubscriberList,
  }),
  op("listPageActivity", "GET", "/pages/{page_id}/activity", "Read the page's activity log", {
    query: s.ActivityQuery,
    response: s.ActivityPage,
  }),
  op("exportSubscribers", "GET", "/pages/{page_id}/subscribers/export", "Export subscribers as CSV", {
    query: s.SubscriberExportQuery,
    response: s.SubscriberCsv,
    responseType: "text/csv",
  }),
  op("importSubscribers", "POST", "/pages/{page_id}/subscribers/import", "Import subscribers from CSV", {
    request: s.SubscriberCsv,
    requestType: "text/csv",
    response: s.SubscriberImportResult,
  }),
  op("getSubscriber", "GET", "/pages/{page_id}/subscribers/{subscriber_id}", "Read a subscriber", {
    response: s.Subscriber,
  }),
  op("unsubscribeSubscriber", "DELETE", "/pages/{page_id}/subscribers/{subscriber_id}", "Unsubscribe a subscriber", {
    response: s.Subscriber,
  }),
  op("getWebhook", "GET", "/pages/{page_id}/webhook", "Read the incident webhook", { response: s.Webhook }),
  op("setWebhook", "PUT", "/pages/{page_id}/webhook", "Set the incident webhook", {
    request: s.WebhookRequest,
    response: s.Webhook,
  }),
  op("deleteWebhook", "DELETE", "/pages/{page_id}/webhook", "Remove the incident webhook", { status: 204 }),
  op("listNotifications", "GET", "/pages/{page_id}/notifications", "Read the notification outbox", {
    response: s.NotificationsView,
  }),
  op("retryFailedNotifications", "POST", "/pages/{page_id}/notifications/retry-failed", "Retry every failed notification", {
    response: s.RetryFailedResult,
  }),
  op("retryNotification", "POST", "/notifications/{notification_id}/retry", "Retry a failed notification", {
    response: s.NotificationActionResult,
  }),
  op("cancelNotification", "POST", "/notifications/{notification_id}/cancel", "Cancel a notification", {
    response: s.NotificationActionResult,
  }),
  // The public subscribe form. Its confirm, unsubscribe and manage links
  // answer HTML screens for people, so they are not part of this contract.
  op("subscribe", "POST", "/subscribe", "Ask for email updates", {
    status: 202,
    request: s.SubscribeRequest,
    response: s.SubscribePending,
    anonymous: true,
  }),
];

/** The operation a concrete request path (without /api/v1) and method hit, if any. */
export function operationFor(method: string, path: string): Operation | undefined {
  const verb = method === "HEAD" ? "GET" : method;
  return operations.find(
    (o) =>
      o.method === verb &&
      new RegExp(`^${o.path.replace(/\{[^}]+\}/g, "[^/]+")}$`).test(path),
  );
}
