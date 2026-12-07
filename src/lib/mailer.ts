import nodemailer from 'nodemailer';

export interface Mailer {
  send(to: string, subject: string, text: string, html: string): Promise<void>;
  /** A site server sends receipts through the cloud, which builds them from its own copy of the bill. */
  sendReceipt?(orderId: string, to: string): Promise<void>;
}

/**
 * Email over SMTP (for example Google Workspace's SMTP relay). Messages are plain text plus
 * simple HTML built here; no attachments, and nodemailer may not read files or fetch URLs.
 */
export function makeMailer(url: string, from: string): Mailer {
  const transport = nodemailer.createTransport({
    url, disableFileAccess: true, disableUrlAccess: true,
    // A mail server that does not answer must not leave a till waiting for minutes.
    connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000,
  } as Parameters<typeof nodemailer.createTransport>[0]);
  return {
    async send(to, subject, text, html) {
      await transport.sendMail({ from, to, subject, text, html, disableFileAccess: true, disableUrlAccess: true });
    },
  };
}

/** j***@example.com: enough to see a receipt went to the right person, not a mailing list. */
export function maskEmail(email: string): string {
  const [user = '', domain = ''] = email.split('@');
  return `${user.slice(0, 1)}***@${domain}`.slice(0, 120);
}
