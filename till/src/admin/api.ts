// Back-office API. The session lives in an HttpOnly cookie the page cannot read.
export class AdminError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export async function adminCall<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/v1/admin${path}`, {
      method, credentials: 'same-origin', cache: 'no-store',
      headers: { 'x-epos-admin': '1', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new AdminError(0, 'Cannot reach the server. Check the connection.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new AdminError(res.status, data.message ?? 'Something went wrong');
  return data as T;
}

export interface Me { id: number; email: string; display_name: string; role: 'admin' | 'editor'; must_change_password: boolean }
export interface Site { id: number; code: string; name: string; site_type: string; service_charge_bp: number; float_pence?: number; legal_name: string | null; address: string | null; phone: string | null; vat_number: string | null; receipt_footer: string | null; logo: string | null; logo_width: number | null; logo_height: number | null;
  challenge25?: boolean; service_removal_pin?: boolean; licence_hours?: { dow: number; opens: string; closes: string }[] }
export const pounds = (p: number | null | undefined) => (p == null ? '' : `${p < 0 ? '-' : ''}£${(Math.abs(p) / 100).toFixed(2)}`);
export const toPence = (s: string) => { const n = Number(s.replace(/[£,\s]/g, '')); return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null; };
export const COURSE_LABEL: Record<string, string> = { drinks: 'Drinks', small: 'Small plates', large: 'Large plates', dessert: 'Desserts', none: 'No course' };
export const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }) : '');
