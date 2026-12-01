import nodemailer from 'nodemailer';

export interface Mailer {
  send(to: string, subject: string, text: string, html: string): Promise<void>;
}

/**
 * Email over SMTP (for example Google Workspace's SMTP relay). Messages are plain text plus
 * simple HTML built here; no attachments, and nodemailer may not read files or fetch URLs.
 */
export function makeMailer(url: string, from: string): Mailer {
  const transport = nodemailer.createTransport(url, { disableFileAccess: true, disableUrlAccess: true });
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
