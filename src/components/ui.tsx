import { useEffect, useRef, useState, type ButtonHTMLAttributes, type HTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { ArrowLeft, Calendar, Eye, EyeOff } from 'lucide-react'
import { JOB_STATUS_LABEL, OUTWARD_STATUS_LABEL, type DcJobStatus, type DcStatus } from '../lib/dc-types'
import { formatDateInput, parseDateInput } from '../lib/format'

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'danger' | 'ghost' }
export function Button({ variant = 'primary', className = '', ...props }: ButtonProps) {
  return <button className={`button button-${variant} ${className}`} {...props} />
}
/** Ask before throwing away unsaved form work. Returns true when the user confirms the discard. */
export function confirmDiscardChanges() {
  return window.confirm('Discard your changes? Unsaved changes will be lost.')
}
/**
 * The in-app equivalent of the browser Back button, for the installed PWA
 * where there is no browser chrome to go back with. Goes to the previous
 * page in history — wherever the user actually came from — and only falls
 * back to `fallback` when there is no previous in-app page (a fresh deep
 * link or PWA cold start), so Back never leaves the app. When `dirty` is
 * set (a form with unsaved changes), the user confirms the discard first.
 */
export function BackLink({ fallback, dirty = false }: { fallback: string; dirty?: boolean }) {
  const navigate = useNavigate()
  const location = useLocation()
  const goBack = () => {
    if (dirty && !confirmDiscardChanges()) return
    const idx = (window.history.state as { idx?: number } | null)?.idx
    const canGoBack = typeof idx === 'number' ? idx > 0 : location.key !== 'default'
    if (canGoBack) navigate(-1)
    else navigate(fallback, { replace: true })
  }
  return <button type="button" className="back-link" onClick={goBack}><ArrowLeft size={16} /> Back</button>
}
export function Card({ className = '', ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={`card ${className}`} {...props} />
}
export function Field({ label, hint, ...props }: InputHTMLAttributes<HTMLInputElement> & { label: string; hint?: string }) {
  const [showPassword, setShowPassword] = useState(false)
  const isPassword = props.type === 'password'
  const inputRef = useRef<HTMLInputElement>(null)
  /**
   * Scrolling with the mouse wheel over a focused `<input type="number">`
   * increments/decrements its value in most browsers, silently mangling a value
   * the operator typed (e.g. `90` -> `91`, or `90.0004`). React attaches its
   * `onWheel` listener as passive at the root, so `preventDefault()` there is
   * ignored; the suppression has to be a native, non-passive listener attached
   * to the input element itself.
   */
  useEffect(() => {
    const el = inputRef.current
    if (!el || props.type !== 'number') return
    const suppressWheel = (event: WheelEvent) => event.preventDefault()
    el.addEventListener('wheel', suppressWheel, { passive: false })
    return () => el.removeEventListener('wheel', suppressWheel)
  }, [props.type])
  return (
    <label className="field"><span>{label}</span><div className="field-input"><input {...props} ref={inputRef} type={isPassword ? (showPassword ? 'text' : 'password') : props.type} />{isPassword && <button type="button" className="field-toggle" onClick={() => setShowPassword(!showPassword)} aria-label={showPassword ? 'Hide password' : 'Show password'} aria-pressed={showPassword}>{showPassword ? <Eye size={14} strokeWidth={2} /> : <EyeOff size={14} strokeWidth={2} />}</button>}</div>{hint && <small>{hint}</small>}</label>
  )
}

/**
 * A date field that types and reads DD/MM/YYYY while the app's data, and the
 * stored `value`, stay ISO `YYYY-MM-DD`. A native `<input type="date">` renders
 * in the browser's own locale (an en-US browser shows MM/DD/YYYY), which this
 * business cannot rely on, so the visible field is a masked text input.
 *
 * The native calendar is still available. The field carries a real, invisible
 * `<input type="date">` covering the calendar-icon hotspot at the right edge.
 * A click there lands on the native input, and the browser opens its own picker
 * — a mechanism every mainstream browser supports natively, with no dependence
 * on `HTMLInputElement.showPicker()`. A date chosen from the calendar lands in
 * the same ISO state the typed path uses, so the operator picks from a real
 * calendar and reads DD/MM/YYYY.
 *
 * `value` is the ISO string; `onChange` is called with a new ISO string only
 * when a complete, valid date has been typed or picked, and with '' when the
 * field is cleared. An incomplete or invalid draft is kept on screen but never
 * committed.
 */
export function DateInput({ value, onChange, onBlur, disabled, ...props }: Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'onChange'> & { value: string; onChange: (iso: string) => void }) {
  const [draft, setDraft] = useState(() => formatDateInput(value))
  const committed = useRef(value)
  const nativeRef = useRef<HTMLInputElement>(null)

  /**
   * Opens the browser's native date picker. Relying on a click to land on the
   * invisible `<input type="date">` hit area is fragile - some browsers won't
   * open their picker for an `opacity: 0` input even though the pointer shows.
   * `HTMLInputElement.showPicker()` is supported by every mainstream browser and
   * is the reliable way to open the calendar. The invisible native input is kept
   * so a date picked from the calendar still flows through its `onChange` into
   * the same ISO state the typed path uses.
   */
  const openPicker = () => {
    if (disabled) return
    nativeRef.current?.showPicker?.()
  }

  useEffect(() => {
    if (value !== committed.current) {
      committed.current = value
      setDraft(formatDateInput(value))
    }
  }, [value])

  return (
    <span className={`date-input-wrap${disabled ? ' is-disabled' : ''}`}>
      <input
        {...props}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        placeholder="DD/MM/YYYY"
        disabled={disabled}
        value={draft}
        onChange={e => {
          const text = e.target.value
          setDraft(text)
          if (text.trim() === '') {
            committed.current = ''
            onChange('')
            return
          }
          const iso = parseDateInput(text)
          if (iso) {
            committed.current = iso
            onChange(iso)
          }
        }}
        onBlur={e => {
          setDraft(committed.current ? formatDateInput(committed.current) : '')
          onBlur?.(e)
        }}
      />
      <span className="date-picker-area" onClick={openPicker}>
        <Calendar size={16} aria-hidden="true" className="date-picker-icon" />
        <input
          ref={nativeRef}
          type="date"
          className="date-native-hit"
          aria-label="Open calendar"
          disabled={disabled}
          value={value}
          onChange={e => {
            const iso = e.target.value
            setDraft(formatDateInput(iso))
            committed.current = iso
            onChange(iso)
          }}
        />
      </span>
    </span>
  )
}

export function DateField({ label, hint, ...props }: Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'value' | 'onChange'> & { label: string; hint?: string; value: string; onChange: (iso: string) => void }) {
  return <label className="field"><span>{label}</span><DateInput {...props} />{hint && <small>{hint}</small>}</label>
}
export function SelectField({ label, hint, children, ...props }: SelectHTMLAttributes<HTMLSelectElement> & { label: string; hint?: string; children: ReactNode }) {
  return <label className="field">{label && <span>{label}</span>}<select {...props}>{children}</select>{hint && <small>{hint}</small>}</label>
}
export function TextArea({ label, ...props }: React.TextareaHTMLAttributes<HTMLTextAreaElement> & { label: string }) {
  return <label className="field"><span>{label}</span><textarea {...props} /></label>
}
export function EmptyState({ title, description, action, href }: { title: string; description: string; action?: string; href?: string }) {
  return <div className="empty-state"><div className="empty-mark">◎</div><h3>{title}</h3><p>{description}</p>{action && href && <Link className="button button-secondary" to={href}>{action}</Link>}</div>
}
export function PageTitle({ eyebrow, title, description, action }: { eyebrow: string; title: string; description?: string; action?: ReactNode }) {
  return <div className="page-title"><div><div className="eyebrow">{eyebrow}</div><h1>{title}</h1>{description && <p>{description}</p>}</div>{action && <div className="page-actions">{action}</div>}</div>
}
export type StatusTone = 'success' | 'warning' | 'danger' | 'neutral' | 'info'

/**
 * A status answered two different questions, so it maps a value to a tone
 * everywhere instead of letting call-sites pick their own badge markup. Every
 * pill is the same `.status` shape; colour is the only thing that varies.
 */
const STATUS_TONE: Record<string, StatusTone> = {
  paid: 'success', verified: 'success', succeeded: 'success', delivered: 'success', accepted: 'success',
  failed: 'danger', rejected: 'danger', unpaid: 'danger', overdue: 'danger', cancelled: 'neutral',
  draft: 'neutral', issued: 'neutral', dispatched: 'warning', partially_delivered: 'warning',
  not_started: 'neutral', not_required: 'neutral', queued: 'neutral',
  in_progress: 'info', processing: 'info',
}

export function Status({ value, label, tone }: { value: string; label?: string; tone?: StatusTone }) {
  // `delivered` is a completed movement, not a warning. Without it here a
  // finished outward challan renders in the same amber as `dispatched`.
  const resolved: StatusTone = tone ?? STATUS_TONE[value] ?? 'warning'
  return <span className={`status status-${resolved}`}>{label ?? value.replaceAll('_', ' ')}</span>
}
/**
 * How far the job on an inward challan has got. It sits beside `Status` rather
 * than replacing it because the two answer different questions: `Status` is the
 * receipt - the material arrived at our gate - and this is the work. Only an
 * inward challan has one, so an outward row reads as an em dash.
 *
 * It renders through `Status` so the two never disagree on shape: the job on a
 * finished inward challan used to wear its own bordered badge ("Delivered" with
 * a border), which broke the one-pill look and made "delivered" read as a
 * warning.
 */
const JOB_TONE: Record<DcJobStatus, StatusTone> = {
  not_started: 'info', in_progress: 'info', partially_delivered: 'info', delivered: 'success',
}
export function JobStatus({ value }: { value: DcJobStatus | null }) {
  if (!value) return <span className="muted" title="Not a job - this challan is its own delivery">—</span>
  return <Status value={value} label={JOB_STATUS_LABEL[value]} tone={JOB_TONE[value]} />
}

/** Outward challan status shown as one of two delivery labels. */
export const OUTWARD_STATUS_TONE: Record<DcStatus, StatusTone> = {
  draft: 'neutral', issued: 'warning', dispatched: 'warning', partially_delivered: 'warning',
  delivered: 'success', cancelled: 'neutral',
}
export function OutwardStatus({ value }: { value: DcStatus }) {
  return <Status value={value} label={OUTWARD_STATUS_LABEL[value]} tone={OUTWARD_STATUS_TONE[value]} />
}
export function Pagination({ page, count, size, onChange }: { page: number; count: number; size: number; onChange: (page: number) => void }) {
  const max = Math.max(1, Math.ceil(count / size))
  return <div className="pagination"><span>{count.toLocaleString('en-IN')} records · Page {page} of {max}</span><div><Button variant="secondary" disabled={page <= 1} onClick={() => onChange(page - 1)}>Previous</Button><Button variant="secondary" disabled={page >= max} onClick={() => onChange(page + 1)}>Next</Button></div></div>
}
export function Loading({ label = 'Loading...' }: { label?: string }) {
  return <div role="status" className="loading"><span className="spinner" />{label}</div>
}
