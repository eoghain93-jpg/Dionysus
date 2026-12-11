import { useState, useId } from 'react'
import { setTabLimit } from '../../lib/tabs'
import { hasTabLimit } from '../../lib/tabLimit'
import { useToastStore } from '../../hooks/useToast'

const LIMIT_HELP = 'Enter a limit in pounds, for example 50'

/**
 * A member's tab limit, with Set / Change / Remove for staff who may.
 * Props:
 *   member   — member object (id is used)
 *   limit    — the current limit in pounds, or null for none
 *   canEdit  — show the buttons (Admin and Nikki). Only decides what is
 *              shown: the set_tab_limit RPC enforces who may.
 *   onSaved  — called with the new limit (a number, or null when removed)
 */
export default function TabLimitEditor({ member, limit, canEdit, onSaved }) {
  const inputId = useId()
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null)
  const limited = hasTabLimit(limit)

  function startEditing() {
    setValue(limited ? String(Number(limit)) : '')
    setError(null)
    setEditing(true)
  }

  async function save(next) {
    setSaving(true)
    setError(null)
    try {
      await setTabLimit(member.id, next)
      setEditing(false)
      onSaved(next)
    } catch (err) {
      console.error('Failed to save tab limit:', err)
      useToastStore.getState().addToast(
        err?.code === '42501'
          ? 'Only Admin or Nikki can set a tab limit — if that is you, sign out and sign in again with your PIN'
          : 'Could not save the tab limit — try again',
        'error'
      )
    } finally {
      setSaving(false)
    }
  }

  function handleSubmit(e) {
    e.preventDefault()
    const pounds = Number(value)
    if (String(value).trim() === '' || !Number.isFinite(pounds) || pounds < 0) {
      setError(LIMIT_HELP)
      return
    }
    save(Math.round(pounds * 100) / 100)
  }

  return (
    <div className="flex flex-col gap-2">
      <p className={limited ? 'text-white font-bold' : 'text-slate-400'}>
        {limited ? `£${Number(limit).toFixed(2)}` : 'No limit'}
      </p>

      {canEdit && !editing && (
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={startEditing} disabled={saving} className="ui-btn ui-btn-secondary">
            {limited ? 'Change limit' : 'Set limit'}
          </button>
          {limited && (
            <button type="button" onClick={() => save(null)} disabled={saving} className="ui-btn ui-btn-ghost">
              Remove limit
            </button>
          )}
        </div>
      )}

      {canEdit && editing && (
        <form onSubmit={handleSubmit} className="flex flex-col gap-2">
          <label htmlFor={inputId} className="ui-label">New tab limit (£)</label>
          <input
            id={inputId}
            type="number"
            min="0"
            step="0.01"
            inputMode="decimal"
            value={value}
            onChange={e => setValue(e.target.value)}
            placeholder="e.g. 50"
            className="ui-input"
            autoFocus
          />
          {error && <p role="alert" className="ui-banner ui-banner-bad">{error}</p>}
          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={saving} className="ui-btn ui-btn-primary">
              {saving ? 'Saving…' : 'Save limit'}
            </button>
            <button type="button" onClick={() => setEditing(false)} disabled={saving} className="ui-btn ui-btn-ghost">
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  )
}
