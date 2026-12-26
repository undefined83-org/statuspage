---
title: Page roles
description: "Give people access to one status page as viewer, editor or owner, without making them admins."
sidebar:
  order: 9
---

## What it does

A global admin (granted with `status-admin admin grant`) manages every page. Anyone else who
signs in gets in only through a role on a page, and sees only the pages they have a role on.

| Role | Can do on its page |
|---|---|
| `viewer` | Read the page, its components, incidents, maintenance, metrics and incident templates |
| `editor` | As viewer, and open and update incidents and postmortems, schedule and run maintenance, set a component's status and post metric data |
| `owner` | As editor, and change the page's name, components, templates, metrics, subscribers, webhook and notifications, read its activity log, and give or remove roles on it |

By default only global admins create pages. The [first-page setting](/operations/configuration/#first-page-for-signed-in-teams) permits one per signed-in user. Only global admins delete pages, see, add or change probe sources of components (a probe makes the
worker connect from inside the cluster) and manage API keys.


A page the user has no role on answers `404`, as if it did not exist. A role that is too low
for an action answers `403`. A signed-in user with no role on any page sees "Not authorized"
at `/admin`.

## Give or remove a role

Roles are set through the [admin REST API](/reference/api/#admin-rest-api-apiv1) by a global
admin or the page's owner. The user is named by their sign-in subject (the OIDC `sub`).

A global admin calls it with an admin API token, as below. A page owner calls it with their
signed-in session (the `__Host-sp_session` cookie from `/auth/login`); writes must then come
from the status page's own origin, as in the admin UI.

```sh
curl -X PUT https://status.example.org/api/v1/pages/<page-id>/roles/<user-id> \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"role":"editor"}'
curl -X DELETE https://status.example.org/api/v1/pages/<page-id>/roles/<user-id> \
  -H "Authorization: Bearer $TOKEN"
```

A role can be given before the user's first sign-in. Removing it takes effect on their next
request. Every change is recorded in the page's activity log as a `page_role` entry, with the
user id and the role before and after. Deleting a page removes its roles.

The role list shows email and name only to global admins. A page owner sees user ids: the
profile comes from the user's sign-in, and granting a role must not reveal it.
