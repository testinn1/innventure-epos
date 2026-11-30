import { z } from 'zod';

const secret = z
  .string()
  .refine((v) => Buffer.from(v, 'base64').length >= 32, 'must be at least 32 random bytes, base64-encoded');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  DATABASE_URL: z.string().min(1),
  SESSION_SIGNING_KEY: secret,
  PIN_PEPPER: secret,
  DEVICE_TOKEN_PEPPER: secret,
  ALLOWED_ORIGINS: z.string().default(''),
  // One-time code that allows the very first back-office manager to be created. Remove it
  // from the environment once set-up is done.
  ADMIN_SETUP_CODE: z.string().min(24).optional(),
  SESSION_HOURS: z.coerce.number().min(1).max(16).default(12),
  // Multiplies every rate limit. Only tests raise it; production must leave it at 1.
  RATE_LIMIT_SCALE: z.coerce.number().int().min(1).max(1000).default(1),
});

export type Config = z.infer<typeof schema> & { allowedOrigins: string[] };

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    // Name the bad settings, never their values.
    const fields = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${fields}`);
  }
  const c = parsed.data;
  if (c.NODE_ENV === 'production' && c.RATE_LIMIT_SCALE !== 1) throw new Error('Invalid configuration: RATE_LIMIT_SCALE must be 1 in production');
  const keys = [c.SESSION_SIGNING_KEY, c.PIN_PEPPER, c.DEVICE_TOKEN_PEPPER];
  if (new Set(keys).size !== keys.length) throw new Error('Invalid configuration: each secret must be different');
  return { ...c, allowedOrigins: c.ALLOWED_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean) };
}
