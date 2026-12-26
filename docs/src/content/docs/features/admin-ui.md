---
title: Admin UI
description: "The browser admin at /admin for components, incidents, maintenance and notifications."
sidebar:
  order: 8
---

## What it does

A single-page admin at `/admin`, behind OIDC sign-in, for the day-to-day work: pick a page,
add components and their checks, override a component's status, open and update incidents, create, edit and
delete maintenance, and watch and retry subscriber notifications. It calls the same
[admin REST API](/reference/api/#admin-rest-api-apiv1) as scripts do.

## When to use it

For manual work by a person. An [HTTP assertion](/features/http-assertions/) or a DNS check's
expected answers are set through the REST API; the admin keeps them when you edit that check.

## How it behaves

| Setting or limit | Default | Effect |
|---|---|---|
| Sign-in | `/auth/login` | OIDC authorization code flow with PKCE; the account must be granted admin with `status-admin admin grant`, or have a [page role](/features/page-roles/) |
| Session | 12 hours | Cookie `__Host-sp_session`, signed with `STATUS_PAGE_SESSION_KEY` |
| Revocation | immediate | `status-admin admin revoke` ends live sessions |
| Same-origin writes | enforced | Browser writes from another origin are refused |
| Rate limit | 60 requests per 10 seconds per IP, shared by all server instances | On `/api/v1` and `/api/nextao/v1` |
| Availability | needs `ADMIN_DIR` and a session key | Without them `/admin` is not served |
| Checks | listed under each component | A global admin adds, edits, stops and starts checks, and sees each one's latest result and the reason when it failed. Page owners, editors and viewers don't see them. Stopping a check keeps its history; a component whose checks are all stopped leaves the public page |
| Incident template | none | **Template** on the new-incident form fills title, first update, status, impact and components from a stored [template](/features/incidents/#templates); every field stays editable. Shown only when the page has templates |
| Automatic start and completion | both on for a new one-off window | Two checkboxes on the maintenance forms set [`auto_start` and `auto_complete`](/features/maintenance/); a series has neither |

## Example

Open `https://status.example.org/admin`, sign in, pick the page, and use **Incidents** →
new incident.
