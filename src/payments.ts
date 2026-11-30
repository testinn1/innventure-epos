import type { Config } from './config.js';
import { makeDojo, type Dojo } from './payments/dojo.js';

/**
 * Card payments only come through Dojo card machines. Until the Dojo settings are present,
 * card payments are switched off (the till only offers cash) rather than trusting the till.
 */
export function dojoFromConfig(cfg: Config): Dojo | null {
  if (!cfg.DOJO_API_KEY || !cfg.DOJO_SOFTWARE_HOUSE_ID || !cfg.DOJO_RESELLER_ID) return null;
  return makeDojo({
    apiKey: cfg.DOJO_API_KEY,
    softwareHouseId: cfg.DOJO_SOFTWARE_HOUSE_ID,
    resellerId: cfg.DOJO_RESELLER_ID,
    baseUrl: cfg.DOJO_API_URL,
    version: cfg.DOJO_API_VERSION,
  });
}

export function dojoTestMode(cfg: Config): boolean {
  return !!cfg.DOJO_API_KEY && /sandbox|test/i.test(cfg.DOJO_API_KEY);
}
