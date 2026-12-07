import { z } from 'zod';

const secret = z
  .string()
  .refine((v) => Buffer.from(v, 'base64').length >= 32, 'must be at least 32 random bytes, base64-encoded');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  // cloud: the main server (back office, all sites). site: a site server on one till PC,
  // running this site's tills on its own database and keeping the cloud up to date.
  EPOS_MODE: z.enum(['cloud', 'site']).default('cloud'),
  // Site servers only: this site, the cloud's address, and the device secret the site server
  // uses with the cloud (it is enrolled there like the print hub).
  SITE_CODE: z.string().regex(/^[A-Z0-9]{2,12}$/).optional(),
  CLOUD_URL: z.url().optional(),
  CLOUD_DEVICE_TOKEN: z.string().min(40).max(100).optional(),
  DATABASE_OWNER_URL: z.string().min(1).regex(/^[^\0]*$/, 'must not contain a NUL character').optional(),
  MASTER_SYNC_SECONDS: z.coerce.number().int().min(0).max(3600).default(30),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  // No NUL characters: they could slip extra settings into the database connection (pg-protocol CVE-2026-142201).
  DATABASE_URL: z.string().min(1).regex(/^[^\0]*$/, 'must not contain a NUL character'),
  // A site server gets these from its own database (see src/sync/site.ts), so they are optional there.
  SESSION_SIGNING_KEY: secret.optional(),
  PIN_PEPPER: secret.optional(),
  DEVICE_TOKEN_PEPPER: secret.optional(),
  ALLOWED_ORIGINS: z.string().default(''),
  // One-time code that allows the very first back-office manager to be created. Remove it
  // from the environment once set-up is done.
  ADMIN_SETUP_CODE: z.string().min(24).optional(),
  SESSION_HOURS: z.coerce.number().min(1).max(16).default(12),
  // Multiplies every rate limit. Only tests raise it; production must leave it at 1.
  RATE_LIMIT_SCALE: z.coerce.number().int().min(1).max(1000).default(1),
  // Dojo card machines. Card payments stay switched off until all three are set.
  DOJO_API_KEY: z.string().regex(/^[A-Za-z0-9_-]{20,300}$/, 'must be a Dojo secret key').optional(),
  DOJO_SOFTWARE_HOUSE_ID: z.string().trim().min(1).max(100).optional(),
  DOJO_RESELLER_ID: z.string().trim().min(1).max(100).optional(),
  DOJO_API_URL: z.url().default('https://api.dojo.tech'),
  // IndiCater: sales sent and allergens read once all four are set.
  INDICATER_URL: z.url().default('https://innventure.indicater.com/api'),
  INDICATER_USERNAME: z.string().trim().min(1).max(200).optional(),
  INDICATER_PASSWORD: z.string().min(1).max(200).optional(),
  INDICATER_COMPANY_ID: z.coerce.number().int().positive().optional(),
  INDICATER_SYNC_SECONDS: z.coerce.number().int().min(0).max(3600).default(60),
  // Workforce.com: clock events are sent once a token is set.
  WORKFORCE_URL: z.url().default('https://my.workforce.com'),
  WORKFORCE_TOKEN: z.string().trim().min(20).max(200).optional(),
  // Email receipts: an SMTP server (e.g. smtps://user:app-password@smtp.gmail.com:465) and
  // the address receipts come from. Email receipts stay off until both are set.
  SMTP_URL: z.string().regex(/^smtps?:\/\/\S+$/, 'must be an smtp:// or smtps:// address').optional(),
  RECEIPT_FROM: z.string().trim().max(120).regex(/^[^\r\n<>]*(<[^\s@<>]+@[^\s@<>]+>|[^\s@<>]+@[^\s@<>]+)$/, 'must be an email address').optional(),
  // Leat (loyalty, vouchers, gift cards, prepaid): on once a Personal Access Token is set.
  LEAT_URL: z.url().default('https://api.leat.com'),
  LEAT_API_KEY: z.string().trim().regex(/^[A-Za-z0-9._|-]{20,2000}$/, 'must be a Leat Personal Access Token').optional(),
  CARD_CHECK_SECONDS: z.coerce.number().int().min(0).max(600).default(15),
  DOJO_API_VERSION: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).default('2026-02-27'),
});

export type Config = Omit<z.infer<typeof schema>, 'SESSION_SIGNING_KEY' | 'PIN_PEPPER' | 'DEVICE_TOKEN_PEPPER'>
  & { SESSION_SIGNING_KEY: string; PIN_PEPPER: string; DEVICE_TOKEN_PEPPER: string; allowedOrigins: string[] };

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    // Name the bad settings, never their values.
    const fields = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${fields}`);
  }
  const c = parsed.data;
  if (c.NODE_ENV === 'production' && c.RATE_LIMIT_SCALE !== 1) throw new Error('Invalid configuration: RATE_LIMIT_SCALE must be 1 in production');
  if (c.NODE_ENV === 'production' && !c.WORKFORCE_URL.startsWith('https://')) throw new Error('Invalid configuration: WORKFORCE_URL must use https');
  if (c.NODE_ENV === 'production' && !c.INDICATER_URL.startsWith('https://')) throw new Error('Invalid configuration: INDICATER_URL must use https');
  if (c.NODE_ENV === 'production' && !c.LEAT_URL.startsWith('https://')) throw new Error('Invalid configuration: LEAT_URL must use https');
  if (c.NODE_ENV === 'production' && !c.DOJO_API_URL.startsWith('https://')) throw new Error('Invalid configuration: DOJO_API_URL must use https');
  if (c.NODE_ENV === 'production' && c.SMTP_URL && !c.SMTP_URL.startsWith('smtps://') && !/[?&]requireTLS=true/.test(c.SMTP_URL)) {
    throw new Error('Invalid configuration: SMTP_URL must use smtps://, or smtp:// with ?requireTLS=true');
  }
  if (c.EPOS_MODE === 'cloud') {
    for (const k of ['SESSION_SIGNING_KEY', 'PIN_PEPPER', 'DEVICE_TOKEN_PEPPER'] as const) {
      if (!c[k]) throw new Error(`Invalid configuration: ${k}: Required`);
    }
    const keys = [c.SESSION_SIGNING_KEY, c.PIN_PEPPER, c.DEVICE_TOKEN_PEPPER];
    if (new Set(keys).size !== keys.length) throw new Error('Invalid configuration: each secret must be different');
  } else {
    for (const k of ['SITE_CODE', 'CLOUD_URL', 'CLOUD_DEVICE_TOKEN', 'DATABASE_OWNER_URL'] as const) {
      if (!c[k]) throw new Error(`Invalid configuration: ${k} is needed on a site server`);
    }
    if (c.NODE_ENV === 'production' && !c.CLOUD_URL!.startsWith('https://')) throw new Error('Invalid configuration: CLOUD_URL must use https');
  }
  // Until a site server has its keys these are empty, and nobody can sign in (see src/sync/site.ts).
  return {
    ...c, SESSION_SIGNING_KEY: c.SESSION_SIGNING_KEY ?? '', PIN_PEPPER: c.PIN_PEPPER ?? '', DEVICE_TOKEN_PEPPER: c.DEVICE_TOKEN_PEPPER ?? '',
    allowedOrigins: c.ALLOWED_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean),
  };
}
