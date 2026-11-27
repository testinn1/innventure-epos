// Test settings. Throwaway secrets, generated per run; the test database is rebuilt each run.
import { randomBytes } from 'node:crypto';

const host = process.env.TEST_PG_HOST ?? '/tmp';
export const ADMIN_URL = `postgres://postgres@localhost:5432/postgres?host=${host}`;
export const OWNER_URL = `postgres://postgres@localhost:5432/epos_test?host=${host}`;
export const APP_URL = `postgres://epos_app:test@localhost:5432/epos_test?host=${host}`;

const k = () => randomBytes(48).toString('base64');
export const testEnv = {
  NODE_ENV: 'test',
  DATABASE_URL: APP_URL,
  SESSION_SIGNING_KEY: process.env.T_SESSION ?? k(),
  PIN_PEPPER: process.env.T_PIN ?? k(),
  DEVICE_TOKEN_PEPPER: process.env.T_DEVICE ?? k(),
  ALLOWED_ORIGINS: 'http://localhost:5173',
  RATE_LIMIT_SCALE: '100',
};
