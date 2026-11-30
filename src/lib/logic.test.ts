import { test } from 'node:test'
import assert from 'node:assert/strict'
import { balanceOf, collectedIn, daily, expenseTotals, monthStart, presetRange, priceOf, revenue, summary, toCSV } from './calc.ts'
import { reducer } from './reducer.ts'
import { seed } from './seed.ts'
import type { State } from '../types'

const state = (): State => ({
  ...seed(new Date(2026, 9, 25, 20, 0)),
  settings: { shopName: 'x', currency: 'EGP', lang: 'ar' },
  currentUserId: 'e1',
  signedIn: true,
  notices: [],
})

test('revenue ignores cancelled visits', () => {
  const s = state()
  const paid = s.visits.filter((v) => v.status !== 'cancelled')
  assert.equal(revenue(s.visits), paid.reduce((a, v) => a + v.amount, 0))
  assert.equal(summary(s.visits).visits, paid.length)
})

test('daily totals add up to the range revenue', () => {
  const s = state()
  const r = presetRange('30d', new Date(2026, 9, 25))
  const rows = daily(s.visits, r)
  assert.equal(rows.length, 30)
  const inside = s.visits.filter((v) => rows.some((d) => v.startedAt && new Date(v.startedAt).toDateString() === new Date(d.day + 'T00:00').toDateString()))
  assert.equal(rows.reduce((a, d) => a + d.revenue, 0), revenue(inside))
})

test('week starts on Saturday', () => {
  assert.equal(presetRange('week', new Date(2026, 9, 25)).from, '2026-10-24') // Sun 25 Oct -> Sat 24 Oct
})

test('register, complete with expected next keeps the seat reserved', () => {
  let s = state()
  const now = new Date().toISOString()
  s = reducer(s, { type: 'register', seatId: 'c3', name: 'Test', phone: '', employeeId: 'e2', serviceIds: ['sv1'], amount: 120, method: 'cash', expectNext: true, now })
  const seat = s.seats.find((x) => x.id === 'c3')!
  assert.equal(seat.status, 'occupied')
  const before = revenue(s.visits)
  s = reducer(s, { type: 'complete', seatId: 'c3', now })
  assert.equal(s.seats.find((x) => x.id === 'c3')!.status, 'reserved')
  assert.equal(revenue(s.visits), before)
  s = reducer(s, { type: 'cancelReservation', seatId: 'c3' })
  assert.equal(s.seats.find((x) => x.id === 'c3')!.status, 'available')
})

test('release cancels the visit and frees the seat', () => {
  let s = state()
  const visitId = s.seats.find((x) => x.id === 'c2')!.visitId!
  const before = revenue(s.visits)
  const amount = s.visits.find((v) => v.id === visitId)!.amount
  s = reducer(s, { type: 'release', seatId: 'c2', now: new Date().toISOString() })
  assert.equal(s.seats.find((x) => x.id === 'c2')!.status, 'available')
  assert.equal(revenue(s.visits), before - amount)
})

test('occupied seats cannot go out of service; returning customer matched by phone', () => {
  let s = state()
  assert.equal(reducer(s, { type: 'outOfService', seatId: 'c1' }), s)
  const c = s.customers.find((x) => x.phone)!
  const n = s.customers.length
  s = reducer(s, { type: 'register', seatId: 's2', name: 'other spelling', phone: c.phone, employeeId: 'e2', serviceIds: ['sv1'], amount: 1, method: 'cash', expectNext: false, now: new Date().toISOString() })
  assert.equal(s.customers.length, n)
})

test('csv escapes quotes', () => {
  assert.equal(toCSV([['a"b', 1]]), '"a""b","1"')
})

test('session and data actions keep local preferences', () => {
  let s = state()
  s = reducer(s, { type: 'session', staffId: 'e2' })
  assert.equal(s.signedIn, true)
  assert.equal(s.currentUserId, 'e2')
  const { seats, employees, customers, services } = state()
  s = reducer(s, { type: 'data', data: { seats, employees, customers, services, visits: [], expenses: [], absences: [], holidays: [], wages: [], deductions: [], waiting: 0, collections: [] }, shop: { shopName: 'Live', currency: 'USD' } })
  assert.equal(s.visits.length, 0)
  assert.deepEqual([s.settings.shopName, s.settings.currency, s.settings.lang], ['Live', 'USD', 'ar'])
  s = reducer(s, { type: 'session', staffId: null })
  assert.equal(s.signedIn, false)
})

test('register sets and complete clears the public since time', () => {
  let s = state()
  const now = new Date().toISOString()
  s = reducer(s, { type: 'register', seatId: 'c3', name: 'Test', phone: '', employeeId: 'e2', serviceIds: ['sv1'], amount: 120, method: 'cash', expectNext: false, now })
  assert.equal(s.seats.find((x) => x.id === 'c3')!.since, now)
  s = reducer(s, { type: 'complete', seatId: 'c3', now })
  assert.equal(s.seats.find((x) => x.id === 'c3')!.since, undefined)
})

test('shop and personal expenses are totalled separately', () => {
  const e = (kind: 'shop' | 'personal', amount: number) => ({ id: kind + amount, employeeId: 'e2', kind, amount, description: 'x', spentAt: '2026-10-01T10:00:00Z', createdAt: '' })
  assert.deepEqual(expenseTotals([e('shop', 50), e('personal', 20), e('shop', 30)]), { shop: 80, personal: 20 })
})

test('monthStart', () => {
  assert.equal(monthStart(new Date(2026, 10, 6)), '2026-11-01')
})

test('absences: one active record per employee and day', () => {
  let s = state()
  const now = new Date().toISOString()
  s = reducer(s, { type: 'saveAbsence', employeeId: 'e2', day: '2026-10-07', reason: '', now })
  const again = reducer(s, { type: 'saveAbsence', employeeId: 'e2', day: '2026-10-07', reason: 'dup', now })
  assert.equal(again, s)
  s = reducer(s, { type: 'cancelAbsence', id: s.absences[0].id, now })
  s = reducer(s, { type: 'saveAbsence', employeeId: 'e2', day: '2026-10-07', reason: 'again', now })
  assert.equal(s.absences.filter((a) => !a.cancelledAt).length, 1)
})

test('register with several services prices the visit from the catalogue', () => {
  let s = state()
  s = reducer(s, { type: 'register', seatId: 'c3', name: '', employeeId: 'e2', serviceIds: ['sv1', 'sv2'], method: 'cash', now: new Date().toISOString() })
  const v = s.visits.at(-1)!
  assert.deepEqual(v.serviceIds, ['sv1', 'sv2'])
  assert.equal(v.serviceId, 'sv1')
  assert.equal(v.amount, 120 + 70)
})

test('waiting counter never goes below zero', () => {
  let s = state()
  assert.equal(s.waiting, 0)
  s = reducer(s, { type: 'waitingBump', delta: 1 })
  s = reducer(s, { type: 'waitingBump', delta: 1 })
  s = reducer(s, { type: 'waitingBump', delta: -1 })
  assert.equal(s.waiting, 1)
  s = reducer(s, { type: 'waitingBump', delta: -1 })
  s = reducer(s, { type: 'waitingBump', delta: -1 })
  assert.equal(s.waiting, 0)
})

test('the admin cannot be deactivated', () => {
  const s = state()
  assert.equal(reducer({ ...s, currentUserId: 'e5' }, { type: 'toggleEmployee', id: 'e1' }).employees.find((e) => e.id === 'e1')!.active, true)
})

test('reopen undoes a Done while the seat is still free', () => {
  let s = state()
  const now = new Date().toISOString()
  s = reducer(s, { type: 'register', seatId: 'c3', name: 'x', employeeId: 'e2', serviceIds: ['sv1'], method: 'cash', now })
  const id = s.seats.find((x) => x.id === 'c3')!.visitId!
  s = reducer(s, { type: 'complete', seatId: 'c3', now })
  s = reducer(s, { type: 'reopen', visitId: id })
  assert.equal(s.visits.find((v) => v.id === id)!.status, 'in_progress')
  assert.equal(s.seats.find((x) => x.id === 'c3')!.visitId, id)
  // An in-progress visit cannot be reopened twice.
  assert.equal(reducer(s, { type: 'reopen', visitId: id }), s)
})

// ---- Discounts, edited totals, deferred payments (scenarios 1-10) ----

const reg = (s: State, extra: Partial<Extract<Parameters<typeof reducer>[1], { type: 'register' }>>) =>
  reducer(s, { type: 'register', seatId: 'c3', name: 'X', phone: '01001112223', employeeId: 'e2', serviceIds: ['sv1', 'sv2'], method: 'cash', now: new Date().toISOString(), ...extra })

test('pricing: no discount, 15 %, 25 %, typed total, never discounted twice', () => {
  assert.deepEqual(priceOf(190, 0), { list: 190, pct: 0, discount: 0, auto: 190, final: 190, edited: false })
  assert.equal(priceOf(190, 15).discount, 28.5)
  assert.equal(priceOf(190, 15).final, 161.5)
  assert.equal(priceOf(190, 25).final, 142.5)
  // A typed total is the agreed amount: the discount is not applied to it again.
  assert.equal(priceOf(190, 25, 150).final, 150)
  assert.equal(priceOf(190, 25, 150).edited, true)
  assert.equal(priceOf(190, 25, 142.5).edited, false)
})

test('scenarios 1-5: cash, wallet, 15 %, 25 % and an edited total are all received money', () => {
  let s = state()
  const before = revenue(s.visits)
  s = reg(s, {}) // 1. cash, full amount (120 + 70)
  let v = s.visits.at(-1)!
  assert.deepEqual([v.listAmount, v.discountPct, v.discountAmount, v.amount, v.method], [190, 0, 0, 190, 'cash'])
  assert.equal(revenue(s.visits), before + 190)

  s = state()
  s = reg(s, { method: 'wallet' }) // 2. wallet
  assert.equal(s.visits.at(-1)!.method, 'wallet')
  assert.equal(revenue(s.visits), before + 190)

  s = reg(state(), { discountPct: 15 }) // 3. 15 %
  v = s.visits.at(-1)!
  assert.deepEqual([v.listAmount, v.discountAmount, v.amount], [190, 28.5, 161.5])

  s = reg(state(), { discountPct: 25 }) // 4. 25 %
  assert.equal(s.visits.at(-1)!.amount, 142.5)

  s = reg(state(), { amount: 175 }) // 5. edited total, services untouched
  v = s.visits.at(-1)!
  assert.deepEqual([v.listAmount, v.amount, v.serviceIds.length], [190, 175, 2])
})

test('scenarios 6-9: deferred is not income until collected, then on the collection day, once', () => {
  let s = state()
  const before = revenue(s.visits)
  s = reg(s, { method: 'deferred' }) // 6. no money received
  const v = s.visits.at(-1)!
  assert.equal(revenue(s.visits), before)
  assert.deepEqual(balanceOf(v, s.collections), { due: 190, paid: 0, left: 190, status: 'unpaid' })

  const day1 = '2026-11-30T10:00:00.000Z'
  s = reducer(s, { type: 'collect', visitId: v.id, amount: 90, method: 'cash', now: day1 }) // 7. partial
  assert.deepEqual(balanceOf(v, s.collections), { due: 190, paid: 90, left: 100, status: 'partial' })

  // Overpaying is refused, so nothing is ever counted twice.
  assert.equal(reducer(s, { type: 'collect', visitId: v.id, amount: 101, method: 'cash', now: day1 }), s)

  const day2 = '2026-12-02T10:00:00.000Z'
  s = reducer(s, { type: 'collect', visitId: v.id, amount: 100, method: 'wallet', now: day2 }) // 8. rest, later
  assert.deepEqual(balanceOf(v, s.collections), { due: 190, paid: 190, left: 0, status: 'paid' })
  assert.equal(reducer(s, { type: 'collect', visitId: v.id, amount: 1, method: 'cash', now: day2 }), s)

  // 9. Each collection is income on its own day; the visit day gets nothing.
  const k = (iso: string) => { const d = new Date(iso); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }
  assert.equal(collectedIn(s.collections, { from: k(day1), to: k(day1) }), 90)
  assert.equal(collectedIn(s.collections, { from: k(day2), to: k(day2) }), 100)
  const rows = daily([v], { from: k(day1), to: k(day2) }, s.collections)
  assert.equal(rows.reduce((a, d) => a + d.revenue, 0), 190)
})

test('collect only applies to deferred visits', () => {
  let s = reg(state(), { method: 'cash' })
  const v = s.visits.at(-1)!
  assert.equal(reducer(s, { type: 'collect', visitId: v.id, amount: 10, method: 'cash', now: new Date().toISOString() }), s)
  s = reg(state(), { method: 'deferred' })
  assert.equal(summary(s.visits).visits, summary(state().visits).visits + 1)
})
