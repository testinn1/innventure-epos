// Test settings. Throwaway secrets, generated per run; the test database is rebuilt each run.
import { randomBytes } from 'node:crypto';

const host = process.env.TEST_PG_HOST ?? '/tmp';
export const ADMIN_URL = `postgres://postgres@localhost:5432/postgres?host=${host}`;
// global-setup builds the template once; each test file gets its own copy, so files cannot
// affect each other's data.
export const TEMPLATE_DB = 'epos_test';
export const TEMPLATE_URL = `postgres://postgres@localhost:5432/${TEMPLATE_DB}?host=${host}`;
export const FILE_DB = `epos_t_${randomBytes(6).toString('hex')}`;
export const OWNER_URL = `postgres://postgres@localhost:5432/${FILE_DB}?host=${host}`;
export const APP_URL = `postgres://epos_app:test@localhost:5432/${FILE_DB}?host=${host}`;

const k = () => randomBytes(48).toString('base64');
export const testEnv = {
  NODE_ENV: 'test',
  DATABASE_URL: APP_URL,
  SESSION_SIGNING_KEY: process.env.T_SESSION ?? k(),
  PIN_PEPPER: process.env.T_PIN ?? k(),
  DEVICE_TOKEN_PEPPER: process.env.T_DEVICE ?? k(),
  ALLOWED_ORIGINS: 'http://localhost:5173',
  RATE_LIMIT_SCALE: '100',
  CARD_CHECK_SECONDS: '0',
  ADMIN_SETUP_CODE: 'test-setup-code-0123456789abcdef',
};
