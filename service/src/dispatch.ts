import type { Queryable } from '../../core/src/db.ts';
import * as notify from '../../core/src/notify.ts';
import { Mailer, build, render } from './mail.ts';
import { WEBHOOK_ONLY_DELIVERY, type DeliveryConfig, type WorkerConfig } from './config.ts';
import { log } from './log.ts';
import { Redactor } from './redact.ts';
import * as token from './token.ts';
import { sendWebhook } from './webhook.ts';
export interface Report {
  claimed: number;
  sent: number;
  retried: number;
  failed: number;
  cancelled: number;
  skipped: number;
}
export const backoff = (
  attempts: number,
  baseMs: number,
  capMs: number,
): number =>
  Math.min(capMs, baseMs * 2 ** Math.min(30, Math.max(0, attempts - 1)));
interface Mail {
  config: WorkerConfig;
  mailer: Mailer;
  redactor: Redactor;
}
// With no mail config (STATUS_PAGE_MAIL_DISABLED) only incident webhooks are delivered.
export class Dispatcher {
  readonly db: Queryable;
  readonly config: DeliveryConfig;
  readonly mail: Mail | null;
  constructor(db: Queryable, cfg: WorkerConfig | null) {
    this.db = db;
    this.config = cfg ?? WEBHOOK_ONLY_DELIVERY;
    this.mail = cfg && {
      config: cfg,
      mailer: new Mailer(cfg.smtp, cfg.from.address.split('@')[1]),
      redactor: new Redactor([
        cfg.token_key.expose(),
        ...(cfg.smtp.password ? [cfg.smtp.password.expose()] : []),
      ]),
    };
  }
  async runOnce(): Promise<Report> {
    return this.processClaimed(
      await notify.claimDue(
        this.db,
        this.config.batch_size,
        this.config.lease,
        this.mail === null,
      ),
    );
  }
  async processClaimed(rows: notify.Claimed[]): Promise<Report> {
    const report: Report = {
      claimed: rows.length,
      sent: 0,
      retried: 0,
      failed: 0,
      cancelled: 0,
      skipped: 0,
    };
    for (const row of rows) {
      if (!(await notify.renewLease(this.db, row, this.config.lease))) {
        report.skipped++;
        continue;
      }
      try {
        const outcome = await this.process(row);
        if (outcome.kind === 'sent') {
          if (await notify.markSent(this.db, row.id)) report.sent++;
          else report.skipped++;
        } else if (outcome.kind === 'ineligible') {
          if (await notify.markIneligible(this.db, row.id, row.attempts))
            report.cancelled++;
          else report.skipped++;
        } else if (outcome.kind === 'retry') {
          const delay = backoff(
            row.attempts,
            this.config.backoff_base,
            this.config.backoff_cap,
          );
          if (
            await notify.markRetry(
              this.db,
              row.id,
              row.attempts,
              row.webhook_id
                ? Math.round(delay * (0.75 + Math.random() * 0.25))
                : delay,
              outcome.error,
            )
          )
            report.retried++;
          else report.skipped++;
        } else {
          if (await notify.markFailed(this.db, row.id, row.attempts, outcome.error))
            report.failed++;
          else report.skipped++;
        }
      } catch (err) {
        log.warn({ err, outboxId: row.id }, 'outbox_update_failed_will_reclaim');
      }
    }
    return report;
  }
  private async process(
    row: notify.Claimed,
  ): Promise<
    | { kind: 'sent' }
    | { kind: 'ineligible' }
    | { kind: 'failed'; error: string }
    | { kind: 'retry'; error: string }
  > {
    const cfg = this.config,
      db = this.db;
    if (row.attempts > cfg.max_attempts)
      return {
        kind: 'failed',
        error:
          'retry budget exhausted (a previous attempt did not report back)',
      };
    if (row.webhook_id) {
      const receiver = (
        await db.query<{ url: string; signing_secret: string; previous_signing_secret: string | null }>(
          `SELECT url, signing_secret,
             CASE WHEN previous_secret_until > now() THEN previous_signing_secret END AS previous_signing_secret
           FROM incident_webhooks WHERE page_id=$1 AND id=$2`,
          [row.page_id, row.webhook_id],
        )
      ).rows[0];
      if (!receiver) return { kind: 'ineligible' };
      const error = await sendWebhook(row, receiver);
      return error === null
        ? { kind: 'sent' }
        : { kind: row.attempts >= cfg.max_attempts ? 'failed' : 'retry', error };
    }
    if (!row.subscriber_id) return { kind: 'failed', error: 'missing subscriber' };
    if (!this.mail) return { kind: 'retry', error: 'mail is disabled' };
    const { config: mailCfg, mailer, redactor } = this.mail;
    const kind = notify.parseEventKind(row.kind);
    if (!kind) return { kind: 'failed', error: `unknown kind ${row.kind}` };
    const target = await notify.deliveryTarget(db, row);
    if (!target) return { kind: 'ineligible' };
    const payload = await notify.publicPayload(db, row);
    if (!payload) return { kind: 'ineligible' };
    if (!mailCfg.guard.permits(target.email))
      return {
        kind: 'failed',
        error:
          'recipient refused: its domain is not permitted by STATUS_PAGE_MAIL_TEST_MODE / STATUS_PAGE_MAIL_RECIPIENT_DOMAINS',
      };
    const unsubscribe = token.unsubscribe(
      mailCfg.token_key.expose(),
      row.subscriber_id,
    );
    await notify.storeUnsubscribeHash(
      db,
      row.subscriber_id,
      notify.tokenHash(unsubscribe),
    );
    let confirm: string | undefined;
    if (kind === 'verify') {
      if (!target.confirm_issued_at) return { kind: 'ineligible' };
      const capability = token.confirm(
        mailCfg.token_key.expose(),
        row.subscriber_id,
        row.event_key,
      );
      if (
        !(await notify.storeConfirmHash(
          db,
          row.subscriber_id,
          target.confirm_issued_at,
          notify.tokenHash(capability),
        ))
      )
        return { kind: 'ineligible' };
      confirm = `${mailCfg.public_url}/api/v1/subscribe/confirm/${capability}?manage=${unsubscribe}`;
    }
    const links = {
      page: `${mailCfg.public_url}/${typeof row.payload.page_slug === 'string' ? row.payload.page_slug : ''}`,
      unsubscribe: `${mailCfg.public_url}/api/v1/subscribe/unsubscribe/${unsubscribe}`,
      manage: `${mailCfg.public_url}/api/v1/subscribe/manage/${unsubscribe}`,
      confirm,
    };
    let message;
    try {
      message = build(
        mailCfg.from,
        target.email,
        render(kind, payload, links),
        links.unsubscribe,
        row.id,
      );
    } catch (e) {
      return {
        kind: 'failed',
        error: redactor.redact((e as Error).message, target.email),
      };
    }
    try {
      await mailer.send(message);
      return { kind: 'sent' };
    } catch (e) {
      const failure = e as Error & { responseCode?: number; response?: string };
      const permanent =
        failure.responseCode !== undefined &&
        failure.responseCode >= 500 &&
        failure.responseCode < 600;
      return {
        kind:
          permanent || row.attempts >= cfg.max_attempts ? 'failed' : 'retry',
        error: redactor.redact(
          failure.response ?? failure.message,
          target.email,
        ),
      };
    }
  }
}
