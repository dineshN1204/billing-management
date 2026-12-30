import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { Eye, Plus, Trash2 } from 'lucide-react'
import { z } from 'zod'
import Decimal from 'decimal.js'
import { BillPaper } from '../components/BillPaper'
import { CustomerForm } from '../components/CustomerForm'
import { DocumentPicker } from '../components/DocumentPicker'
import { QuickCreateProduct } from '../components/QuickCreateProduct'
import { BackLink, Button, Card, DateField, EmptyState, Field, Loading, PageTitle, SelectField, TextArea } from '../components/ui'
import { useAuth } from '../lib/auth'
import { billNumberForChallan, numberSerial, orderBySerial, pickNumberedChallan } from '../lib/bill-number'
import { billPaymentTerms } from '../lib/bill-terms'
import { billReferences } from '../lib/bill-references'
import { allocateQuantity, isDcSourced, mergeDcLines, removeDcSource, sourceLabel, totalAvailable, type DraftDcSource } from '../lib/bill-dc-merge'
import { calculateBill, calculateLines, paymentBalance } from '../lib/calculations'
import { uploadDocument, validateDocument } from '../lib/documents'
import { financialYear, displayDate, friendlyError, money, rupeeDisplay, today } from '../lib/format'
import { db, queryWithRetry } from '../lib/db'
import { dcApi } from '../lib/dc-api'
import type { BillChallanSummary } from '../lib/dc-types'
import { escapeLike, isExactProductMatch } from '../lib/product-search'
import { settleAll } from '../lib/async'
import type { Bill, BillItem, BillPayload, BillPayloadItem, BillPaymentHistoryRow, Customer, Product } from '../lib/types'

/** The shape of one entry in the RPC's DUPLICATE_BILL detail payload. */
type DuplicateBill = { bill_id: string; bill_number: string }

/** Decimal places the database accepts, per field (see parse_numeric in the migrations). */
const maxDecimalPlaces = (field: string, places: number, max = 99999999) =>
  z.coerce.number().min(0, `${field} must be 0 or more`).max(max, `${field} is too large`)
    .refine(value => Number.isInteger(value * 10 ** places), {
      message: `${field} can have at most ${places} decimal place${places === 1 ? '' : 's'}`,
    })

const itemSchema = z.object({ product_name: z.string().trim().min(1, 'Enter a product name'), quantity: maxDecimalPlaces('quantity', 3, 99999999).positive('quantity must be more than 0'), rate: maxDecimalPlaces('rate', 4, 999999999), discount: maxDecimalPlaces('discount', 2), gst_rate: maxDecimalPlaces('GST rate', 2, 100), cess_rate: maxDecimalPlaces('cess rate', 2, 1000).optional(), cess_amount: maxDecimalPlaces('cess amount', 2).optional() })
const itemEmpty = (): DraftItem => ({ product_name: '', unit: 'NOS', quantity: '1', rate: '0', discount: '0', gst_rate: '18', cess_rate: '0', cess_amount: '0' })

/**
 * One line of the bill, with the challan lines it bills.
 *
 * The sources are kept on the draft only - they are never sent as part of the
 * bill payload, because the link between a bill and a challan is recorded in
 * its own table. They are here so that taking a challan off the selection can
 * take its lines (or its share of a merged line) with it, so the operator can
 * see which line came from where, and so that on save the quantity can be
 * allocated back across the challan lines it bills.
 *
 * One merged line can carry several sources: the same product dispatched on
 * two outward challans is billed once, with the quantities added.
 */
type DraftItem = BillPayloadItem & {
  sources?: DraftDcSource[]
}

/** A bill already linked to a challan (read-only display in the form). */
type LinkedBill = {
  bill_id: string
  bill_number: string
  bill_date: string
  customer_id: string
  customer_name: string
  grand_total: number
  payment_status: string
}

/** One outward challan that can be invoiced. */
type ChallanOption = {
  dc_id: string
  dc_number: string
  dc_date: string
  dc_status: string
  reference_inward_number: string | null
  customer_dc_numbers: string[] | null
  line_count: number
  total_dispatched: number
}

type FormData = { bill_number: string; bill_date: string; customer_id: string; tax_mode: 'intra' | 'inter'; place_of_supply: string; payment_status: Bill['payment_status']; payment_date: string; payment_method: Bill['payment_method']; amount_received: string; notes: string; items: DraftItem[] }

/** Joins numbers without repeating any, so "500" and "500, 503" stay "500, 503". */
function joinNumbers(existing: string[], added: string[]): string[] {
  const out = new Set(existing.map(value => value.trim()).filter(Boolean))
  for (const value of added) { const trimmed = value.trim(); if (trimmed) out.add(trimmed) }
  return [...out]
}

export function BillForm({ source = 'manual', initial, ocrJobId, existingAttachment }: { source?: 'manual' | 'ocr'; initial?: Partial<FormData>; ocrJobId?: string; existingAttachment?: { file_path: string; file_name: string; mime_type: string; size_bytes: number } }) {
  const { id } = useParams()
  const [params] = useSearchParams()
  const { organization } = useAuth()
  const navigate = useNavigate()
  const [form, setForm] = useState<FormData>({ bill_number: initial?.bill_number || '', bill_date: initial?.bill_date ?? today(), customer_id: initial?.customer_id || params.get('customer') || '', tax_mode: initial?.tax_mode || 'intra', place_of_supply: initial?.place_of_supply || '', payment_status: initial?.payment_status || 'unpaid', payment_date: initial?.payment_date || '', payment_method: initial?.payment_method || null, amount_received: initial?.amount_received || '', notes: initial?.notes || '', items: initial?.items?.length ? initial.items : [itemEmpty()] })
  // When editing an existing bill, the amount already paid is locked: a new
  // payment added in the form is added on top of it, never overwriting it.
  // `alreadyPaid` is the sum the bill carried when the form opened; the
  // editable `form.amount_received` then holds only the *new* payment.
  const [alreadyPaid, setAlreadyPaid] = useState<number>(0)
  const [paymentHistory, setPaymentHistory] = useState<Array<{ date: string; amount: number }>>([])
  const [version, setVersion] = useState<number | null>(null)
  const [customers, setCustomers] = useState<Customer[]>([])
  const [customerQuery, setCustomerQuery] = useState('')
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null)
  const [creatingCustomer, setCreatingCustomer] = useState(false)
  const [productQuery, setProductQuery] = useState<{ index: number; value: string; field: 'product_code' | 'product_name' } | null>(null)
  const [productMatches, setProductMatches] = useState<Product[]>([])
  // The workspace's product catalog, loaded once so a DC line can be matched to
  // its product and pre-filled with rate, HSN and GST rate from the catalog.
  const [products, setProducts] = useState<Product[]>([])
  // Which line asked to create a new product from a typed name/part number.
  const [createFor, setCreateFor] = useState<{ index: number; value: string } | null>(null)
  const [file, setFile] = useState<File | null>(null)
  const [fileError, setFileError] = useState('')
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(Boolean(id))
  const [error, setError] = useState('')
  const [duplicates, setDuplicates] = useState<Array<{ bill_id: string; bill_number: string }>>([])
  // The outward challans this bill is raised against. A bill can cover
  // several of them, and one challan can be billed across several bills, so
  // this is a list rather than a single reference.
  const [selectedDcs, setSelectedDcs] = useState<ChallanOption[]>([])
  // The challans the bill was already linked to when the form opened, so the
  // save can add the new ones and take the removed ones off without touching
  // the bills that share a challan.
  const [initialDcIds, setInitialDcIds] = useState<string[]>([])
  // The bills already linked to each selected challan, keyed by challan id.
  // This is display-only: it lets the operator see what has already been
  // billed on a challan before they bill the rest. Link management itself
  // stays in syncLinks (on save) and the DC detail page.
  const [linkedByDc, setLinkedByDc] = useState<Record<string, LinkedBill[]>>({})
  // The challans of this customer that can be invoiced.
  const [challanOptions, setChallanOptions] = useState<ChallanOption[]>([])
  const [optionsLoading, setOptionsLoading] = useState(false)
  // The customer DC number typed by hand. Null means "not typed", and the
  // field then shows the numbers carried by the selected challans.
  const [customerDcManual, setCustomerDcManual] = useState<string | null>(null)
  // Whether the operator has typed in the bill number themselves, or it came
  // from the paper the bill was scanned from. It decides whose number the
  // bill is saved with: one the operator chose, or the one the database
  // picks.
  const [numberChosen, setNumberChosen] = useState(Boolean(initial?.bill_number))
  // The workspace's bill-numbering shape (prefix and segment), read once. It
  // wraps the serial of a challan-raised bill; until it arrives the plain
  // financial-year/serial form is used.
  const [billSettings, setBillSettings] = useState<{ prefix: string; segment: string } | null>(null)
  // The invoice preview is hidden until asked for: BillPaper is a full A4
  // sheet, and showing it permanently would bury the form under it.
  const [showPreview, setShowPreview] = useState(false)
  const preview = useMemo(() => calculateBill(form.items, form.tax_mode), [form.items, form.tax_mode])

  // Snapshot of the values as loaded, so Back can ask before discarding work.
  // The bill number the peek suggested is left out until the operator types
  // their own (numberChosen), so the suggestion alone never counts as a change.
  // Linked challans are compared against initialDcIds separately, because they
  // load after the form itself.
  const snapshotRef = useRef<string | null>(null)
  const snapshotOf = useCallback(() => JSON.stringify({ form: numberChosen ? form : { ...form, bill_number: '' }, customerDcManual }), [form, numberChosen, customerDcManual])
  useEffect(() => { if (!loading && snapshotRef.current === null) snapshotRef.current = snapshotOf() }, [loading, snapshotOf])
  const dirty = snapshotRef.current !== null && (snapshotOf() !== snapshotRef.current || file !== null || selectedDcs.map(dc => dc.dc_id).sort().join(',') !== [...initialDcIds].sort().join(','))

  /**
   * What the customer has paid, and what is left of the bill, as the operator
   * sees it while typing.
   *
   * The same arithmetic the database does on save, so the figure on the form
   * and the figure on the saved bill are the same figure. An unpaid bill has
   * received nothing, a paid bill has received everything, and a partly paid
   * bill has received what has been typed into it.
   */
  // The amount received is the already-paid sum (locked) plus whatever new
  // payment is being typed in this edit. paymentBalance is fed the combined
  // figure so the live Remaining is correct.
  const newPayment = Number.isFinite(Number(form.amount_received)) ? Number(form.amount_received) : 0
  const netTotal = preview.total
  const { received, remaining } = paymentBalance(preview.total, form.payment_status, alreadyPaid + (form.payment_status === 'partial' ? newPayment : 0))

  /**
   * The customer DC numbers this bill shows.
   *
   * The numbers carried by the selected challans, unless the operator has
   * typed their own - in which case theirs is what the field shows, and the
   * invoice still prints both (the challans' numbers and the typed one).
   */
  const customerDcNumbers = useMemo(() => {
    let numbers: string[] = []
    for (const dc of selectedDcs) numbers = joinNumbers(numbers, dc.customer_dc_numbers ?? [])
    if (customerDcManual !== null) return customerDcManual
    return numbers.join(', ')
  }, [selectedDcs, customerDcManual])

  /** The challan options filtered by the typed customer DC number, so an operator
   *  can type e.g. "777" and see only challans whose customer DC numbers match,
   *  instead of scrolling through a long list. */
  const filteredChallanOptions = useMemo(() => {
    if (!customerDcManual?.trim()) return challanOptions
    const q = customerDcManual.trim().toLowerCase()
    return challanOptions.filter(dc =>
      (dc.customer_dc_numbers ?? []).some(n => n.toLowerCase().includes(q)),
    )
  }, [challanOptions, customerDcManual])

  /**
   * The challan whose serial the bill number carries.
   */
  const numberedChallan = useMemo(() => pickNumberedChallan(selectedDcs), [selectedDcs])

  /**
   * The number a bill raised from a challan carries.
   *
   * The challan's serial, in the bill's own financial year: the outward
   * KI/OUT-C/2026-27/0020 is billed as 2026-27/0020, so a search for 0020
   * answers with the inward challan, the outward challan and the bill
   * together.
   *
   * When one DC is billed across several bills, each bill keeps the same
   * serial with a suffix: 0032, 0032-1, 0032-2. The suffix is computed from
   * the bills already linked to these DCs, so the number shown here is what
   * the database will return on save.
   *
   * A bill that is being edited keeps the number it was saved with. Renaming
   * an invoice that has gone out is not a decision this form makes.
   */
  const derivedNumber = useMemo(() => {
    if (id || !numberedChallan) return null
    const base = billNumberForChallan(numberedChallan.dc_number, financialYear(form.bill_date), billSettings ?? undefined)
    if (!base) return null

    const baseSerial = numberSerial(base)
    if (!baseSerial) return base

    // The base part before any dash-suffix: 0032-1 -> 0032, 0032 -> 0032
    const baseNumber = baseSerial.split('-')[0]

    // Collect suffixes already in use for this base serial across the
    // selected DCs. Suffix 0 means the base number itself is taken.
    const usedSuffixes = new Set<number>()
    for (const dc of selectedDcs) {
      for (const bill of linkedByDc[dc.dc_id] ?? []) {
        const s = numberSerial(bill.bill_number)
        if (!s) continue
        const parts = s.split('-')
        if (parts[0] !== baseNumber) continue
        if (parts.length === 1) {
          usedSuffixes.add(0)
        } else {
          const n = Number(parts[1])
          if (Number.isFinite(n)) usedSuffixes.add(n)
        }
      }
    }

    // Find the next available suffix: 0 means the base number is free.
    let suffix = 0
    while (usedSuffixes.has(suffix)) suffix++

    return suffix === 0 ? base : `${base}-${suffix}`
  }, [id, numberedChallan, form.bill_date, billSettings, selectedDcs, linkedByDc])

  /** The number the field shows: the challan's, or the one in the form. */
  const shownNumber = derivedNumber ?? form.bill_number

  /** What the number is, and why it is what it is. */
  const numberHint = derivedNumber
    ? `Taken from challan ${numberedChallan?.dc_number}. A bill and the challan it pays for carry the same number; if this DC is already billed, a suffix is added (${derivedNumber}).`
    : numberChosen
      ? 'Your own number. A number printed on a paper invoice is kept exactly as it is.'
      : `The next free bill number in ${financialYear(form.bill_date)}. Type another one if the bill was numbered by hand.`

  /**
   * The bill as it stands, for the live invoice preview.
   *
   * Built from the form exactly as the saved bill will be read back: the
   * customer snapshot from the selected customer, the number the form is
   * showing, and every line's tax worked out by `calculateLines` with the
   * database's rounding. The database still recalculates on save, so the
   * preview is a picture of the bill being written, not a promise of its
   * stored totals.
   */
  const previewDraft = useMemo((): { bill: Bill; items: BillItem[]; references: ReturnType<typeof billReferences>; payments: BillPaymentHistoryRow[] } | null => {
    if (!selectedCustomer) return null
    const lines = calculateLines(form.items, form.tax_mode)
    const address = [selectedCustomer.address_line_1, selectedCustomer.address_line_2, selectedCustomer.city, selectedCustomer.state, selectedCustomer.pincode]
      .filter(Boolean)
      .join(', ') || selectedCustomer.address
    const bill: Bill = {
      id: id ?? 'preview',
      organization_id: organization?.id ?? '',
      customer_id: form.customer_id,
      customer_name: selectedCustomer.name,
      customer_gstin: selectedCustomer.gstin,
      customer_phone: selectedCustomer.phone,
      customer_email: selectedCustomer.email,
      customer_address: address,
      bill_number: shownNumber.trim() || 'Not saved yet',
      bill_date: form.bill_date,
      place_of_supply: form.place_of_supply.trim() || null,
      financial_year: financialYear(form.bill_date),
      tax_mode: form.tax_mode,
      payment_status: form.payment_status,
      payment_date: form.payment_date || null,
      payment_method: form.payment_method,
      source_type: source,
      verification_status: 'verified',
      customer_dc_reference: customerDcManual !== null && customerDcManual.trim() ? customerDcManual.trim() : null,
      notes: form.notes.trim() || null,
      subtotal: preview.subtotal,
      discount_total: preview.discount,
      taxable_amount: preview.taxable,
      cgst_amount: preview.cgst,
      sgst_amount: preview.sgst,
      igst_amount: preview.igst,
      tax_total: preview.cgst + preview.sgst + preview.igst,
      cess_amount: preview.cess,
      grand_total: preview.total,
      paid_amount: received,
      remaining_amount: remaining,
      adjustment_type: 'none',
      adjustment_amount: 0,
      adjustment_reason: null,
      version: version ?? 1,
      cancellation_reason: null,
      deleted_at: null,
      created_at: form.bill_date,
    }
    const items: BillItem[] = form.items.map((item, index) => {
      const line = lines[index]!
      return {
        id: `preview-${index}`,
        line_no: index + 1,
        bill_id: bill.id,
        product_id: item.product_id ?? null,
        product_name: item.product_name,
        product_code: item.product_code ?? null,
        hsn_code: item.hsn_code ?? null,
        description: item.description ?? '',
        unit: item.unit,
        quantity: Number(item.quantity || 0),
        rate: Number(item.rate || 0),
        discount: line.discount,
        gst_rate: Number(item.gst_rate || 0),
        line_subtotal: line.line_subtotal,
        taxable_amount: line.taxable_amount,
        cgst_amount: line.cgst_amount,
        sgst_amount: line.sgst_amount,
        igst_amount: line.igst_amount,
        cess_amount: line.cess_amount,
        cess_rate: line.cess_rate,
        line_total: line.line_total,
      }
    })
    const challanSummaries: BillChallanSummary[] = selectedDcs.map(dc => ({
      dc_id: dc.dc_id,
      dc_number: dc.dc_number,
      dc_date: dc.dc_date,
      dc_type: 'outward_customer',
      dc_status: dc.dc_status as BillChallanSummary['dc_status'],
      customer_dc_numbers: dc.customer_dc_numbers,
      line_count: dc.line_count,
      total_dispatched: dc.total_dispatched,
      total_delivered: 0,
    }))
    return {
      bill,
      items,
      references: billReferences(bill, challanSummaries),
      payments: paymentHistory.map((p, i): BillPaymentHistoryRow => ({
        receipt_id: `preview-${i}`,
        payment_date: p.date,
        payment_method: null,
        reference: null,
        amount: p.amount,
        backfilled: false,
        voided: false,
      })),
    }
  }, [selectedCustomer, form, preview, received, remaining, shownNumber, customerDcManual, selectedDcs, id, organization?.id, source, version, paymentHistory])

  /**
   * The number a bill raised by hand is offered.
   *
   * A read, not a reservation: the form can be opened and closed again
   * without leaving a gap in the series. The number the bill is actually
   * saved with is the one the reservation returns, and that is the
   * authoritative one - the number shown here may have been taken by
   * somebody else in the meantime.
   *
   * It is fetched again when the bill date moves to another financial year,
   * because the series is per financial year.
   */
  useEffect(() => {
    if (!organization || id || derivedNumber || numberChosen || !form.bill_date) return
    let active = true
    void dcApi.nextBillNumber(organization.id, form.bill_date)
      .then(next => { if (active && next) setForm(old => ({ ...old, bill_number: next })) })
      // A failed read leaves the field empty, and the operator can type a
      // number. The database picks one at the save if they do not.
      .catch(() => { /* nothing to show, and nothing to undo */ })
    return () => { active = false }
  }, [organization, id, derivedNumber, numberChosen, form.bill_date])

  /**
   * The workspace's bill-numbering shape (prefix and segment). It wraps the
   * serial of a challan-raised bill: a challan KI/OUT-C/2026-27/0020 is
   * billed as KI/INV/2026-27/0020, not as the bare serial. A failed read
   * simply leaves the default plain form in place.
   */
  useEffect(() => {
    if (!organization) return
    let active = true
    void dcApi.billSettings(organization.id)
      .then(settings => { if (active && settings) setBillSettings({ prefix: settings.prefix, segment: settings.segment_code }) })
      .catch(() => { /* keep the default form */ })
    return () => { active = false }
  }, [organization])

  /**
   * Pre-fills the bill from an outward challan: /bills/new?dc=<id>.
   *
   * Part, quantity, unit and the customer come across. **Rates do not**, and
   * cannot: `dc_items` has no rate and no amount column, because a challan
   * records the movement of material rather than its price. Every rate on the
   * resulting bill is typed by the operator, which is why each line arrives at
   * 0 rather than at a guess.
   *
   * Only the lines that have actually been dispatched are brought over. A line
   * with nothing on the truck is nothing to invoice.
   *
   * The customer DC numbers come across too: they are the numbers of the
   * customer's own challans, taken from the inward lines the material was
   * drawn from, and they are the same numbers the inward and outward challans
   * show. They are shown in the field below and are not typed a second time.
   */
  useEffect(() => {
    const dcId = params.get('dc')
    if (!organization || !dcId || id) return
    // Editing an existing bill, or one opened without a challan: leave it alone.
    if (initial?.items?.length) return
    let active = true
    void Promise.all([
      dcApi.billableLines(organization.id, dcId),
      // Match each line to the product catalog so rate, HSN and GST rate come
      // pre-filled from the product the operator already catalogued.
      db.from('products').select('*').eq('organization_id', organization.id).is('deleted_at', null),
    ]).then(([linesResult, productsResult]) => {
      const lines = linesResult ?? []
      const catalog = (productsResult.data ?? []) as Product[]
      if (!active || lines.length === 0) return
      const first = lines[0]!
      const option: ChallanOption = {
        dc_id: dcId,
        dc_number: first.dc_number,
        dc_date: first.dc_date,
        dc_status: 'issued',
        reference_inward_number: null,
        customer_dc_numbers: first.customer_dc_numbers,
        line_count: lines.length,
        total_dispatched: lines.reduce((sum, line) => sum + Number(line.qty_dispatched), 0),
      }
      setSelectedDcs([option])
      setForm(old => ({
        ...old,
        customer_id: old.customer_id || first.party_id,
        // Same-day so the bill and the delivery agree on their period.
        bill_date: old.bill_date || today(),
        notes: old.notes || 'Thank you for the Business',
        // Only lines the customer has confirmed taking are billable, and the
        // same product twice on the challan is one line with the quantities
        // added, not two lines.
        items: mergeDcLines<DraftItem>(
          [],
          lines.map(line => ({ ...line, dc_id: dcId })),
          catalog,
        ),
      }))
        // Show the bills already linked to this challan so the operator can see
        // what has already been billed before they bill the rest.
        void dcApi.linkedBills(organization.id, dcId)
          .then(bills => { if (active) setLinkedByDc(old => ({ ...old, [dcId]: bills })) })
          .catch(() => { if (active) setLinkedByDc(old => ({ ...old, [dcId]: [] })) })
      })
      .catch(cause => { if (active) setError(`${friendlyError(cause)} The bill was not filled from the challan.`) })
    return () => { active = false }
  }, [organization, params, id, initial])

  /**
   * The outward challans of this customer that can be invoiced.
   *
   * Only finalized challans with something dispatched on them: a draft has not
   * happened yet, and a line with nothing on the truck is nothing to invoice.
   */
  useEffect(() => {
    if (!organization || !form.customer_id) { setChallanOptions([]); return }
    let active = true
    setOptionsLoading(true)
    void dcApi.billableDocuments(organization.id, form.customer_id)
      .then(rows => { if (active) setChallanOptions(rows as ChallanOption[]) })
      // A failed read leaves the list empty. The bill can still be raised by
      // hand, so this is not worth an error on the page.
      .catch(() => { if (active) setChallanOptions([]) })
      .finally(() => { if (active) setOptionsLoading(false) })
    return () => { active = false }
  }, [organization, form.customer_id])

  useEffect(() => {
    if (!organization) return
    let active = true
    const query = customerQuery.trim()
    const timer = window.setTimeout(async () => {
      const request = db.from('customers').select('*').eq('organization_id', organization.id).is('deleted_at', null)
      const { data } = await (query ? request.ilike('name', `%${query.replace(/[\\%_]/g, '\\$&')}%`) : request).order('name').limit(8)
      if (active) setCustomers((data ?? []) as Customer[])
    }, 200)
    return () => { active = false; window.clearTimeout(timer) }
  }, [organization, customerQuery])
  useEffect(() => {
    if (!form.customer_id || !organization) { setSelectedCustomer(null); return }
    let active = true
    void db.from('customers').select('*').eq('id', form.customer_id).eq('organization_id', organization.id).single().then(({ data }) => { if (active) setSelectedCustomer(data as Customer | null) })
    return () => { active = false }
  }, [form.customer_id, organization])
  useEffect(() => {
    if (!organization) return
    let active = true
    void db.from('products').select('*').eq('organization_id', organization.id).is('deleted_at', null).order('name').then(({ data }) => { if (active) setProducts((data ?? []) as Product[]) })
    return () => { active = false }
  }, [organization])
  useEffect(() => {
    if (!productQuery || !organization || productQuery.value.trim().length < 2) { setProductMatches([]); return }
    let active = true
    const timer = window.setTimeout(async () => {
      // Match against the field that was typed in: product code searches codes,
      // product name searches names. This keeps the suggestions relevant to
      // where the operator is typing.
      const q = escapeLike(productQuery.value.trim())
      const column = productQuery.field === 'product_code' ? 'product_code' : 'name'
      const { data } = await db.from('products').select('*').eq('organization_id', organization.id).is('deleted_at', null).ilike(column, `%${q}%`).limit(6)
      if (active) setProductMatches((data ?? []) as Product[])
    }, 200)
    return () => { active = false; window.clearTimeout(timer) }
  }, [productQuery, organization])

  // Close product suggestions when clicking outside the input or the suggestion list.
  useEffect(() => {
    if (!productQuery) return
    function handleClickOutside(e: MouseEvent) {
      const target = e.target as Element | null
      if (!target?.closest('.product-input') && !target?.closest('.product-suggestions')) {
        setProductQuery(null)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [productQuery])
  useEffect(() => {
    if (!id || !organization) return
    let active = true
    void settleAll([
      () => db.from('bills').select('*').eq('id', id).eq('organization_id', organization.id).is('deleted_at', null).single(),
      () => db.from('bill_items').select('*').eq('bill_id', id).eq('organization_id', organization.id).order('line_no'),
    ]).then(([billResult, itemsResult]) => {
      if (!active) return
      // settleAll never rejects, so this callback - and setLoading(false) - runs
      // even when a request failed outright.
      const billQuery = billResult.ok ? billResult.value : null
      const bill = (billQuery?.data ?? null) as Bill | null
      const items = (itemsResult.ok ? itemsResult.value.data ?? [] : []) as BillItem[]
      if (bill) {
        const paid = bill.paid_amount ? Number(bill.paid_amount) : 0
        setAlreadyPaid(paid)
        setForm({ bill_number: bill.bill_number, bill_date: bill.bill_date, customer_id: bill.customer_id, place_of_supply: bill.place_of_supply ?? '', tax_mode: bill.tax_mode, payment_status: bill.payment_status, payment_date: bill.payment_date ?? '', payment_method: bill.payment_method, amount_received: '', notes: bill.notes ?? '', items: items.map(item => ({ product_id: item.product_id, product_name: item.product_name, product_code: item.product_code, hsn_code: item.hsn_code, description: item.description, quantity: String(item.quantity), unit: item.unit, rate: String(item.rate), discount: String(item.discount), gst_rate: String(item.gst_rate), cess_rate: String(item.cess_rate), cess_amount: String(item.cess_amount) })) })
        setVersion(bill.version)
        // Load the non-voided ledger so the operator can see each payment and
        // its date, and so the prefix chip reads the right locked figure.
        void db.rpc('bill_payment_history', { p_bill_id: id }).then(({ data }) => {
          if (!active) return
          const rows = (data ?? []) as Array<{ amount: number; payment_date: string; voided: boolean }>
          setPaymentHistory(rows.filter(r => !r.voided).map(r => ({ date: r.payment_date, amount: Number(r.amount) })))
        })
        // The customer DC number typed by hand, if there is one.
        if (bill.customer_dc_reference) setCustomerDcManual(bill.customer_dc_reference)
      } else {
        // Distinguish "could not be read" from "does not exist", so a dropped
        // connection no longer looks like a deleted record.
        const failure = !billResult.ok ? billResult.error : billQuery?.error ?? null
        setError(failure ? friendlyError(failure) : 'Bill not found or access denied.')
      }
      setLoading(false)
    })
    // The challans this bill already pays for. Read separately: a bill with
    // no linked challan is the ordinary case, so a failed read leaves the
    // section empty rather than raising on the form.
    void dcApi.billsForBill(organization.id, id)
      .then(rows => {
        if (!active) return
        const options: ChallanOption[] = rows.map(row => ({
          dc_id: row.dc_id,
          dc_number: row.dc_number,
          dc_date: row.dc_date,
          dc_status: row.dc_status,
          reference_inward_number: null,
          customer_dc_numbers: row.customer_dc_numbers,
          line_count: row.line_count,
          total_dispatched: row.total_dispatched,
        }))
        setSelectedDcs(options)
        setInitialDcIds(options.map(option => option.dc_id))
        // Load the bills already linked to each challan this bill pays for so
        // the operator can see what has already been billed against them.
        void Promise.all(options.map(option =>
          dcApi.linkedBills(organization.id, option.dc_id)
            .then(bills => ({ dcId: option.dc_id, bills }))
            .catch(() => ({ dcId: option.dc_id, bills: [] as LinkedBill[] })),
        )).then(entries => {
          if (!active) return
          const next: Record<string, LinkedBill[]> = {}
          for (const e of entries) next[e.dcId] = e.bills
          setLinkedByDc(next)
        })
      })
      .catch(() => { if (active) { setSelectedDcs([]); setInitialDcIds([]) } })
    return () => { active = false }
  }, [id, organization])

  function updateItem(index: number, key: keyof BillPayloadItem, value: string) {
    setForm(old => ({ ...old, items: old.items.map((item, i) => i === index ? { ...item, [key]: value, ...(key === 'product_name' ? { product_id: null } : {}) } : item) }))
    if (key === 'product_name') setProductQuery({ index, value, field: 'product_name' })
  }
  function selectProduct(index: number, product: Product) {
    setForm(old => ({ ...old, items: old.items.map((item, i) => i === index ? { ...item, product_id: product.id, product_name: product.name, product_code: product.product_code, hsn_code: product.hsn_code, description: product.description, unit: product.unit, rate: String(product.default_rate), gst_rate: String(product.gst_rate) } : item) }))
    setProductQuery(null)
  }
  /**
   * Adds an outward challan to the bill, or takes it off again.
   *
   * Adding one brings in its dispatched lines at rate 0, and the customer DC
   * numbers it carries are shown in the field below. Taking one off removes
   * the lines it brought in, so what is on the form and what the invoice says
   * stay the same thing.
   */
  async function toggleDc(option: ChallanOption) {
    if (!organization) return
    const selected = selectedDcs.some(dc => dc.dc_id === option.dc_id)
    if (selected) {
      setSelectedDcs(old => old.filter(dc => dc.dc_id !== option.dc_id))
      // A merged line loses only this challan's share; it is removed when it
      // bills nothing else.
      setForm(old => ({ ...old, items: removeDcSource(old.items, option.dc_id) }))
      setLinkedByDc(old => {
        const next = { ...old }
        delete next[option.dc_id]
        return next
      })
      return
    }
    setSelectedDcs(old => [...old, option])
    try {
      const lines = await dcApi.billableLines(organization.id, option.dc_id)
      // Same product code and name (and HSN, unit, GST rate) as a line already
      // on the bill adds its quantity to that line instead of printing the
      // product twice; anything different arrives as its own line.
      setForm(old => ({
        ...old,
        items: mergeDcLines(old.items, lines.map(line => ({ ...line, dc_id: option.dc_id })), products),
      }))
      // Show the bills already linked to this challan.
      const bills = await dcApi.linkedBills(organization.id, option.dc_id)
      setLinkedByDc(old => ({ ...old, [option.dc_id]: bills }))
    } catch (cause) {
      // The challan stays selected, but without its lines: a silent removal
      // would be worse than a half-added challan.
      setError(`${friendlyError(cause)} The lines of challan ${option.dc_number} could not be added.`)
    }
  }

  /**
   * Brings the bill's links to the challans in the form up to date.
   *
   * `dc_link_bills` sets the whole set of bills for a challan, so a challan
   * that is already billed against somebody else's bill is re-sent with that
   * bill still attached. Removing a challan takes this bill off it and leaves
   * the other bills alone.
   *
   * The challans are linked in the order their serials run, so the challan
   * the bill's number names is the first one linked. The database refuses a
   * bill whose number names a challan the bill does not pay for, and a bill
   * covering two challans carries the first one's serial - so the challan
   * that serial names has to be among the links before the other is checked.
   */
  async function syncLinks(billId: string): Promise<string[]> {
    if (!organization) return []
    const ordered = orderBySerial(selectedDcs)
    const wanted = ordered.map(dc => dc.dc_id)
    const failed: string[] = []
    for (const dcId of wanted.filter(value => !initialDcIds.includes(value))) {
      try {
        const attached = await dcApi.linkedBills(organization.id, dcId)
        await dcApi.linkBills(organization.id, dcId, [...attached.map(bill => bill.bill_id), billId])
      } catch { failed.push(dcId) }
    }
    for (const dcId of initialDcIds.filter(value => !wanted.includes(value))) {
      try {
        const attached = await dcApi.linkedBills(organization.id, dcId)
        await dcApi.linkBills(organization.id, dcId, attached.map(bill => bill.bill_id).filter(value => value !== billId))
      } catch { failed.push(dcId) }
    }
    return failed
  }

  async function save(allowDuplicate = false) {
    if (!organization || busy) return
    setError(''); setDuplicates([])
    if (!form.customer_id) { setError('Choose an existing customer or create one.'); return }
    if (!form.bill_date || (id && !form.bill_number.trim())) { setError('Bill number and date are required.'); return }
    if (!form.items.length || form.items.length > 200) { setError('A bill needs 1 to 200 items.'); return }
    for (const [index, item] of form.items.entries()) {
      const parsed = itemSchema.safeParse(item)
      if (!parsed.success) { setError(`Item ${index + 1}: ${parsed.error.issues[0]?.message ?? 'Check the values.'}`); return }
      // Compare against the ROUNDED line value, the way the database does
      // (0009 rounds qty * rate to 2 places before the comparison). Using the raw
      // product rejected saves the server would happily accept.
      if (new Decimal(item.discount || 0).greaterThan(new Decimal(item.quantity || 0).mul(item.rate || 0).toDecimalPlaces(2, Decimal.ROUND_HALF_UP))) { setError(`Item ${index + 1}: discount exceeds line value.`); return }
      if (Number(item.cess_rate || 0) > 0 && Number(item.cess_amount || 0) > 0) { setError(`Item ${index + 1}: use either a cess rate or a fixed cess amount.`); return }
      // A DC-linked line can only bill what is still available: dispatched
      // less already billed, summed across every challan line it bills when
      // the same product came from several challans. The database enforces
      // this per challan line on save; this is the form saying so first.
      if (isDcSourced(item)) {
        const available = totalAvailable(item)
        const qty = Number(item.quantity || 0)
        if (qty > available + 0.0005) {
          setError(`Item ${index + 1}: only ${available} of ${item.product_name} remains to be billed on the linked challan(s).`)
          return
        }
      }
    }
    // A partly paid bill says how much has been received. Without it, "partial"
    // is a word rather than a figure, and everything that depends on the
    // balance - the outstanding report, the dashboard - has nothing to work
    // with. The database refuses the save without it as well; this is the
    // form saying so before the round trip.
    if (form.payment_status === 'partial') {
      if (newPayment > 0) {
        if (!Number.isFinite(newPayment) || newPayment <= 0) { setError('Type how much the customer has paid against this bill.'); return }
        if (alreadyPaid + newPayment >= netTotal) { setError(`That is the whole payable amount (${money(netTotal)}). Set the payment status to paid instead.`); return }
        if (alreadyPaid + newPayment > netTotal) { setError(`That exceeds the payable amount (${money(netTotal)}).`); return }
      }
    }
    setBusy(true)
    try {
      if (file) await validateDocument(file)
      // The number the bill is saved with.
      //
      // A bill raised from a challan carries that challan's serial, and the
      // number cannot be changed. A bill raised by hand carries the number
      // the operator typed, or the next free number in the financial year
      // when they have not typed one. The database makes that choice and
      // checks the number either way, so the number that comes back is the
      // one the bill is saved with.
      //
      // A bill that is being edited keeps the number it was saved with: an
      // invoice that has gone out is not renumbered by an edit.
      let billNumber = form.bill_number.trim()
      if (!id) {
        const wanted = derivedNumber ?? (numberChosen ? billNumber : null)
        const reserved = await dcApi.reserveBillNumber(
          organization.id,
          form.bill_date,
          wanted,
          selectedDcs.map(dc => dc.dc_id),
        )
        if (!reserved) throw new Error('The bill number could not be allocated.')
        billNumber = reserved
        setForm(old => ({ ...old, bill_number: billNumber }))
      }
      const payload: BillPayload = { organization_id: organization.id, customer_id: form.customer_id, bill_number: billNumber, bill_date: form.bill_date, tax_mode: form.tax_mode, place_of_supply: form.place_of_supply.trim() || null, payment_status: form.payment_status, payment_date: form.payment_date || null, payment_method: form.payment_method, amount_received: form.payment_status === 'partial' ? (newPayment > 0 ? alreadyPaid + newPayment : null) : form.payment_status === 'paid' ? netTotal : null, notes: form.notes.trim() || null, items: form.items.map(item => ({ product_id: item.product_id, product_name: item.product_name.trim(), product_code: item.product_code, hsn_code: item.hsn_code, description: item.description, unit: item.unit, quantity: item.quantity, rate: item.rate, discount: item.discount, gst_rate: item.gst_rate, cess_rate: item.cess_rate, cess_amount: item.cess_amount })), ...(ocrJobId ? { ocr_job_id: ocrJobId } : {}), ...(existingAttachment ? { attachments: [existingAttachment] } : {}) }
      // Provenance and verification are established when a bill is created, not by
      // every later correction. Sending them on an update rewrote the source of an
      // OCR or imported bill to "manual", and promoted a needs_review or rejected
      // bill to "verified" in the name of whoever happened to edit it. The RPC
      // preserves both when the key is absent (0009 lines 226-231 and 233-240).
      if (!id) Object.assign(payload, {
        source_type: source,
        verification_status: source === 'ocr' ? 'verified' : 'verified',
      })
      // queryWithRetry refreshes a lapsed token and replays the RPC; both
      // refusals it retries on happen before the statement reaches Postgres,
      // so the write still applies at most once.
      const result = id
        ? await queryWithRetry(() => db.rpc('update_bill', { target_bill_id: id, payload, expected_version: version, allow_duplicate: allowDuplicate }))
        : await queryWithRetry(() => db.rpc('save_bill', { payload, allow_duplicate: allowDuplicate }))
      if (result.error) {
        if (result.error.message.includes('DUPLICATE_BILL')) {
          // Even if the detail payload cannot be parsed the operator still needs a
          // way forward, so a fallback marker is recorded and the override button
          // is rendered. Previously an unparseable body left duplicates empty, the
          // button never appeared, and the bill could not be saved at all.
          let found: DuplicateBill[] = []
          try {
            const detail = JSON.parse(result.error.details || '{}') as { duplicates?: DuplicateBill[] }
            if (Array.isArray(detail.duplicates)) found = detail.duplicates
          } catch { /* details unavailable - fall through to the marker below */ }
          setDuplicates(found.length ? found : [{ bill_id: '', bill_number: 'a similar bill' }])
          setError('A likely duplicate was found. Review it before choosing Save anyway.')
          return
        }
        throw result.error
      }
      const saved = (result.data as { bill: Bill }).bill
      // After the bill is saved two independent records are still to be made:
      // the document-level links to the challans it pays for, and the
      // line-level billing (how much of each challan line this bill consumes).
      // Neither depends on the other, so a failure in one must not skip the
      // other. The bill itself is already saved either way, and problems are
      // collected and reported together rather than aborting the flow.
      const problems: string[] = []
      // Line-level billing. On a create every challan-sourced line is new. On
      // an edit only lines from challans added in this session are new - lines
      // from challans the bill already paid for were billed when the bill was
      // created, and re-billing them would double-count availability.
      const newDcSet = new Set(
        id
          ? selectedDcs.map(dc => dc.dc_id).filter(dcId => !initialDcIds.includes(dcId))
          : selectedDcs.map(dc => dc.dc_id),
      )
      const dcLineLinks: { bill_line_no: number; dc_item_id: string; qty_billed: number }[] = []
      form.items.forEach((item, index) => {
        // A merged line bills several challan lines: its quantity is filled
        // across them in order, so each challan's own billed quantity stays
        // within what it dispatched. Sources from challans added in this
        // session only - see `newDcSet` above.
        const sources = (item.sources ?? []).filter(source => newDcSet.has(source.dc_id))
        if (sources.length === 0) return
        const allocated = allocateQuantity({ ...item, sources }, Number(item.quantity || 0))
        if (!allocated) {
          problems.push(`the quantity of item ${index + 1} (${item.quantity}) does not fit what the linked challans have left to bill`)
          return
        }
        for (const share of allocated) {
          dcLineLinks.push({
            bill_line_no: index + 1,
            dc_item_id: share.dc_item_id,
            qty_billed: share.qty,
          })
        }
      })
      if (dcLineLinks.length > 0) {
        try {
          await dcApi.billDcLines(organization.id, { bill_id: saved.id, lines: dcLineLinks })
        } catch (cause) {
          problems.push(`the challan line billing could not be recorded (${friendlyError(cause)})`)
        }
      }
      // Document-level links. The bill is already saved by this point, so a
      // failure here leaves a real bill with a missing link - reported rather
      // than swallowed, and still navigable.
      const failedLinks = await syncLinks(saved.id)
      if (failedLinks.length) {
        const names = selectedDcs.filter(dc => failedLinks.includes(dc.dc_id)).map(dc => dc.dc_number).join(', ')
        problems.push(`it could not be linked to challan ${names}`)
      }
      if (problems.length) {
        setError(`Bill ${saved.bill_number} was saved, but ${problems.join('; ')}. Open the challan and attach the bill there.`)
        navigate(`/bills/${saved.id}`)
        return
      }
      // The customer DC number typed by hand. A bill raised from a challan
      // takes the number from that challan, so nothing is written here unless
      // the operator typed one.
      if (customerDcManual !== null) {
        const written = await dcApi.setBillReferences(organization.id, saved.id, customerDcManual.trim() || null).then(() => true).catch(() => false)
        if (!written) {
          setError(`Bill ${saved.bill_number} was saved, but the customer DC number could not be written. Open the bill and try again.`)
          navigate(`/bills/${saved.id}`)
          return
        }
      }
      if (file) {
        try {
          const attachment = await uploadDocument(organization.id, file)
          const { error: attachError } = await db.from('bill_attachments').insert({
            organization_id: organization.id,
            bill_id: saved.id,
            file_path: attachment.object_path,
            file_name: file.name.slice(0, 255),
            mime_type: attachment.content_type,
            size_bytes: attachment.size_bytes,
          })
          if (attachError) throw attachError
        } catch {
          // Navigate even on failure. Staying on /bills/new with the form still
          // filled left "Save" live, and a second click created a second bill.
          setError(`Bill ${saved.bill_number} was saved, but the document could not be attached. Open the bill and retry the upload.`)
          navigate(`/bills/${saved.id}`)
          return
        }
      }
      navigate(`/bills/${saved.id}`)
    } catch (cause) { setError(friendlyError(cause)) } finally { setBusy(false) }
  }
  if (loading) return <Loading label="Loading bill..." />
  if (organization?.role === 'viewer') return <EmptyState title="Read-only access" description="You cannot change bills with this role." />
  return <><BackLink fallback={source === 'ocr' ? '/scan' : '/bills'} dirty={dirty} /><PageTitle eyebrow={source === 'ocr' ? 'OCR REVIEW' : 'BILL ENTRY'} title={id ? 'Edit bill' : source === 'ocr' ? 'Verify extracted bill' : 'New bill'} description={id ? 'Saving checks for edits made by another user.' : 'Enter historical bills accurately; missing GSTIN is allowed.'} /><div className="editor-layout"><div className="editor-main">
    <Card className="section-card"><div className="section-heading"><span className="section-number">01</span><div><h2>Customer</h2><p>Link this bill to an existing customer.</p></div></div><div className="field"><span>Search customers</span><input aria-label="Find customer" placeholder="Type company name..." value={customerQuery} onChange={e => setCustomerQuery(e.target.value)} /></div>{selectedCustomer && <div className="selected-entity"><strong>{selectedCustomer.name}</strong><small>{selectedCustomer.gstin || 'GSTIN needs verification'}</small><Button variant="ghost" onClick={() => setForm(old => ({ ...old, customer_id: '' }))}>Change</Button></div>}{selectedCustomer && (selectedCustomer.advance_balance ?? 0) > 0 && <p className="muted advance-note">This customer has an advance on account of <strong>{money(selectedCustomer.advance_balance ?? 0)}</strong> from a previous payment. It has not been applied to this bill; record it against the bill separately if it should offset the amount owed.</p>}{!selectedCustomer && <div className="choices">{customers.map(customer => <button key={customer.id} type="button" onClick={() => { setForm(old => ({ ...old, customer_id: customer.id })); setCustomerQuery('') }}><strong>{customer.name}</strong><small>{customer.gstin || 'No GSTIN'}</small></button>)}</div>}<Button variant="secondary" type="button" onClick={() => setCreatingCustomer(true)}><Plus size={15} /> Create new customer</Button></Card>
    <Card className="section-card"><div className="section-heading"><span className="section-number">02</span><div><h2>Bill details</h2><p>Financial year is derived from the bill date.</p></div></div><div className="form-grid"><Field label="Bill number" required maxLength={64} readOnly={Boolean(derivedNumber)} hint={numberHint} value={shownNumber} onChange={e => { setNumberChosen(true); setForm(old => ({ ...old, bill_number: e.target.value })) }} /><DateField label="Bill date" required value={form.bill_date} onChange={v => setForm(old => ({ ...old, bill_date: v }))} /><Field label="Financial year" value={financialYear(form.bill_date)} readOnly /><Field label="Place of supply" value={form.place_of_supply} onChange={e => setForm(old => ({ ...old, place_of_supply: e.target.value }))} /><SelectField label="Tax type" value={form.tax_mode} onChange={e => setForm(old => ({ ...old, tax_mode: e.target.value as 'intra' | 'inter' }))}><option value="intra">Within state · CGST + SGST</option><option value="inter">Other state · IGST</option></SelectField><SelectField label="Payment status" value={form.payment_status} onChange={e => setForm(old => ({ ...old, payment_status: e.target.value as Bill['payment_status'], ...(e.target.value === 'unpaid' ? { payment_date: '', payment_method: null, amount_received: '' } : {}) }))}><option value="unpaid">Unpaid</option><option value="partial">Partially paid</option><option value="paid">Paid</option></SelectField>{form.payment_status !== 'unpaid' && <><DateField label="Payment date" value={form.payment_date} onChange={v => setForm(old => ({ ...old, payment_date: v }))} /><SelectField label="Payment method" value={form.payment_method || ''} onChange={e => setForm(old => ({ ...old, payment_method: (e.target.value || null) as Bill['payment_method'] }))}><option value="">Not recorded</option><option value="cash">Cash</option><option value="upi">UPI</option><option value="card">Card</option><option value="bank_transfer">Bank transfer</option><option value="cheque">Cheque</option><option value="other">Other</option></SelectField>{form.payment_status === 'partial' ? (
  <div className="field">
    <span>Amount received (new payment)</span>
    {alreadyPaid > 0 && (
      <div className="paid-prefix">
        <span className="paid-prefix-label">Already paid: {money(alreadyPaid)}</span>
        {paymentHistory.length > 0 && (
          <ul className="paid-history">
            {paymentHistory.map((p, i) => (
              <li key={i}><span className="muted">{displayDate(p.date)}</span> · {money(p.amount)}</li>
            ))}
          </ul>
        )}
        <span className="paid-prefix-plus">+ new payment</span>
      </div>
    )}
    <div className="field-input">
      <input type="number" min="0.01" step="0.01" value={form.amount_received} onChange={e => setForm(old => ({ ...old, amount_received: e.target.value }))} placeholder="0.00" />
    </div>
    <small className="field-hint">
      {alreadyPaid > 0
        ? `This new payment is added on top of the ${money(alreadyPaid)} already received. Total paid will be ${money(alreadyPaid + newPayment)}. Remaining: ${money(Math.max(0, preview.total - alreadyPaid - newPayment))}.`
        : 'How much the customer has paid against this bill so far.'}
    </small>
  </div>
) : <Field label="Amount received" type="number" value={String(received)} readOnly hint="The whole bill is paid." />}<Field label="Remaining" type="number" value={String(remaining)} readOnly hint={form.payment_status === 'paid' ? 'Nothing is owed on this bill.' : 'What the customer still has to pay.'} /></>}</div></Card>
    <Card className="section-card"><div className="section-heading"><span className="section-number">03</span><div><h2>Delivery challans</h2><p>The outward challans this bill pays for, and the customer's own challan numbers.</p></div></div>
      <div className="field"><span>Customer DC number</span><input aria-label="Customer DC number" placeholder="e.g. 500, 503" maxLength={64} value={customerDcNumbers} onChange={e => setCustomerDcManual(e.target.value)} /><small>Your customer's own challan numbers. They are filled in from the challans below; type or change them yourself for a bill raised by hand.</small></div>
      {selectedDcs.length > 0 && (
        <>
          <div className="selected-entity"><strong>{selectedDcs.map(dc => dc.dc_number).join(', ')}</strong><small>{selectedDcs.length === 1 ? '1 challan' : `${selectedDcs.length} challans`} linked to this bill</small><Button variant="ghost" onClick={() => { setSelectedDcs([]); setLinkedByDc({}); setForm(old => ({ ...old, items: old.items.filter(item => !isDcSourced(item)) })) }}>Clear</Button></div>
          {selectedDcs.map(dc => {
            const bills = linkedByDc[dc.dc_id] ?? null
            return (
              <div key={dc.dc_id} className="linked-bills">
                {bills === null ? (
                  <small className="muted">{dc.dc_number}: loading linked bills…</small>
                ) : bills.length === 0 ? (
                  <small className="muted">{dc.dc_number}: no bill is linked to this challan yet.</small>
                ) : (
                  <>
                    <small className="muted"><strong>{dc.dc_number}</strong> · {bills.length} bill{bills.length === 1 ? '' : 's'} already linked:</small>
                    <ul className="plain-list">
                      {bills.map(bill => (
                        <li key={bill.bill_id}>
                          <Link to={`/bills/${bill.bill_id}`}>{bill.bill_number}</Link>
                          <span className="muted"> · {displayDate(bill.bill_date)} · {bill.payment_status} · ₹{Number(bill.grand_total).toFixed(2)}</span>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            )
          })}
        </>
      )}
      {form.customer_id ? (
        optionsLoading ? <Loading label="Loading challans..." /> : challanOptions.length === 0 ? (
          <p className="muted">No outward challan of this customer has anything dispatched on it yet. You can still raise the bill by hand and type the customer DC number above.</p>
        ) : (
          <div className="choices">{filteredChallanOptions.map(option => {
            const on = selectedDcs.some(dc => dc.dc_id === option.dc_id)
            return (
              <button key={option.dc_id} type="button" aria-pressed={on} onClick={() => void toggleDc(option)}>
                <strong>{option.dc_number}{on ? ' — linked' : ''}</strong>
                <small>
                  {displayDate(option.dc_date)} · {option.total_dispatched} dispatched
                  {(option.customer_dc_numbers ?? []).length ? ` · customer ${(option.customer_dc_numbers ?? []).join(', ')}` : ''}
                  {option.reference_inward_number ? ` · answers ${option.reference_inward_number}` : ''}
                </small>
              </button>
            )
          })}</div>
        )
      ) : (
        <p className="muted">Choose a customer first, and the challans that can be invoiced appear here.</p>
      )}
    </Card>
    <Card className="section-card"><div className="section-heading"><span className="section-number">04</span><div><h2>Line items</h2><p>Product defaults are editable to preserve historical values.</p></div></div>{selectedDcs.length > 0 && (
      <p className="success-box">
        Filled from {selectedDcs.length === 1 ? 'outward challan' : 'outward challans'} <strong>{selectedDcs.map(dc => dc.dc_number).join(', ')}</strong>. Quantities and parts came from the
        challan; <strong>every rate is yours to enter</strong> &mdash; a delivery challan records what
        moved, not what it cost. The same product on two challans is added into one line.
        Edit any line, or remove one you are not billing.
      </p>
    )}{form.items.map((item, index) => <div className="item-row" key={index}><div className="item-header"><div><strong>Item {index + 1}</strong>{isDcSourced(item) && <small className="muted"> · from {sourceLabel(item, selectedDcs)}{(item.sources?.some(s => s.qty_billed > 0)) ? ` · ${item.sources!.reduce((sum, s) => sum + s.qty_billed, 0)} already billed` : ''} · {totalAvailable(item)} left to bill on the linked challan{item.sources!.length > 1 ? 's' : ''}</small>}</div><Button variant="ghost" aria-label={`Remove item ${index + 1}`} disabled={form.items.length <= 1} onClick={() => setForm(old => ({ ...old, items: old.items.filter((_, i) => i !== index) }))}><Trash2 size={16} /></Button></div><div className="form-grid item-fields"><div className="product-input"><div className="product-field-wrap"><Field label="Product code" value={item.product_code ?? ''} onChange={e => { updateItem(index, 'product_code', e.target.value); setProductQuery({ index, value: e.target.value, field: 'product_code' }) }} />{productQuery?.index === index && productQuery.field === 'product_code' && productQuery.value.trim().length >= 2 && <div className="product-suggestions">{productMatches.map(p => <button key={p.id} type="button" onClick={() => selectProduct(index, p)}><strong>{p.product_code || p.name}</strong>{p.product_code && <small>{p.name}</small>}</button>)} {organization?.role !== 'viewer' && !isExactProductMatch(productQuery.value, productMatches) && <button type="button" className="product-create-new" onClick={() => setCreateFor({ index, value: productQuery.value.trim() })}>Create "{productQuery.value.trim()}" <small>add to catalog</small></button>}</div>}</div><div className="product-field-wrap"><Field label="Product name" required value={item.product_name} onChange={e => updateItem(index, 'product_name', e.target.value)} />{productQuery?.index === index && productQuery.field === 'product_name' && productQuery.value.trim().length >= 2 && <div className="product-suggestions">{productMatches.map(p => <button key={p.id} type="button" onClick={() => selectProduct(index, p)}><strong>{p.product_code || p.name}</strong>{p.product_code && <small>{p.name}</small>}</button>)}{organization?.role !== 'viewer' && !isExactProductMatch(productQuery.value, productMatches) && <button type="button" className="product-create-new" onClick={() => setCreateFor({ index, value: productQuery.value.trim() })}>Create "{productQuery.value.trim()}" <small>add to catalog</small></button>}</div>}</div></div><Field label="HSN" value={item.hsn_code || ''} onChange={e => updateItem(index, 'hsn_code', e.target.value)} /><Field label="Qty" type="number" required min="0.001" step="0.001" max={isDcSourced(item) ? totalAvailable(item) : undefined} value={item.quantity} onChange={e => updateItem(index, 'quantity', e.target.value)} /><Field label="Unit" value={item.unit} onChange={e => updateItem(index, 'unit', e.target.value)} /><Field label="Rate (₹)" type="number" required min="0" step="0.0001" value={item.rate} onChange={e => updateItem(index, 'rate', e.target.value)} /><Field label="Discount (₹)" type="number" min="0" step="0.01" value={item.discount} onChange={e => updateItem(index, 'discount', e.target.value)} /><Field label="GST (%)" type="number" min="0" max="100" step="0.01" value={item.gst_rate} onChange={e => updateItem(index, 'gst_rate', e.target.value)} /><Field label="Cess rate (%)" type="number" min="0" max="1000" step="0.01" value={item.cess_rate ?? '0'} onChange={e => updateItem(index, 'cess_rate', e.target.value)} /><Field label="Fixed cess (₹)" type="number" min="0" step="0.01" value={item.cess_amount ?? '0'} onChange={e => updateItem(index, 'cess_amount', e.target.value)} /></div></div>)}<Button variant="secondary" onClick={() => setForm(old => ({ ...old, items: [...old.items, itemEmpty()] }))} disabled={form.items.length >= 200}><Plus size={16} /> Add item</Button></Card>
    <Card className="section-card"><div className="section-heading"><span className="section-number">05</span><div><h2>Original & notes</h2><p>Keep the physical source for future reference.</p></div></div><DocumentPicker file={file} disabled={busy} onFile={selected => { setFile(selected); setFileError('') }} onRemove={() => { setFile(null); setFileError('') }} onError={setFileError} hint="Photograph the paper bill or drop a PDF · Max 10 MB" />{fileError && <p role="alert" className="error-box top-gap">{fileError}</p>}<TextArea label="Notes" rows={3} value={form.notes} onChange={e => setForm(old => ({ ...old, notes: e.target.value }))} /></Card>
  </div><aside className="editor-aside"><Card className="summary-card"><div className="eyebrow">LIVE CALCULATION</div><h2>Bill summary</h2><dl><div><dt>Subtotal</dt><dd>{rupeeDisplay(preview.subtotal)}</dd></div><div><dt>Discount</dt><dd>−{rupeeDisplay(preview.discount)}</dd></div><div><dt>Taxable amount</dt><dd>{rupeeDisplay(preview.taxable)}</dd></div>{form.tax_mode === 'intra' ? <><div><dt>CGST</dt><dd>{rupeeDisplay(preview.cgst)}</dd></div><div><dt>SGST</dt><dd>{rupeeDisplay(preview.sgst)}</dd></div></> : <div><dt>IGST</dt><dd>{rupeeDisplay(preview.igst)}</dd></div>}{preview.cess > 0 && <div><dt>Cess</dt><dd>{rupeeDisplay(preview.cess)}</dd></div>}<div className="summary-total"><dt>Grand total</dt><dd>{rupeeDisplay(preview.total)}</dd></div></dl><p className="muted">Final totals are recalculated in the database on save.</p>{error && <div role="alert" className="error-box">{error}{duplicates.map(d => <div key={d.bill_id}><Link to={`/bills/${d.bill_id}`} target="_blank" rel="noopener noreferrer">View existing {d.bill_number} ↗</Link></div>)}</div>}<Button className="full-button" disabled={busy} onClick={() => void save()}>{busy ? 'Saving...' : id ? 'Save changes' : source === 'ocr' ? 'Confirm & save' : 'Save bill'}</Button>{duplicates.length > 0 && <Button className="full-button top-gap" variant="secondary" disabled={busy} onClick={() => { if (window.confirm('Save this bill even though a possible duplicate exists?')) void save(true) }}>Save anyway</Button>}</Card></aside></div><Card className="section-card no-print"><div className="section-heading"><span className="section-number">06</span><div><h2>Bill preview</h2><p>Exactly how the invoice will look, updated as you type. Final totals are recalculated in the database on save.</p></div><Button variant="secondary" onClick={() => setShowPreview(v => !v)} aria-expanded={showPreview}><Eye size={15} /> {showPreview ? 'Hide preview' : 'Show preview'}</Button></div>{showPreview && (previewDraft ? <div className="bill-preview-wrap"><BillPaper bill={previewDraft.bill} items={previewDraft.items} company={{ name: organization?.name ?? 'Organization', gstin: organization?.gstin ?? null, address: organization?.address ?? null, phone: organization?.phone ?? null, email: organization?.email ?? null, bank_name: organization?.bank_name ?? null, bank_account_name: organization?.bank_account_name ?? null, bank_account_number: organization?.bank_account_number ?? null, bank_ifsc: organization?.bank_ifsc ?? null, bank_branch: organization?.bank_branch ?? null }} references={previewDraft.references} paymentTerms={billPaymentTerms(selectedCustomer?.payment_term_days, organization?.payment_term_days)} payments={previewDraft.payments} /></div> : <p className="muted">Choose a customer first and the bill preview will appear here.</p>)}</Card>{creatingCustomer && <CustomerForm onClose={() => setCreatingCustomer(false)} onSaved={customer => { setForm(old => ({ ...old, customer_id: customer.id })); setCreatingCustomer(false) }} />}{createFor && organization && <QuickCreateProduct initialName={createFor.value} initialCode={createFor.value} organizationId={organization.id} onClose={() => setCreateFor(null)} onCreated={product => { selectProduct(createFor.index, product); setCreateFor(null) }} />}</>
}
