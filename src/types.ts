export type Lang = 'ar' | 'en'
export type Currency = 'EGP' | 'SAR' | 'AED' | 'USD' | 'EUR'

export type SeatStatus = 'available' | 'occupied' | 'reserved' | 'out_of_service'
export type SeatKind = 'sofa' | 'chair'

export interface Seat {
  id: string
  kind: SeatKind
  number: number
  status: SeatStatus
  /** Custom label from Settings; empty means the default "Seat n" / "Chair n". */
  label: string
  /** The in-progress visit while occupied. */
  visitId?: string
  /** When the current customer sat down. */
  since?: string
}

/**
 * Two accounts sign in: the owner (admin) and one shared front-desk account (operator).
 * Barbers and employees are profiles with no login at all: no `auth.users` entry, no email.
 * The front desk records which barber served each customer.
 */
export type Role = 'admin' | 'operator' | 'barber' | 'employee'
/** The roles that can actually sign in. */
export const ACCOUNT_ROLES = ['admin', 'operator'] as const
/** Login-less staff the owner manages. */
export const PROFILE_ROLES = ['barber', 'employee'] as const
export const isProfile = (r: Role) => r === 'barber' || r === 'employee'
/** On payroll and attendance: everyone but the owner and the shared shop account. */
export const isPaid = (r: Role) => r !== 'admin' && r !== 'operator'

export interface Employee {
  id: string
  name: string
  role: Role
  phone: string
  active: boolean
  joinedAt: string
  /** Sign-in email (Supabase Auth). */
  email: string
  /** Weekly days off, 0 (Sunday) .. 6 (Saturday). */
  daysOff: number[]
  /** Current daily wage in EGP (owner, or the employee themself; undefined for others). */
  dailyWage?: number
  /** Only set when saving a new or changed password; never loaded from the server. */
  password?: string
}

export interface Customer {
  id: string
  name: string
  phone: string
  createdAt: string
}

export interface Service {
  id: string
  nameAr: string
  nameEn: string
  price: number
  active: boolean
}

/** 'card' exists only on historical transactions; new payments are cash or wallet. */
/**
 * 'card' exists only on historical transactions. 'deferred' (credit): the customer owes the amount;
 * it is not money received until collected (see Collection).
 */
export type PaymentMethod = 'cash' | 'card' | 'wallet' | 'deferred'
export const PAY_METHODS = ['cash', 'wallet', 'deferred'] as const
/** How money is actually received, at the visit or when collecting a deferred balance. */
export const RECEIVE_METHODS = ['cash', 'wallet'] as const
export type ReceiveMethod = (typeof RECEIVE_METHODS)[number]
/** Optional discounts the front desk can apply, in percent. */
export const DISCOUNTS = [15, 25] as const
export type DiscountPct = 0 | (typeof DISCOUNTS)[number]
export type VisitStatus = 'in_progress' | 'completed' | 'cancelled'

/** One visit = one transaction: payment is taken at registration. */
export interface Visit {
  id: string
  customerId: string
  /** The barber who did the work. */
  employeeId: string
  seatId: string
  /** Deprecated: the first of `serviceIds`. Kept while older pages still read it. */
  serviceId: string
  /** Everything done for this customer. The amount is the sum of their prices. */
  serviceIds: string[]
  /** The final agreed amount: what was paid, or (deferred) what is owed. */
  amount: number
  /** The system total from the catalogue, before any discount or manual change. */
  listAmount: number
  discountPct: DiscountPct
  discountAmount: number
  method: PaymentMethod
  status: VisitStatus
  startedAt: string
  endedAt?: string
  /** Another customer is expected for this seat after this one. */
  expectNext: boolean
}

/** Money received later against a deferred visit. Counts as income on `paidAt`, once. */
export interface Collection {
  id: string
  visitId: string
  amount: number
  method: ReceiveMethod
  paidAt: string
}

export interface Settings {
  shopName: string
  currency: Currency
  lang: Lang
}

export interface Notice {
  id: string
  key: string
  params: Record<string, string>
  at: string
  read: boolean
}

export interface Data {
  seats: Seat[]
  employees: Employee[]
  customers: Customer[]
  services: Service[]
  visits: Visit[]
  expenses: Expense[]
  absences: Absence[]
  holidays: Holiday[]
  wages: WageRate[]
  deductions: Deduction[]
  /** Owner only (row-level security): collections against deferred visits. */
  collections: Collection[]
  /**
   * People waiting right now, as the operator counts them with + / −.
   * Server-derived from today's `waiting_events`; never written directly.
   */
  waiting: number
}

export type ExpenseKind = 'shop' | 'personal'

export interface Expense {
  id: string
  /** Who recorded it (employee or owner). */
  employeeId: string
  kind: ExpenseKind
  amount: number
  description: string
  spentAt: string
  createdAt: string
  updatedAt?: string
}

export interface Absence {
  id: string
  employeeId: string
  day: string // yyyy-mm-dd
  reason: string
  createdAt: string
  cancelledAt?: string
}

export interface Holiday {
  day: string // yyyy-mm-dd
  name: string
}

export interface WageRate {
  employeeId: string
  dailyWage: number
  effectiveFrom: string // yyyy-mm-dd
}

export interface Deduction {
  id: string
  employeeId: string
  month: string // yyyy-mm-01
  amount: number
  reason: string
  createdAt: string
  cancelledAt?: string
}

export interface PayrollRow {
  employeeId: string
  name: string
  dailyWage: number
  eligibleDays: number
  absenceDays: number
  payableDays: number
  gross: number
  deductions: number
  net: number
  status: 'pending' | 'paid'
  paidAt?: string
}

export interface State extends Data {
  settings: Settings
  currentUserId: string
  /** Staff session (admin or operator). */
  signedIn: boolean
  notices: Notice[]
}

export interface DateRange {
  from: string // yyyy-mm-dd, inclusive
  to: string // yyyy-mm-dd, inclusive
}
