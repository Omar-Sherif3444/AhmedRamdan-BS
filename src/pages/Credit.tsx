import { useMemo, useState, type FormEvent } from 'react'
import { CircleCheck, Hourglass, Users } from 'lucide-react'
import { useStore } from '../store'
import { balanceOf } from '../lib/calc'
import { Card, Empty, Field, Kpi, Modal } from '../components/ui'
import { RECEIVE_METHODS, type ReceiveMethod, type Visit } from '../types'

/**
 * Owner only (route gate + collect_deferred() + RLS on collections): every deferred (credit) visit,
 * what is owed, what was collected, and a way to record partial or full payment.
 */
export default function Credit() {
  const { state, i18n } = useStore()
  const { t } = i18n
  const [paying, setPaying] = useState<Visit | null>(null)

  const rows = useMemo(
    () =>
      state.visits
        .filter((v) => v.method === 'deferred' && v.status !== 'cancelled')
        .map((v) => ({ v, b: balanceOf(v, state.collections), customer: state.customers.find((c) => c.id === v.customerId) }))
        .sort((a, b) => a.v.startedAt.localeCompare(b.v.startedAt)),
    [state.visits, state.collections, state.customers],
  )
  const open = rows.filter((r) => r.b.left > 0)
  const done = rows.filter((r) => r.b.left === 0).reverse()
  const totalLeft = open.reduce((s, r) => s + r.b.left, 0)
  const owing = new Set(open.map((r) => r.v.customerId)).size

  const services = (v: Visit) => v.serviceIds.map((id) => i18n.serviceName(state.services.find((s) => s.id === id))).join(' + ')
  const statusText = (s: 'paid' | 'partial' | 'unpaid') => t(s === 'paid' ? 'cr.paidFull' : s === 'partial' ? 'cr.partial' : 'cr.unpaid')
  const badge = (s: 'paid' | 'partial' | 'unpaid') => (s === 'paid' ? 'badge v-completed' : s === 'partial' ? 'badge s-reserved' : 'badge v-cancelled')

  const table = (list: typeof rows, actions: boolean) => (
    <div className="table-wrap">
      <table className="rtable">
        <thead>
          <tr>
            <th scope="col">{t('c.name')}</th>
            <th scope="col">{t('c.phone')}</th>
            <th scope="col">{t('cr.date')}</th>
            <th scope="col">{t('cr.services')}</th>
            <th scope="col" className="num">
              {t('cr.due')}
            </th>
            <th scope="col" className="num">
              {t('cr.paid')}
            </th>
            <th scope="col" className="num">
              {t('cr.left')}
            </th>
            <th scope="col">{t('cr.status')}</th>
            {actions && <th scope="col" />}
          </tr>
        </thead>
        <tbody>
          {list.map(({ v, b, customer }) => (
            <tr key={v.id}>
              <td data-label={t('c.name')}>
                <strong dir="auto">{customer?.name ?? '—'}</strong>
              </td>
              <td data-label={t('c.phone')} dir="ltr">
                {customer?.phone || '—'}
              </td>
              <td data-label={t('cr.date')}>{i18n.date(v.startedAt)}</td>
              <td data-label={t('cr.services')} className="wrap-text">
                {services(v)}
              </td>
              <td data-label={t('cr.due')} className="num">
                {i18n.money(b.due)}
              </td>
              <td data-label={t('cr.paid')} className="num">
                {i18n.money(b.paid)}
              </td>
              <td data-label={t('cr.left')} className="num">
                <strong>{i18n.money(b.left)}</strong>
              </td>
              <td data-label={t('cr.status')}>
                <span className={badge(b.status)}>{statusText(b.status)}</span>
              </td>
              {actions && (
                <td>
                  <button className="btn primary" onClick={() => setPaying(v)}>
                    {t('cr.receive')}
                  </button>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )

  return (
    <div className="stack">
      <div className="kpis cols-3">
        <Kpi icon={Hourglass} label={t('cr.totalOut')} value={i18n.money(totalLeft)} />
        <Kpi icon={Users} label={t('cr.customers')} value={i18n.num(owing)} />
        <Kpi icon={CircleCheck} label={t('cr.history')} value={i18n.num(done.length)} />
      </div>

      <Card title={t('cr.outstanding')}>{open.length ? table(open, true) : <Empty icon={CircleCheck} title={t('cr.empty')} />}</Card>
      <Card title={t('cr.history')}>{done.length ? table(done, false) : <p className="muted">{t('cr.emptyHistory')}</p>}</Card>

      <Modal open={!!paying} onClose={() => setPaying(null)} title={t('cr.receive')}>
        {paying && <PayForm visit={paying} onDone={() => setPaying(null)} />}
      </Modal>
    </div>
  )
}

/** Partial or full payment. The server refuses more than what is left, so a balance is never paid twice. */
function PayForm({ visit, onDone }: { visit: Visit; onDone: () => void }) {
  const { state, dispatch, toast, i18n } = useStore()
  const { t } = i18n
  const b = balanceOf(visit, state.collections)
  const history = state.collections.filter((c) => c.visitId === visit.id)
  const [amount, setAmount] = useState(String(b.left))
  const [method, setMethod] = useState<ReceiveMethod>('cash')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const pay = (value: number) => {
    if (busy) return
    if (!(value > 0)) return setError(t('err.amountInvalid'))
    if (value > b.left + 1e-9) return setError(t('err.overpay'))
    setBusy(true)
    dispatch({ type: 'collect', visitId: visit.id, amount: value, method, now: new Date().toISOString() })
    toast(t('cr.recorded'))
    onDone()
  }
  const submit = (e: FormEvent) => {
    e.preventDefault()
    pay(Number(amount))
  }

  return (
    <form className="form" onSubmit={submit} noValidate>
      <dl className="details">
        <div>
          <dt>{t('cr.due')}</dt>
          <dd>{i18n.money(b.due)}</dd>
        </div>
        <div>
          <dt>{t('cr.paid')}</dt>
          <dd>{i18n.money(b.paid)}</dd>
        </div>
        <div>
          <dt>{t('cr.left')}</dt>
          <dd>
            <strong>{i18n.money(b.left)}</strong>
          </dd>
        </div>
      </dl>
      {history.length > 0 && (
        <>
          <h3>{t('cr.payments')}</h3>
          <ul className="history">
            {history.map((c) => (
              <li key={c.id}>
                <span>
                  {i18n.dateTime(c.paidAt)} · {t(`pm.${c.method}`)}
                </span>
                <strong>{i18n.money(c.amount)}</strong>
              </li>
            ))}
          </ul>
        </>
      )}
      <div className="grid-2">
        <Field label={t('cr.amount')} error={error}>
          <input inputMode="decimal" dir="ltr" autoFocus value={amount} onChange={(e) => (setAmount(e.target.value.replace(/[^\d.]/g, '')), setError(''))} />
        </Field>
        <Field label={t('cr.method')}>
          <select value={method} onChange={(e) => setMethod(e.target.value as ReceiveMethod)}>
            {RECEIVE_METHODS.map((m) => (
              <option key={m} value={m}>
                {t(`pm.${m}`)}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <div className="actions">
        <button type="submit" className="btn primary" disabled={busy}>
          {t('cr.receive')}
        </button>
        <button type="button" className="btn" disabled={busy} onClick={() => pay(b.left)}>
          <CircleCheck size={16} aria-hidden /> {t('cr.payAll')} ({i18n.money(b.left)})
        </button>
        <button type="button" className="btn ghost" onClick={onDone}>
          {t('c.cancel')}
        </button>
      </div>
    </form>
  )
}
