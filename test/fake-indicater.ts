import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { makeIndiCater } from '../src/integrations/indicater.js';

/** A stand-in for IndiCater's API: sign-in, outlets, dishes with allergens, and sales. */
export async function startFakeIndiCater() {
  const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJlcG9zIn0.c2lnbmF0dXJlLWZha2U';
  const sales = new Map<number, { kind: string; outlet: number; date: string; lines: Record<string, unknown>[] }>();
  const state = { seq: 100, lineSeq: 1000, deletes: 0, failNextLines: false, down: false, logins: 0 };
  const dishes = [
    { Id: 11, Info: { Id: 11, Name: 'Tempura Fish & Chips', DishReference: '237713' }, Allergens: { Contains: ['Fish', 'Gluten'], MayContain: ['Mustard'], DoesNotContain: [], MissingAllergens: [], SuitableForVegetarians: false, SuitableForVegans: false } },
    { Id: 12, Info: { Id: 12, Name: 'Mushy Peas', DishReference: '395113' }, Allergens: { Contains: [], MayContain: [], DoesNotContain: ['Fish'], MissingAllergens: ['Celery'], SuitableForVegetarians: true, SuitableForVegans: true } },
    { Id: 13, Info: { Id: 13, Name: 'No PLU dish', DishReference: null }, Allergens: { Contains: ['Milk'], MayContain: [], DoesNotContain: [], MissingAllergens: [], SuitableForVegetarians: true, SuitableForVegans: false } },
  ];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const send = (code: number, j?: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(j === undefined ? '' : JSON.stringify(j)); };
      if (state.down) return send(503);
      const url = new URL(req.url!, 'http://x');
      if (req.method === 'POST' && url.pathname === '/login') {
        state.logins++;
        return body.includes('epos-user') && body.includes('right-password') ? send(200, { token: TOKEN }) : send(401);
      }
      if (req.headers.authorization !== `Bearer ${TOKEN}` || req.headers['x-company-id'] !== '42') return send(401);
      const p = url.pathname.split('/').filter(Boolean);
      if (url.pathname === '/v3.0/Company/Outlet') return send(200, [{ Id: 7, Name: 'The Rusty Gun', Reference: 'RG' }, { Id: 8, Name: 'Cross Keys', Reference: 'XK' }]);
      if (url.pathname === '/v3.0/RecipeManager/Dish') return send(200, dishes);
      if (p[0] === 'v3.0' && p[1] === 'Finance' && (p[2] === 'CashSale' || p[2] === 'CashlessSale')) {
        if (req.method === 'POST' && p.length === 3) {
          const b = JSON.parse(body);
          const id = ++state.seq;
          sales.set(id, { kind: p[2], outlet: b.OutletId, date: b.TransactionDate, lines: [] });
          return send(201, { [p[2] === 'CashSale' ? 'CashSalesInfo' : 'CashlessSalesInfo']: { Id: id } });
        }
        const sale = sales.get(Number(p[3]));
        if (!sale) return send(404);
        if (p[4] === 'Breakdown' && req.method === 'GET') return send(200, sale.lines.map((l) => ({ Id: l.Id, EposMetaData: { LineItemReference: l.LineItemReference } })));
        if (p[4] === 'Breakdown' && req.method === 'DELETE' && p[5]) {
          const i = sale.lines.findIndex((l) => l.Id === Number(p[5]));
          if (i < 0) return send(404);
          sale.lines.splice(i, 1); state.deletes++;
          return send(204);
        }
        if (p[4] === 'Breakdown' && req.method === 'POST') {
          sale.lines.push(...(JSON.parse(body) as Record<string, unknown>[]).map((l) => ({ ...l, Id: ++state.lineSeq })));
          if (state.failNextLines) { state.failNextLines = false; return send(500); } // arrived, but the reply was lost
          return send(201, []);
        }
      }
      return send(404);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url, sales, state, dishes,
    client: makeIndiCater({ baseUrl: url, username: 'epos-user', password: 'right-password', companyId: 42, timeoutMs: 3000 }),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
