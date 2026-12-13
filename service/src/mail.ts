import nodemailer from 'nodemailer';
import type { SendMailOptions, Transporter } from 'nodemailer';
import { normalizeEmail, type EventKind } from '../../core/src/notify.ts';
import type { SmtpConfig, WorkerConfig } from './config.ts';
export interface Links {
  page: string;
  unsubscribe: string;
  confirm?: string;
  manage?: string;
}
export interface Rendered {
  subject: string;
  body: string;
}
const oneLine = (s: string): string =>
  s
    .replace(/\p{Cc}/gu, ' ')
    .trim()
    .split(/\s+/u)
    .join(' ');
const humanize = (s: string): string => {
  const text = s.replaceAll('_', ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
};
export function render(
  kind: EventKind,
  payload: Record<string, unknown>,
  links: Links,
): Rendered {
  const text = (k: string): string =>
    typeof payload[k] === 'string' ? (payload[k] as string) : '';
  const page = oneLine(text('page_name')),
    title = oneLine(text('title')),
    status = humanize(text('status'));
  const names = Array.isArray(payload.components)
    ? payload.components.filter((v) => typeof v === 'string')
    : [];
  const affected = names.join(', ');
  // No linked component means the scope is unknown, not "all": omit the line
  // (status-page#31 note 74445).
  const affectedLine = names.length ? `\nAffected: ${affected}` : '';
  const footer = `\n\n--\nStatus page: ${links.page}\nManage emails: ${links.manage ?? links.unsubscribe.replace("/unsubscribe/", "/manage/")}\nUnsubscribe: ${links.unsubscribe}\n`;
  if (kind === 'verify') {
    const scope = payload.subscription_type === 'incident' ? `this incident: ${text('incident_title')}, until it is resolved` : payload.subscription_type === 'manage' ? 'your email preferences' :
      payload.whole_page === false
        ? names.length ? `these components: ${affected}` : 'the components you chose'
        : 'every component';
    return {
      subject: `[${page}] Confirm your subscription`,
      body:
        `Someone (hopefully you) asked to receive status notifications for ${page}, covering ${scope}.\n\nConfirm the subscription:\n${links.confirm ?? ''}\n\nThe link is valid for 72 hours. This request will not change your subscriptions until you confirm. If you did not ask for this, ignore this message.` +
        footer,
    };
  }
  let subject: string, lead: string;
  switch (kind) {
    case 'incident_created':
      subject = `[${page}] Incident: ${title}`;
      lead = `New incident: ${title}\nStatus: ${status}\nImpact: ${humanize(text('impact'))}${affectedLine}\n\n${text('body')}`;
      break;
    case 'incident_updated':
      subject = `[${page}] ${status}: ${title}`;
      lead = `Incident update: ${title}\nStatus: ${status}${affectedLine}\n\n${text('body')}`;
      break;
    case 'incident_resolved':
      subject = `[${page}] Resolved: ${title}`;
      lead = `Resolved: ${title}${affectedLine}\n\n${text('body')}`;
      break;
    default: {
      const recurrence = text('recurrence');
      const what =
        kind === 'maintenance_scheduled'
          ? recurrence
            ? 'Recurring maintenance'
            : 'Scheduled maintenance'
          : kind === 'maintenance_reminder'
            ? 'Maintenance starts soon'
            : kind === 'maintenance_started'
            ? 'Maintenance started'
            : recurrence
              ? 'Recurring maintenance ended'
              : 'Maintenance completed';
      const window = recurrence
        ? `Repeats: ${recurrence}\nFirst window: ${text('scheduled_start')} to ${text('scheduled_end')} (UTC)`
        : `Window: ${text('scheduled_start')} to ${text('scheduled_end')} (UTC)`;
      subject = `[${page}] ${what}: ${title}`;
      lead = `${what}: ${title}\n${window}${affectedLine}\n\n${text('body')}`;
    }
  }
  return { subject, body: lead.trimEnd() + footer };
}
export function build(
  from: WorkerConfig['from'],
  to: string,
  rendered: Rendered,
  unsubscribeUrl: string,
  outboxId: string,
): SendMailOptions {
  try {
    normalizeEmail(to);
  } catch {
    throw new Error('invalid recipient address');
  }
  if (/\p{Cc}/u.test(unsubscribeUrl))
    throw new Error('cannot build message: invalid unsubscribe header');
  const domain = from.address.split('@')[1];
  return {
    from,
    to,
    subject: rendered.subject,
    text: rendered.body,
    messageId: `<${outboxId}@${domain}>`,
    headers: {
      'List-Unsubscribe': { prepared: true, value: `<${unsubscribeUrl}>` },
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      'Auto-Submitted': 'auto-generated',
    },
  };
}
export class Mailer {
  #transport: Transporter;
  constructor(cfg: SmtpConfig, hello: string) {
    this.#transport = nodemailer.createTransport({
      host: cfg.host.replace(/^\[|\]$/g, ''),
      port: cfg.port,
      secure: cfg.tls === 'tls',
      requireTLS: cfg.tls === 'starttls',
      ignoreTLS: cfg.tls === 'none',
      name: hello,
      connectionTimeout: cfg.timeout,
      greetingTimeout: cfg.timeout,
      socketTimeout: cfg.timeout,
      auth:
        cfg.username && cfg.password
          ? { user: cfg.username, pass: cfg.password.expose() }
          : undefined,
    });
  }
  async send(message: SendMailOptions): Promise<void> {
    await this.#transport.sendMail(message);
  }
  close(): void {
    this.#transport.close();
  }
}
