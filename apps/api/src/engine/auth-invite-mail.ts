import { randomUUID } from 'node:crypto';
import type { MailTransport, SqlDriver } from '@samud/engine';
import type { AuthKeyRing } from './auth-config';
import { openAuthValue, sealAuthValue, type AuthKey } from './auth-store';

const MAX_ATTEMPTS = 3;
const INVITE_PATH = '/auth/invitations/accept';

export async function queueInvitation(tx: SqlDriver, key: AuthKey, tenant: string, invitationId: string, token: string): Promise<void> {
  const id = randomUUID();
  await tx.query({
    text: 'INSERT INTO nx_auth_outbox (id, invitation_id, seal_key_id, payload_envelope) VALUES ($1, $2, $3, $4)',
    params: [id, invitationId, key.id, sealAuthValue(key, tenant, 'invitation-outbox', id, Buffer.from(token))],
  });
}

export async function cancelInvitationMail(tx: SqlDriver, invitationId: string): Promise<void> {
  await tx.query({
    text: `UPDATE nx_auth_outbox SET canceled_at = clock_timestamp(), seal_key_id = NULL,
      payload_envelope = NULL, lease_until = NULL, lease_id = NULL
      WHERE invitation_id = $1 AND sent_at IS NULL AND canceled_at IS NULL`,
    params: [invitationId],
  });
}

interface ClaimedInvite { id: string; invitation_id: string; email: string; seal_key_id: string; payload_envelope: Uint8Array; attempts: number }

async function claimInvitation(db: SqlDriver, lease: string): Promise<ClaimedInvite | undefined> {
  return db.transaction(async (tx) => {
    await tx.query({
      text: `UPDATE nx_auth_outbox q SET canceled_at = clock_timestamp(), seal_key_id = NULL,
        payload_envelope = NULL, lease_until = NULL, lease_id = NULL
        WHERE q.id IN (SELECT work.id FROM nx_auth_outbox work JOIN nx_auth_invitation i ON i.id = work.invitation_id
          WHERE work.sent_at IS NULL AND work.canceled_at IS NULL AND
            (i.expires_at <= clock_timestamp() OR i.revoked_at IS NOT NULL OR i.consumed_at IS NOT NULL
             OR (work.attempts >= $1 AND work.lease_until <= clock_timestamp()))
          ORDER BY work.id LIMIT 100 FOR UPDATE OF work SKIP LOCKED)`, params: [MAX_ATTEMPTS],
    });
    const [candidate] = await tx.query<{ id: string; email: string }>({
      text: `SELECT i.id, i.email FROM nx_auth_invitation i JOIN nx_auth_outbox q ON q.invitation_id = i.id
        WHERE i.revoked_at IS NULL AND i.consumed_at IS NULL AND i.expires_at > clock_timestamp()
          AND q.sent_at IS NULL AND q.canceled_at IS NULL AND q.attempts < $1
          AND q.next_attempt_at <= clock_timestamp() AND (q.lease_until IS NULL OR q.lease_until <= clock_timestamp())
        ORDER BY q.next_attempt_at, q.id LIMIT 1 FOR UPDATE OF i SKIP LOCKED`, params: [MAX_ATTEMPTS],
    });
    if (!candidate) return undefined;
    const [row] = await tx.query<Omit<ClaimedInvite, 'email'>>({
      text: `UPDATE nx_auth_outbox SET lease_id = $1, lease_until = clock_timestamp() + interval '2 minutes', attempts = attempts + 1
        WHERE invitation_id = $2 AND sent_at IS NULL AND canceled_at IS NULL
          AND (lease_until IS NULL OR lease_until <= clock_timestamp())
        RETURNING id, invitation_id, seal_key_id, payload_envelope, attempts`,
      params: [lease, candidate.id],
    });
    return row ? { ...row, email: candidate.email } : undefined;
  });
}

export async function deliverOneInvitation(
  db: SqlDriver, tenant: string, origin: string, keys: AuthKeyRing, transport: MailTransport,
): Promise<boolean> {
  const lease = randomUUID();
  const job = await claimInvitation(db, lease);
  if (!job) return false;
  const key = keys.get(job.seal_key_id);
  let sent = false;
  try {
    if (!key) throw new Error('Invitation mail key unavailable');
    const token = openAuthValue(key, tenant, 'invitation-outbox', job.id, job.payload_envelope).toString('utf8');
    const link = new URL(INVITE_PATH, origin);
    link.hash = new URLSearchParams({ token }).toString();
    const [live] = await db.query({
      text: `SELECT q.id FROM nx_auth_outbox q JOIN nx_auth_invitation i ON i.id = q.invitation_id
        WHERE q.id = $1 AND q.lease_id = $2 AND q.lease_until > clock_timestamp()
          AND i.expires_at > clock_timestamp() AND i.revoked_at IS NULL AND i.consumed_at IS NULL`,
      params: [job.id, lease],
    });
    if (!live) return true;
    // The configured origin and emitted fragment are URL-encoded. Escape attribute delimiters for HTML.
    const href = link.href.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
    await transport.deliver({
      messageId: '<samud-invite-' + job.invitation_id + '@samud.invalid>',
      recipients: [job.email],
      subject: 'Your SAMUD invitation',
      bodyHtml: '<p>You have been invited to SAMUD. <a href="' + href + '">Accept invitation</a>. The link expires after 24 hours.</p>',
    });
    sent = true;
  } catch {
    // SMTP and crypto errors can contain credentials, recipient addresses or message content.
  }
  if (sent || job.attempts >= MAX_ATTEMPTS) {
    await db.query({
      text: `UPDATE nx_auth_outbox SET sent_at = CASE WHEN $3 THEN clock_timestamp() ELSE NULL END,
        canceled_at = CASE WHEN $3 THEN NULL ELSE clock_timestamp() END, seal_key_id = NULL, payload_envelope = NULL,
        lease_until = NULL, lease_id = NULL WHERE id = $1 AND lease_id = $2`, params: [job.id, lease, sent],
    });
  } else {
    await db.query({
      text: `UPDATE nx_auth_outbox SET lease_until = NULL, lease_id = NULL,
        next_attempt_at = clock_timestamp() + interval '1 minute' * attempts WHERE id = $1 AND lease_id = $2`,
      params: [job.id, lease],
    });
  }
  return true;
}
