import { useState, useEffect, useRef, useId } from 'react'
import { X, Banknote, CreditCard } from 'lucide-react'
import { findMemberByNumber } from '../../lib/members'
import { useTillStore } from '../../stores/tillStore'
import CashPaymentModal from './CashPaymentModal'

const pounds = n => `£${Number(n).toFixed(2)}`
const round2 = n => Math.round(n * 100) / 100

/**
 * "One more and settle": the customer orders a last round and pays for it
 * together with everything already on their tab, in one payment.
 *
 * Shows the round, the tab and the one figure to ask for, then takes cash or
 * card for the lot. Clearing the whole tab is the default; "Part of tab"
 * takes the round plus a typed amount off the tab instead. That amount starts
 * empty — as on the Settle Tab screen it is never pre-filled, so the figure
 * recorded is always one staff typed. The tab figure is fetched fresh when this opens — the
 * member on the order may have been looked up before another till added to
 * (or settled) their tab — and the figure SHOWN is the figure taken off the
 * tab, so what staff ask for is always what is recorded.
 *
 * Props:
 *   member     — the member on the order (id, name, membership_number, tab_balance)
 *   orderTotal — the round on the till right now
 *   onPay      — async (method, tabAmount): pays tabAmount off the tab (all of
 *                it, or the part typed), then completes
 *                the sale. Rejects if the tab could not be settled, in which
 *                case nothing has been recorded and the order is untouched.
 *   onClose
 */
export default function OneMoreSettleModal({ member, orderTotal, onPay, onClose }) {
  const titleId = useId()
  const amountId = useId()
  const hintId = useId()
  const overlayRef = useRef(null)
  const dialogRef = useRef(null)

  // Snapshot the round: the order is cleared the moment the sale completes,
  // while this may still be up showing the change to give.
  const [round] = useState(orderTotal)
  const [balance, setBalance] = useState(Number(member.tab_balance) || 0)
  const [checking, setChecking] = useState(true)
  const [mode, setMode] = useState('full') // 'full' | 'partial'
  const [amount, setAmount] = useState('')
  const amountInputRef = useRef(null)
  const [paying, setPaying] = useState(false)
  const [error, setError] = useState(null)
  const [cashOpen, setCashOpen] = useState(false)
  // Refs: read synchronously by callbacks that outlive a render.
  const cashOpenRef = useRef(false)
  const finishedRef = useRef(false)

  // What comes off the tab. Part payments are rounded to whole pence so the
  // payment recorded and the figure shown can never differ by a fraction.
  const typedPence = Math.round(parseFloat(amount) * 100)
  const typed = Number.isFinite(typedPence) ? typedPence / 100 : 0
  const tabAmount = mode === 'full' ? balance : typed
  const tooMuch = mode === 'partial' && typed > balance
  const validAmount = mode === 'full' ? balance > 0 : typed >= 0.01 && !tooMuch
  const total = round2(round + tabAmount)
  // Mid-payment (or with the cash screen up) this must not be dismissable:
  // closing it would swallow a late failure.
  const lockedClosed = paying || cashOpen

  useEffect(() => { dialogRef.current?.focus() }, [])
  useEffect(() => { if (mode === 'partial') amountInputRef.current?.focus() }, [mode])

  useEffect(() => {
    let cancelled = false
    const lookup = member.membership_number
      ? findMemberByNumber(member.membership_number)
      : Promise.resolve(null)
    lookup
      .then(fresh => {
        if (cancelled || !fresh || fresh.id !== member.id) return
        setBalance(Number(fresh.tab_balance) || 0)
        if (useTillStore.getState().activeMember?.id === fresh.id) {
          useTillStore.setState({ activeMember: fresh })
        }
      })
      // No fresh figure: carry on with the one the till already has.
      .catch(err => console.error('Failed to refresh tab balance:', err))
      .finally(() => { if (!cancelled) setChecking(false) })
    return () => { cancelled = true }
    // Once, when the modal opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    function handleKey(e) {
      if (e.key === 'Escape' && !lockedClosed) onClose()
    }
    document.addEventListener('keydown', handleKey)
    return () => document.removeEventListener('keydown', handleKey)
  }, [onClose, lockedClosed])

  function setCash(open) {
    cashOpenRef.current = open
    setCashOpen(open)
  }

  async function pay(method) {
    setPaying(true)
    setError(null)
    try {
      await onPay(method, tabAmount)
    } catch (err) {
      // The tab was not settled, so nothing was recorded: drop the cash
      // screen (it would be showing change for a payment that didn't happen).
      setCash(false)
      setPaying(false)
      setError(`Couldn't take the tab payment${err?.message ? ` — ${err.message}` : ''}. Nothing has been recorded; the drinks are still on the order.`)
      return
    }
    finishedRef.current = true
    setPaying(false)
    // Cash: stay up until staff have given the change and pressed Done.
    if (!cashOpenRef.current) onClose()
  }

  function handleCashDone() {
    setCash(false)
    if (finishedRef.current) onClose()
  }

  const nothingOwed = !checking && balance <= 0
  const disabled = checking || paying || nothingOwed || !validAmount

  return (
    <div
      ref={overlayRef}
      className="ui-modal-backdrop"
      onClick={e => { if (e.target === overlayRef.current && !lockedClosed) onClose() }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="ui-modal focus:outline-none"
      >
        <div className="flex items-center justify-between gap-3">
          <h2 id={titleId} className="ui-modal-title">One more &amp; settle</h2>
          <button
            onClick={() => { if (!lockedClosed) onClose() }}
            aria-label="Close"
            className="ui-btn ui-btn-ghost ui-btn-icon shrink-0"
          >
            <X size={22} aria-hidden="true" />
          </button>
        </div>

        <div className="rounded-2xl bg-slate-800 px-5 py-4 flex flex-col gap-1.5">
          <p className="text-slate-100 text-lg font-bold">{member.name}</p>
          <div className="flex justify-between text-slate-100 text-[17px] font-semibold">
            <span>This round</span>
            <span>{pounds(round)}</span>
          </div>
          <div className="flex justify-between text-slate-100 text-[17px] font-semibold">
            <span>Tab so far</span>
            <span>{checking ? 'Checking…' : pounds(balance)}</span>
          </div>
          {mode === 'partial' && (
            <div className="flex justify-between text-amber-300 text-[17px] font-semibold">
              <span>Paying off tab</span>
              <span>{validAmount ? pounds(typed) : '—'}</span>
            </div>
          )}
          <div className="flex justify-between items-baseline border-t border-slate-700 mt-1.5 pt-2.5">
            <span className="text-slate-400 text-[17px] font-semibold">To pay</span>
            <span className="text-white text-5xl leading-tight font-extrabold tracking-tight">
              {checking || !validAmount ? '…' : pounds(total)}
            </span>
          </div>
        </div>

        {nothingOwed ? (
          <p role="alert" className="ui-banner ui-banner-bad">
            This tab has already been paid off. Close this and take payment for the round as normal.
          </p>
        ) : (
          <>
            <div role="group" aria-label="How much of the tab" className="grid grid-cols-2 gap-2 rounded-2xl bg-slate-800 p-1.5">
              {[['full', 'Whole tab'], ['partial', 'Part of tab']].map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={mode === value}
                  disabled={lockedClosed}
                  onClick={() => { setMode(value); setAmount(''); setError(null) }}
                  className={`min-h-[52px] rounded-xl text-[17px] font-extrabold transition-colors cursor-pointer
                    ${mode === value ? 'bg-slate-100 text-[#121314]' : 'text-slate-100 hover:bg-slate-700'}`}
                >
                  {label}
                </button>
              ))}
            </div>
            {mode === 'full' ? (
              <p className="text-slate-400 text-[15px] font-semibold">
                Clears the whole tab and pays for this round in one go.
              </p>
            ) : (
              <div>
                <label htmlFor={amountId} className="ui-label">Amount to take off the tab (£)</label>
                <input
                  ref={amountInputRef}
                  id={amountId}
                  type="number"
                  inputMode="decimal"
                  min="0.01"
                  step="0.01"
                  max={balance}
                  placeholder="0.00"
                  value={amount}
                  disabled={lockedClosed}
                  onChange={e => setAmount(e.target.value)}
                  aria-invalid={tooMuch ? 'true' : undefined}
                  aria-describedby={hintId}
                  className="ui-input min-h-[64px] text-center text-3xl font-extrabold"
                />
                <p id={hintId} className={`ui-help mt-1.5 text-center ${tooMuch ? 'text-red-300' : ''}`}>
                  {tooMuch
                    ? `That is more than the ${pounds(balance)} on the tab`
                    : validAmount
                      ? `${pounds(round2(balance - typed))} stays on the tab`
                      : 'Paid on top of this round; the rest stays on the tab'}
                </p>
              </div>
            )}
          </>
        )}

        {error && <p role="alert" className="ui-banner ui-banner-bad">{error}</p>}

        <div className="grid grid-cols-2 gap-3">
          <button
            onClick={() => { setError(null); finishedRef.current = false; setCash(true) }}
            disabled={disabled}
            className="ui-btn ui-btn-pay ui-btn-lg min-h-[72px] px-3"
          >
            <Banknote size={22} aria-hidden="true" />
            Cash
          </button>
          <button
            onClick={() => pay('card')}
            disabled={disabled}
            className="ui-btn ui-btn-primary ui-btn-lg min-h-[72px] px-3"
          >
            <CreditCard size={22} aria-hidden="true" />
            Card
          </button>
        </div>
        <button type="button" onClick={onClose} disabled={lockedClosed} className="ui-btn ui-btn-ghost ui-btn-lg">
          Cancel
        </button>
      </div>
      {cashOpen && (
        <CashPaymentModal
          total={total}
          onConfirm={() => pay('cash')}
          auditDetail={{ with_tab_payment: tabAmount, member_id: member.id }}
          onCancel={() => setCash(false)}
          onDone={handleCashDone}
        />
      )}
    </div>
  )
}
