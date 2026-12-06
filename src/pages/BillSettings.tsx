import { useEffect, useState } from 'react'
import { Button, Card, EmptyState, PageTitle } from '../components/ui'
import { useAuth } from '../lib/auth'
import { dcApi } from '../lib/dc-api'
import { describeError } from '../lib/format'

/**
 * The default shape of a bill number, used until the workspace has a row.
 *
 * A bill number reads prefix / segment / financial year / serial:
 *
 *   KI/BILL/26-27/0020
 *
 * The serial is the same serial the challans use, so a bill raised from the
 * challan KI/OUT/26-27/0020 is billed as KI/BILL/26-27/0020 - the same
 * job, written in the bill's own shape.
 */
const DEFAULT_SETTINGS = { prefix: 'KI', segment_code: 'BILL', padding: 4 }

export function BillSettingsPage() {
  const { organization } = useAuth()
  const [draft, setDraft] = useState({ prefix: 'KI', segment_code: 'BILL', padding: '4' })
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  async function load() {
    if (!organization) return
    try {
      const row = await dcApi.billSettings(organization.id)
      if (row) {
        setDraft({ prefix: row.prefix, segment_code: row.segment_code, padding: String(row.padding) })
      }
    } catch (cause) {
      setError(describeError(cause, 'Could not load bill settings.'))
    }
  }

  useEffect(() => { void load() }, [organization])

  async function save() {
    if (!organization) return
    setBusy(true); setError(''); setMessage('')
    try {
      await dcApi.updateBillSettings(organization.id, {
        prefix: draft.prefix,
        segment_code: draft.segment_code,
        padding: Number(draft.padding) || DEFAULT_SETTINGS.padding,
      })
      setMessage('Numbering updated. It applies to the next bill allocated.')
      await load()
    } catch (cause) {
      setError(describeError(cause, 'Could not save the numbering settings.'))
    } finally { setBusy(false) }
  }

  const pad = Math.max(1, Number(draft.padding) || DEFAULT_SETTINGS.padding)

  return (
    <>
      <PageTitle
        eyebrow="CONFIGURATION"
        title="Bill Settings"
        description="Document numbering for bills. Only administrators can change these."
      />
      {error && <p role="alert" className="error-box">{error}</p>}
      {message && <p role="status" className="success-box">{message}</p>}
      {organization?.role !== 'admin' && (
        <Card className="top-gap"><EmptyState title="Administrators only" description="Ask a workspace administrator to change bill settings." /></Card>
      )}

      <Card className="dc-card top-gap">
        <h2>Document numbering</h2>
        <p className="muted">
          A bill number reads prefix / segment / financial year / serial. Numbers are allocated by a row-locked
          database sequence and are never reused, including for cancelled documents.
        </p>
        <div className="table-scroll">
          <table>
            <thead><tr><th>Prefix</th><th>Segment</th><th>Padding</th><th>Format</th><th /></tr></thead>
            <tbody>
              <tr>
                <td>
                  <input
                    value={draft.prefix}
                    onChange={e => setDraft(old => ({ ...old, prefix: e.target.value }))}
                    aria-label="Bill number prefix"
                  />
                </td>
                <td>
                  <input
                    value={draft.segment_code}
                    onChange={e => setDraft(old => ({ ...old, segment_code: e.target.value }))}
                    aria-label="Bill number segment"
                  />
                </td>
                <td>
                  <input
                    className="dc-qty-input"
                    type="number"
                    min="1"
                    max="10"
                    value={draft.padding}
                    onChange={e => setDraft(old => ({ ...old, padding: e.target.value }))}
                    aria-label="Bill number padding"
                  />
                </td>
                <td className="mono">
                  {draft.prefix}/{draft.segment_code}/26-27/{'0'.repeat(pad)}1
                </td>
                <td><Button disabled={busy} onClick={() => void save()}>Save</Button></td>
              </tr>
            </tbody>
          </table>
        </div>
        <p className="muted top-gap">
          The serial is shared with challans: a bill raised from a challan carries the challan's serial, so its
          number is the same job written in the bill's shape.
        </p>
      </Card>
    </>
  )
}
