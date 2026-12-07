// Talks to the EPOS server. The device secret and the staff session are the only things kept.
const DEVICE_KEY = 'epos.device';

export interface Device { deviceId: string; siteId: number; name: string; deviceToken: string; kind?: 'till' | 'kitchen'; station?: 'kitchen' | 'bar' | null }
export interface LinkStatus { mode: 'cloud' | 'site'; online: boolean; downSince: string | null }
export interface Me {
  staff: { id: number; name: string; role: Role }; device: { name: string };
  site: { code: string; name: string; challenge25?: boolean; service_removal_pin?: boolean };
  card?: { available: boolean; testMode: boolean }; training?: boolean; email?: boolean; leat?: boolean;
}
export interface CardAttempt { id: string; status: 'started' | 'signature' | 'unknown' | 'approved' | 'declined' | 'cancelled' | 'failed'; amount_pence: number; detail: string | null; prompt?: string | null }
export interface CardResult { attempt: CardAttempt; order?: Order; notice?: string }
export type Role = 'team' | 'supervisor' | 'manager' | 'admin';
export type Course = 'none' | 'drinks' | 'small' | 'large' | 'dessert';
export interface MenuItem { plu: number; name: string; price_pence: number; course: Course; category: string; measure: string | null; base_name: string; group_key: string; sold_by_weight?: boolean; allergens?: Allergens | null; alcohol?: boolean; modifier_groups?: number[]; open_price?: boolean; open_price_max_pence?: number | null; accommodation?: boolean }
export interface ModifierGroup { id: number; name: string; min_choices: number; max_choices: number; options: { id: number; name: string; price_pence: number }[] }
export interface ItemLimit { plu: number; remaining: number | null; until_date: string | null; name?: string; set_by?: string }
export interface Menu { items: MenuItem[]; layout: MenuLayout | null; modifierGroups: ModifierGroup[]; notes: { applies_to: string; text: string }[]; limits: ItemLimit[]; alcoholAllowedNow: boolean }
export interface Allergens { contains: string[]; may_contain: string[]; missing: string[]; free_from?: string[]; vegetarian: boolean | null; vegan: boolean | null }
export interface LayoutButton { pos: number; plu: number; label: string | null; colour: string | null }
export interface MenuLayout { id: number; name: string; cols: number; rows: number; pages: { id: number; name: string; section?: string | null; colour: string | null; buttons: LayoutButton[] }[] }
export interface PlanTable {
  id: number; area_id: number; label: string; seats: number; shape: 'square' | 'round' | 'rect'; x: number; y: number; w: number; h: number;
  order_id: string | null; covers: number | null; opened_at: string | null; left_pence: number | null; due_pence: number | null;
  unsent: number; held: number; last_activity: string | null;
}
export interface Plan { areas: { id: number; name: string }[]; tables: PlanTable[]; loose: { order_id: string; label: string; covers: number | null; opened_at: string; left_pence: number }[] }
export interface Line {
  id: string; plu: number; name: string; qty: number; unit_price_pence: number; line_total_pence: number;
  course: Course; note: string | null; status: 'active' | 'voided'; void_reason: string | null;
  sent_at: string | null; away_at: string | null; service_charge_exempt: boolean;
  discount_pence?: number; net_pence?: number;
  weight_g?: number | null; weight_source?: 'scale' | 'typed' | null; price_per_kg_pence?: number | null; scan_code?: string | null;
  seat?: number | null; split_paid_at?: string | null; modifiers?: { id: number; group: string; name: string; price: number }[];
}
export interface Payment { id: string; tender: 'cash' | 'card' | 'card_manual' | 'giftcard' | 'prepaid' | 'elsewhere' | 'room'; card_last4?: string | null; paid_via?: string | null; provider_ref?: string | null; amount_pence: number; change_pence: number; gratuity_pence?: number; refunded_pence?: number; taken_at?: string }
export interface GiveBackResult { order: Order; givenBack: { tender: string; amountPence: number }[]; notice?: string }
export interface Refund { id: string; payment_id: string; tender: 'cash' | 'card' | 'giftcard' | 'prepaid'; amount_pence: number; reason: string; status: 'pending' | 'done' | 'failed'; detail: string | null; created_at: string }
export interface DiscountRule { id: number; name: string; kind: 'percent' | 'amount' | 'comp'; scope: 'line' | 'bill'; percent_bp: number | null; open: boolean; max_bp: number | null; max_pence: number | null; min_role: 'team' | 'supervisor' | 'manager'; needs_note: boolean }
export interface CashPosition { standard_float_pence?: number; in_drawer_pence: number; float_pence: number; cash_sales_pence: number; lifts_pence: number; paid_outs_pence: number; movements: { id: string; kind: 'float' | 'lift' | 'paid_out'; amount_pence: number; reason: string | null; at: string; by_name: string; approved_name: string | null }[] }
export interface LeatReward { uuid: string; title: string; requiredCredits: number; scope: 'line' | 'bill'; affordable: boolean }
export interface LeatCustomer { uuid: string; label: string; credits: number; prepaidPence: number; rewards: LeatReward[] }
export interface FoundBill { id: string; order_type: string; table_label: string | null; status: string; opened_at: string; closed_at: string | null; bill_ref: string; due_pence: number; paid_pence: number; tenders: string | null }
export interface ClosedSummary { bill_ref?: string; id: string; order_type: string; table_label: string | null; closed_at: string; due_pence: number; refunded_pence: number }
export interface Order {
  id: string; order_type: 'table' | 'bar' | 'takeaway' | 'room'; table_label: string | null; status: 'open' | 'closed';
  due_pence: number; paid_pence: number; lines: Line[]; payments: Payment[]; refunds?: Refund[]; covers?: number | null; bill_no?: number; bill_ref?: string;
  discount_pence?: number; discounts?: { id: string; name: string; kind: string; line_id: string | null; percent_bp: number | null; amount_pence: number | null; note: string | null; line_discount_pence: number | null }[];
  items_pence: number; service_pence: number; service_charge_bp: number; service_removed_reason: string | null;
  next_course: FoodCourse | null;
  allergies?: string[]; server_id?: number; server_name?: string | null; training?: boolean; opened_by?: number;
  licence_override_by?: number | null; age_checked_by?: number | null; closed_at?: string | null;
  leat_contact_uuid?: string | null; leat_contact_label?: string | null; elsewhere_left_pence?: number;
  room_guest?: string | null; room_booking_ref?: string | null; hold?: CardHold | null;
  room_charges?: { id: string; amount_pence: number; created_at: string; bill_ref: string; from_label: string; from_type: string }[];
  charged_to_room?: string | null;
}
export interface OpenRoom { id: string; room: string; guest: string; card_held: boolean }
export interface CardHold { id: string; status: string; asked_pence: number; held_pence: number; captured_pence?: number; expires_at: string; detail?: string | null; prompt?: string | null }
export interface HoldResult { hold: CardHold | null; order: Order }
export type FoodCourse = 'small' | 'large' | 'dessert';
export interface OrderSummary { id: string; order_type: Order['order_type']; room_guest?: string | null; table_label: string | null; due_pence: number; paid_pence: number }

export interface KitchenItem { id: string; qty: number; name: string; note: string | null; voided: boolean; mods?: string[]; allergens?: string[]; seat?: number | null }
export interface KitchenCourse { course: Course; calledAt: string | null; items: KitchenItem[] }
export interface Ticket { orderId: string; table: string; server: string; sentAt: string; courses: KitchenCourse[]; allergies?: string[] }
export interface KitchenFeed {
  station: 'kitchen' | 'bar'; now: string; tickets: Ticket[];
  cookNow: { name: string; qty: number }[]; comingUp: { name: string; qty: number }[];
}

export interface PrinterStatus {
  hubSecondsSinceSeen: number | null;
  printers: { id: string; name: string; station: string; waiting: number; oldest_seconds: number; failed_last_hour: number; last_error: string | null }[];
}

/** A plain-English warning if tickets are not printing, or null if all is well. */
export function printWarning(s: PrinterStatus | null): string | null {
  if (!s || s.printers.length === 0) return null;
  if (s.hubSecondsSinceSeen === null || s.hubSecondsSinceSeen > 60) return 'Printing is offline: check the hub PC is on. The kitchen screen still works.';
  const stuck = s.printers.find((p) => p.waiting > 0 && p.oldest_seconds > 30);
  if (stuck) return `${stuck.name} printer is not printing${stuck.last_error ? `: ${stuck.last_error}` : ''}. Check it is on, has paper and is connected.`;
  const failed = s.printers.find((p) => p.failed_last_hour > 0);
  if (failed) return `Some tickets did not print on ${failed.name} in the last hour. Check the kitchen has them.`;
  return null;
}

export interface Totals {
  from: string; to: string; bills: number; items_pence: number; service_pence: number; total_pence: number;
  vat: { code: string; rate_bp: number; gross_pence: number; vat_pence: number }[];
  payments: { tender: string; count: number; pence: number }[]; cash_pence: number;
  refunds?: { tender: string; count: number; pence: number }[]; refunds_pence?: number; gratuity_pence?: number;
  discounts_pence?: number; discounts?: { name: string; count: number }[];
  float_pence?: number; lifts_pence?: number; paid_outs_pence?: number; cash_sales_pence?: number;
  voids: { count: number; pence: number }; service_removed: number; no_sales: number; open_bills: number;
  by_category: { category: string; qty: number; pence: number }[];
}
export interface ZReport { id: string; number: number; totals: Totals; cash_expected: number; cash_counted: number; variance: number; variance_reason: string | null; printed: boolean; float_left?: number; to_bank?: number }

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

export function savedDevice(): Device | null {
  try {
    const raw = localStorage.getItem(DEVICE_KEY);
    return raw ? (JSON.parse(raw) as Device) : null;
  } catch {
    return null;
  }
}

export function forgetDevice() {
  try { localStorage.removeItem(DEVICE_KEY); } catch { /* storage unavailable */ }
}

let session: string | null = null;
export const setSession = (s: string | null) => { session = s; };

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const device = savedDevice();
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (device) headers['x-device-token'] = device.deviceToken;
  if (session) headers.authorization = `Bearer ${session}`;
  let res: Response;
  try {
    // Never wait for ever: a request that gets no answer in 40 seconds counts as "cannot reach the server".
    res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(40_000) });
  } catch {
    throw new ApiError(0, 'offline', 'Cannot reach the server. Check the connection and try again.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? 'error', data.message ?? 'Something went wrong');
  return data as T;
}

/** Retries a request that may not have arrived. Safe because each carries its own request key. */
async function retrying<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof ApiError) || e.code !== 'offline' || attempt >= 2) throw e;
      await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
    }
  }
}

export const api = {
  async enrol(code: string) {
    const d = await call<Device>('POST', '/v1/devices/enrol', { code });
    localStorage.setItem(DEVICE_KEY, JSON.stringify(d));
    return d;
  },
  signIn: (pin: string) => call<{ session: string; staff: Me['staff'] }>('POST', '/v1/auth/pin', { pin }),
  signOut: () => call('POST', '/v1/auth/logout').catch(() => {}),
  me: () => call<Me>('GET', '/v1/me'),
  menu: () => call<Menu>('GET', '/v1/menu'),
  tables: () => call<Plan>('GET', '/v1/tables'),
  moveTable: (orderId: string, tableLabel: string) => call<Order>('POST', `/v1/orders/${orderId}/move`, { tableLabel }),
  setCovers: (orderId: string, covers: number) => call<Order>('POST', `/v1/orders/${orderId}/covers`, { covers }),
  openOrders: () => call<{ orders: OrderSummary[] }>('GET', '/v1/orders'),
  order: (id: string) => call<Order>('GET', `/v1/orders/${id}`),
  open: (orderType: Order['order_type'], tableLabel?: string, covers?: number) =>
    call<Order>('POST', '/v1/orders', { orderType, ...(tableLabel ? { tableLabel } : {}), ...(covers ? { covers } : {}) }),
  addLine: (orderId: string, plu: number, qty: number, note?: string, weightG?: number, modifierIds?: number[], pricePence?: number) => {
    const idempotencyKey = crypto.randomUUID();
    return retrying(() => call<Order>('POST', `/v1/orders/${orderId}/lines`, { idempotencyKey, plu, qty, ...(note ? { note } : {}), ...(weightG ? { weightG } : {}), ...(modifierIds?.length ? { modifierIds } : {}), ...(pricePence ? { pricePence } : {}) }));
  },
  payElsewhere: (orderId: string, p: { amountPence: number; via: string; reference: string; approverPin?: string }) => {
    const idempotencyKey = crypto.randomUUID();
    return retrying(() => call<Order>('POST', `/v1/orders/${orderId}/payments/elsewhere`, { idempotencyKey, ...p }));
  },
  payManualCard: (orderId: string, p: { amountPence: number; reference: string; last4: string; managerPin?: string }) => {
    const idempotencyKey = crypto.randomUUID();
    return retrying(() => call<Order>('POST', `/v1/orders/${orderId}/payments/manual-card`, { idempotencyKey, ...p }));
  },
  status: () => call<LinkStatus>('GET', '/v1/status'),
  setAllergies: (orderId: string, allergies: string[]) => call<Order>('POST', `/v1/orders/${orderId}/allergies`, { allergies }),
  staffHere: () => call<{ staff: { id: number; name: string }[] }>('GET', '/v1/staff/here'),
  transfer: (orderId: string, staffId: number) => call<Order>('POST', `/v1/orders/${orderId}/transfer`, { staffId }),
  moveLines: (orderId: string, lineIds: string[], to: { toOrderId: string } | { toTable: string }) =>
    call<{ from: Order; to: Order }>('POST', `/v1/orders/${orderId}/lines/move`, { lineIds, ...to }),
  merge: (fromOrderId: string, intoOrderId: string) => call<Order>('POST', `/v1/orders/${fromOrderId}/merge`, { intoOrderId }),
  splitPaid: (orderId: string, lineIds: string[]) => call<Order>('POST', `/v1/orders/${orderId}/lines/split-paid`, { lineIds }),
  reopen: (orderId: string, reason: string, managerPin?: string) => call<Order>('POST', `/v1/orders/${orderId}/reopen`, { reason, ...(managerPin ? { managerPin } : {}) }),
  limits: () => call<{ limits: ItemLimit[] }>('GET', '/v1/items/limits'),
  setLimit: (p: { plu: number; action: 'sold_out' | 'count' | 'back_on'; remaining?: number; keepOff?: boolean }) => call<{ ok: boolean }>('POST', '/v1/items/limits', p),
  licenceOverride: (orderId: string, reason: string, managerPin?: string) =>
    call<Order>('POST', `/v1/orders/${orderId}/licence-override`, { reason, ...(managerPin ? { managerPin } : {}) }),
  ageChecked: (orderId: string) => call<Order>('POST', `/v1/orders/${orderId}/age-checked`),
  refusal: (reason: string, note?: string) => call<{ ok: boolean }>('POST', '/v1/refusals', { reason, ...(note ? { note } : {}) }),
  refusals: () => call<{ refusals: { at: string; reason: string; note: string | null; staff: string }[] }>('GET', '/v1/refusals'),
  emailReceipt: (orderId: string, email: string) => call<{ sent: boolean }>('POST', `/v1/orders/${orderId}/email`, { email }),
  // A barcode from the scanner: a scale label or a packaged item's own barcode.
  scan: (orderId: string, code: string) => {
    const idempotencyKey = crypto.randomUUID();
    return retrying(() => call<Order & { scanned: { name: string; grams: number | null; duplicate: boolean } }>('POST', `/v1/orders/${orderId}/scan`, { idempotencyKey, code }));
  },
  voidAndGiveBack: (orderId: string, lineId: string, p: { idempotencyKey: string; reason: string; paymentId?: string; approverPin?: string }) =>
    retrying(() => call<GiveBackResult>('POST', `/v1/orders/${orderId}/lines/${lineId}/void-and-give-back`, p)),
  giveBack: (orderId: string, p: { idempotencyKey: string; paymentId?: string; approverPin?: string }) =>
    retrying(() => call<GiveBackResult>('POST', `/v1/orders/${orderId}/give-back`, p)),
  voidLine: (orderId: string, lineId: string, reason: string, approverPin?: string) =>
    call<Order>('POST', `/v1/orders/${orderId}/lines/${lineId}/void`, { reason, ...(approverPin ? { approverPin } : {}) }),
  pay: (orderId: string, p: { tender: 'cash'; amountPence: number; tenderedPence?: number }) => {
    const idempotencyKey = crypto.randomUUID();
    return retrying(() => call<Order>('POST', `/v1/orders/${orderId}/payments`, { idempotencyKey, ...p }));
  },
  // Card machine: the server talks to Dojo; the till only starts, watches and cancels.
  cardStart: (orderId: string, amountPence: number) => call<CardResult>('POST', `/v1/orders/${orderId}/card`, { amountPence }),
  cardStatus: (attemptId: string) => call<CardResult>('GET', `/v1/card/${attemptId}`),
  cardCancel: (attemptId: string) => call<CardResult>('POST', `/v1/card/${attemptId}/cancel`),
  cardConfirmPaid: (attemptId: string, approverPin?: string) => call<CardResult>('POST', `/v1/card/${attemptId}/confirm-paid`, approverPin ? { approverPin } : {}),
  cardNotPaid: (attemptId: string) => call<CardResult>('POST', `/v1/card/${attemptId}/not-paid`),
  discountRules: () => call<{ rules: DiscountRule[] }>('GET', '/v1/discounts/rules'),
  addDiscount: (orderId: string, p: { ruleId: number; lineId?: string; percentBp?: number; amountPence?: number; note?: string; approverPin?: string }) =>
    call<Order>('POST', `/v1/orders/${orderId}/discounts`, p),
  removeDiscount: (orderId: string, discountId: string, approverPin?: string) =>
    call<Order>('POST', `/v1/orders/${orderId}/discounts/${discountId}/remove`, approverPin ? { approverPin } : {}),
  cash: () => call<CashPosition>('GET', '/v1/cash'),
  cashMove: (p: { idempotencyKey: string; kind: 'float' | 'lift' | 'paid_out'; amountPence: number; reason?: string; approverPin?: string }) =>
    retrying(() => call<CashPosition & { printed: boolean }>('POST', '/v1/cash', p)),
  findBills: (q: { ref?: string; from?: string; to?: string }) =>
    call<{ bills: FoundBill[]; more: boolean }>('GET', `/v1/bills?${new URLSearchParams(Object.entries(q).filter(([, v]) => v) as [string, string][])}`),
  clockWho: (pin: string) => call<{ name: string; state: 'out' | 'in' | 'break'; since: string | null; shift_start: string | null; actions: ('start' | 'break_start' | 'break_finish' | 'finish')[] }>('POST', '/v1/clock/who', { pin }),
  clock: (pin: string, kind: string, idempotencyKey: string) =>
    retrying(() => call<{ name: string; kind: string; at: string; state: string }>('POST', '/v1/clock', { pin, kind, idempotencyKey })),
  clockedIn: () => call<{ staff: { name: string; state: string; shift_start: string }[] }>('GET', '/v1/clock/in'),
  closedOrders: () => call<{ orders: ClosedSummary[] }>('GET', '/v1/orders/closed'),
  refund: (orderId: string, p: { idempotencyKey: string; paymentId: string; amountPence: number; reason: string; approverPin?: string }) =>
    retrying(() => call<{ order: Order; refundId: string; notice?: string }>('POST', `/v1/orders/${orderId}/refunds`, p)),
  cardSignature: (attemptId: string, accepted: boolean) => call<CardResult>('POST', `/v1/card/${attemptId}/signature`, { accepted }),
  editLine: (orderId: string, lineId: string, change: { course?: Course; note?: string; seat?: number | null }) =>
    call<Order>('POST', `/v1/orders/${orderId}/lines/${lineId}`, change),
  send: (orderId: string) => call<Order>('POST', `/v1/orders/${orderId}/send`),
  away: (orderId: string, course?: FoodCourse) => call<Order>('POST', `/v1/orders/${orderId}/away`, course ? { course } : {}),
  removeService: (orderId: string, reason: string, approverPin?: string) =>
    call<Order>('POST', `/v1/orders/${orderId}/service-charge/remove`, { reason, ...(approverPin ? { approverPin } : {}) }),
  printReceipt: (orderId: string) => call<{ printed: boolean }>('POST', `/v1/orders/${orderId}/receipt`),
  xRead: () => call<Totals>('GET', '/v1/reports/x'),
  printX: () => call<{ printed: boolean }>('POST', '/v1/reports/x/print'),
  zRead: (countedPence: number, reason?: string) => call<ZReport>('POST', '/v1/reports/z', { countedPence, ...(reason ? { reason } : {}) }),
  printerStatus: () => call<PrinterStatus>('GET', '/v1/printers/status'),
  kitchen: () => call<KitchenFeed>('GET', '/v1/kitchen'),
  bump: (orderId: string, course: Course) => call<{ done: number }>('POST', '/v1/kitchen/bump', { orderId, course }),
  // Leat: the server does all the talking to Leat; the till only asks.
  leatFind: (q: { code: string } | { email: string }) => call<LeatCustomer>('POST', '/v1/leat/find', q),
  leatCustomer: (orderId: string) => call<{ customer: LeatCustomer | null }>('GET', `/v1/orders/${orderId}/leat/customer`),
  leatAttach: (orderId: string, contactUuid: string | null) =>
    call<{ order: Order; customer: LeatCustomer | null }>('POST', `/v1/orders/${orderId}/leat/customer`, { contactUuid }),
  leatReward: (orderId: string, rewardUuid: string, lineId?: string) =>
    call<Order>('POST', `/v1/orders/${orderId}/leat/reward`, { rewardUuid, ...(lineId ? { lineId } : {}) }),
  leatVoucher: (orderId: string, code: string, lineId?: string) =>
    call<Order>('POST', `/v1/orders/${orderId}/leat/voucher`, { code, ...(lineId ? { lineId } : {}) }),
  giftcardCheck: (code: string) => call<{ uuid: string; balancePence: number; active: boolean; expires: string | null; label: string }>('POST', '/v1/leat/giftcard', { code }),
  giftcardPay: (orderId: string, code: string, amountPence: number) => {
    const idempotencyKey = crypto.randomUUID();
    return retrying(() => call<Order>('POST', `/v1/orders/${orderId}/leat/giftcard/pay`, { idempotencyKey, code, amountPence }));
  },
  prepaidPay: (orderId: string, amountPence: number) => {
    const idempotencyKey = crypto.randomUUID();
    return retrying(() => call<Order>('POST', `/v1/orders/${orderId}/leat/prepaid/pay`, { idempotencyKey, amountPence }));
  },
  // Hotel stays: card holds (pre-authorisation) at check-in, taken from at check-out.
  checkIn: (p: { room: string; guest: string; bookingRef?: string; nights: number; holdPence: number }) => call<HoldResult>('POST', '/v1/rooms/check-in', p),
  startHold: (orderId: string, amountPence: number, nights: number) => call<HoldResult>('POST', `/v1/orders/${orderId}/hold`, { amountPence, nights }),
  holdStatus: (holdId: string) => call<HoldResult>('GET', `/v1/holds/${holdId}`),
  holdCancel: (holdId: string) => call<HoldResult>('POST', `/v1/holds/${holdId}/cancel`),
  holdSignature: (holdId: string, accepted: boolean) => call<HoldResult>('POST', `/v1/holds/${holdId}/signature`, { accepted }),
  rooms: () => call<{ rooms: OpenRoom[] }>('GET', '/v1/rooms'),
  chargeToRoom: (orderId: string, p: { roomOrderId: string; amountPence: number; signature: string; managerPin?: string }) => {
    const idempotencyKey = crypto.randomUUID();
    return retrying(() => call<Order>('POST', `/v1/orders/${orderId}/charge-to-room`, { idempotencyKey, ...p }));
  },
  roomChargeSignature: (id: string) => call<{ signature: string }>('GET', `/v1/room-charges/${id}/signature`),
  holdTake: (orderId: string) => call<{ order: Order; notice?: string }>('POST', `/v1/orders/${orderId}/hold/take`),
  holdRelease: (orderId: string, reason: string, managerPin?: string) => call<Order>('POST', `/v1/orders/${orderId}/hold/release`, { reason, ...(managerPin ? { managerPin } : {}) }),
  close: (orderId: string) => call<Order>('POST', `/v1/orders/${orderId}/close`),
  noSale: (reason: string, approverPin?: string) =>
    call<{ open: boolean }>('POST', '/v1/drawer/no-sale', { reason, ...(approverPin ? { approverPin } : {}) }),
};

/** "Table 12" for numbered tables; other labels ("Garden 2") as typed. */
export const tableName = (label: string | null, type: string) =>
  type === 'room' ? `Room ${label ?? ''}` : label ? (/^\d+$/.test(label) ? `Table ${label}` : label) : type === 'bar' ? 'Bar sale' : 'Takeaway';
export const money = (pence: number) => `£${(pence / 100).toFixed(2)}`;
export const COURSES: { id: Course; label: string }[] = [
  { id: 'drinks', label: 'Drinks' },
  { id: 'small', label: 'Small plates' },
  { id: 'large', label: 'Large plates' },
  { id: 'dessert', label: 'Desserts' },
  { id: 'none', label: 'Other' },
];
export const courseLabel = (c: Course) => COURSES.find((x) => x.id === c)?.label ?? c;
/** Quick notes for an item: those for drinks or food, plus any for its category. */
export function notesFor(notes: Menu['notes'], course: Course, category: string | undefined) {
  const kind = course === 'drinks' ? 'drinks' : 'food';
  const cat = (category ?? '').toLowerCase();
  return [...new Set(notes.filter((n) => n.applies_to.toLowerCase() === kind || (cat && n.applies_to.toLowerCase() === cat)).map((n) => n.text))];
}
export const REFUSAL_REASONS: { id: string; label: string }[] = [
  { id: 'no_id', label: 'No ID' }, { id: 'under_age', label: 'Under age' }, { id: 'drunk', label: 'Drunk' },
  { id: 'proxy', label: 'Buying for someone under age' }, { id: 'other', label: 'Other' },
];
export const canApprove = (r: Role) => r !== 'team';

/** How each way of paying is named on screen. */
export const tenderName = (t: string) => ({ card: 'Card', card_manual: 'Card (offline)', cash: 'Cash', giftcard: 'Gift card', prepaid: 'Leat prepaid', elsewhere: 'Paid elsewhere', room: 'Charged to room' } as Record<string, string>)[t] ?? t;
export const PAID_VIA: { id: string; label: string }[] = [
  { id: 'booking_com', label: 'Booking.com' }, { id: 'expedia', label: 'Expedia' }, { id: 'eviivo', label: 'eviivo (paid online)' },
  { id: 'bank_transfer', label: 'Bank transfer' }, { id: 'other', label: 'Other' },
];
