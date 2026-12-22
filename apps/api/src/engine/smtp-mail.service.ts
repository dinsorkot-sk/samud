import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createTransport } from 'nodemailer';
import { z } from 'zod';
import type { MailTransport } from '@samud/engine';

const smtpSettings = z.object({
  SAMUD_SMTP_TENANT: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/),
  SAMUD_SMTP_HOST: z.string().max(253).regex(/^[a-z0-9][a-z0-9.-]*$/i),
  SAMUD_SMTP_PORT: z.string().regex(/^[0-9]{1,5}$/).transform(Number).pipe(z.number().min(1).max(65_535)).default(587),
  SAMUD_SMTP_FROM: z.email(),
  SAMUD_SMTP_USER: z.string().min(1).optional(),
  SAMUD_SMTP_PASSWORD: z.string().min(1).optional(),
}).refine((settings) => Boolean(settings.SAMUD_SMTP_USER) === Boolean(settings.SAMUD_SMTP_PASSWORD));

function smtpForTenant(tenant: string): z.output<typeof smtpSettings> | undefined {
  const settings = smtpSettings.safeParse(process.env);
  return settings.success && settings.data.SAMUD_SMTP_TENANT === tenant ? settings.data : undefined;
}

export function inviteSmtpConfigured(tenant: string): boolean {
  return smtpForTenant(tenant) !== undefined;
}

@Injectable()
export class SmtpMailService {
  transportFor(tenant: string): MailTransport {
    const transport = this.configuredTransportFor(tenant);
    if (!transport) throw new ServiceUnavailableException('SMTP is unavailable for this tenant');
    return transport;
  }

  configuredTransportFor(tenant: string): MailTransport | undefined {
    const config = smtpForTenant(tenant);
    if (!config) return undefined;
    const from = config.SAMUD_SMTP_FROM;
    const secure = config.SAMUD_SMTP_PORT === 465;
    const transport = createTransport({
      host: config.SAMUD_SMTP_HOST,
      port: config.SAMUD_SMTP_PORT,
      secure,
      requireTLS: !secure,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
      disableFileAccess: true,
      disableUrlAccess: true,
      ...(config.SAMUD_SMTP_USER && config.SAMUD_SMTP_PASSWORD
        ? { auth: { user: config.SAMUD_SMTP_USER, pass: config.SAMUD_SMTP_PASSWORD } }
        : {}),
    });
    return {
      async deliver({ messageId, recipients, subject, bodyHtml }) {
        const options = {
          from, to: recipients, subject, html: bodyHtml, messageId,
          signal: AbortSignal.timeout(25_000),
        };
        const result = await transport.sendMail(options);
        if (result.accepted.length !== recipients.length || result.rejected.length) {
          throw new Error('SMTP recipient was rejected');
        }
      },
    };
  }
}
