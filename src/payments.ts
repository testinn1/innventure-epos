import type { Config } from './config.js';
import { HttpError } from './lib/errors.js';

/**
 * Card payments are only recorded once the card provider confirms them. The till can never
 * just say "card, £40" and have it accepted. The Dojo adapter (terminal sessions and
 * payment intents) will replace the development stub below; until then production refuses
 * card payments rather than trusting the till.
 */
export interface CardVerifier {
  verify(input: { providerRef: string; amountPence: number; siteId: number }): Promise<void>;
}

export function makeCardVerifier(cfg: Config): CardVerifier {
  if (cfg.NODE_ENV === 'production') {
    return {
      async verify() {
        throw new HttpError(503, 'card_not_configured', 'Card payments are not connected yet');
      },
    };
  }
  // Development and test only: accept references made by the test harness.
  return {
    async verify({ providerRef }) {
      if (!/^test_[A-Za-z0-9]{6,40}$/.test(providerRef)) {
        throw new HttpError(402, 'card_not_confirmed', 'The card payment was not confirmed');
      }
    },
  };
}
