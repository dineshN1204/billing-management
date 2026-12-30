import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { Link2, Save, Send } from 'lucide-react'
import { BackLink, Button, Card, DateField, Field, Loading, PageTitle, SelectField, TextArea } from '../components/ui'
import { DcItemEditor } from '../components/DcItemEditor'
import { DcPaper } from '../components/DcPaper'
import { DcPartyPicker } from '../components/DcPartyPicker'
import { QuickCreateProduct } from '../components/QuickCreateProduct'
import { useAuth } from '../lib/auth'
import { dcApi, loadDcBundle, optionValue } from '../lib/dc-api'
import { DC_TYPE_DESCRIPTION, DC_TYPE_LABEL, draftFromItem, emptyItem, type DcBundle, type DcDocument, type DcInwardLine, type DcItem, type DcItemDraft, type DcType } from '../lib/dc-types'
import { displayDate, explainError, financialYear, today } from '../lib/format'
import { firstLineWithoutQuantity, parseQty, qty } from '../lib/dc-quantities'
import { db } from '../lib/db'
import { settle } from '../lib/async'
import { escapeLike } from '../lib/product-search'
import type { Customer, Product } from '../lib/types'

type Party = Pick<Customer, 'id' | 'name' | 'gstin' | 'party_type'>

type Form = {
  dc_date: string
  /** The challan number. Empty on a new form until the peek fills it in, and
   *  then editable so an older challan's number can be recorded. */
  dc_number: string
  party_id: string
  purpose: string
  receipt_type: string
  movement_type: string
  delivery_purpose: string
  external_dc_number: string
  external_dc_date: string
  external_notes: string
  purchase_order_no: string
  customer_order_reference: string
  delivery_schedule_reference: string
  mode_of_transport: string
  transporter_name: string
  vehicle_number: string
  driver_name: string
  driver_contact: string
  lr_number: string
  docket_number: string
  eway_bill_number: string
  package_count: string
  expected_arrival_at: string
  remarks: string
  prepared_by: string
  authorized_by: string
  /** Name of the party who received the material, printed as "Received from" on the challan. */
  received_from: string
  /**
   * The inward challan this one answers.
   *
   * It is not typed by hand: it is set when the outward challan is opened from
   * an inward one, and it is what makes the outward challan take the same
   * serial as the inward (migration 0035). Kept in the form so that saving a
   * draft cannot quietly detach the two documents from each other.
   */
  reference_inward_dc_id: string
}

const blank = (): Form => ({
  dc_date: today(),
  dc_number: '',
  party_id: '',
  purpose: '',
  receipt_type: '',
  movement_type: '',
  delivery_purpose: '',
  external_dc_number: '',
  external_dc_date: '',
  external_notes: '',
  purchase_order_no: '',
  customer_order_reference: '',
  delivery_schedule_reference: '',
  mode_of_transport: '',
  transporter_name: '',
  vehicle_number: '',
  driver_name: '',
  driver_contact: '',
  lr_number: '',
  docket_number: '',
  eway_bill_number: '',
  package_count: '',
  expected_arrival_at: '',
  remarks: '',
  prepared_by: '',
  authorized_by: '',
  received_from: '',
  reference_inward_dc_id: '',
})

/** Which party types make sense for each document type. */
const PARTY_TYPES: Record<DcType, string[]> = {
  inward: ['customer', 'supplier', 'vendor', 'other'],
  outward_customer: ['customer'],
  material_return: ['customer', 'supplier', 'vendor', 'other'],
}

export function DcForm({ dcType }: { dcType: DcType }) {
  const { id } = useParams()
  const [params] = useSearchParams()
  const { organization } = useAuth()
  const navigate = useNavigate()

  const [form, setForm] = useState<Form>(blank)
  const [party, setParty] = useState<Party | null>(null)
  const [items, setItems] = useState<DcItemDraft[]>([emptyItem()])
  const [options, setOptions] = useState<Record<string, string[]>>({})
  const [productMatches, setProductMatches] = useState<Record<string, Product[]>>({})
  // Which line asked to create a new product from a typed part number.
  const [quickCreate, setQuickCreate] = useState<{ index: number; term: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(Boolean(id))
  const [error, setError] = useState('')
  // Row version of the challan being edited, sent back as expected_version so a
  // concurrent edit is refused instead of silently overwritten.
  const [version, setVersion] = useState<number | null>(null)
  // Whether the operator typed the DC number themselves (to record an older
  // challan, say) rather than letting the peek fill it in. Once true, a later
  // peek never overwrites the choice.
  const [numberChosen, setNumberChosen] = useState(false)
  // Which line's quantity the form refused, plus a nonce so pressing Save again
  // on the same line still re-runs the focus effect inside the line editor.
  const [qtyIssue, setQtyIssue] = useState<{ index: number; seq: number } | null>(null)
  // The inward lines of this customer that still have material to give, for the
  // outward challan to be built from. Only loaded once a customer is chosen,
  // because it is scoped to them.
  const [inwardLines, setInwardLines] = useState<DcInwardLine[]>([])
  const [sourceQuery, setSourceQuery] = useState('')
  const [sourcesLoading, setSourcesLoading] = useState(false)
  // Off by default. A line still awaiting inspection is legitimate material and
  // the operator may well want it on the challan now; the filter is a way to
  // narrow the list to what is finished, not a gate on what can be chosen.
  const [readyOnly, setReadyOnly] = useState(false)
  // The number of the inward challan this outward challan answers, shown so the
  // operator can see the link before the number is issued on the first save.
  const [referenceInwardNumber, setReferenceInwardNumber] = useState('')
  // True when the lines come from more than one inward challan, which means
  // there is no single inward to answer and the outward number stands alone.
  const [mixedSources, setMixedSources] = useState(false)
  const searchTimer = useRef(0)
  const sourceTimer = useRef(0)
  // Reference outward DC: a number typed by the operator. When it names an
  // existing outward DC, that DC's remaining lines (declared − dispatched −
  // rejected) are pre-filled into the material details so a fresh outward DC
  // can be raised for what is still left to send.
  const [refOutwardDc, setRefOutwardDc] = useState('')
  const [refOutwardMatches, setRefOutwardMatches] = useState<Array<{
    dc_id: string; dc_number: string; dc_date: string; party_name: string
  }>>([])
  const [refOutwardLoading, setRefOutwardLoading] = useState(false)
  const [refOutwardError, setRefOutwardError] = useState('')
  const refOutwardTimer = useRef(0)
  // Guards a ref-outward search so a slow response cannot overwrite a newer one.
  const refOutwardToken = useRef(0)
  // True when the referenced outward DC was found but every line is fully
  // dispatched/rejected, so nothing is left to pre-fill.
  const [refOutwardNoRemaining, setRefOutwardNoRemaining] = useState(false)

  const title = DC_TYPE_LABEL[dcType]
  const listPath = dcType === 'inward' ? '/dc/inward' : '/dc/outward'

  // Snapshot of the values as loaded, so Back can ask before discarding work.
  // The dc number the peek suggested is left out until the operator types
  // their own (numberChosen), so the suggestion alone never counts as a change.
  const snapshotRef = useRef<string | null>(null)
  const snapshotOf = useCallback((f: Form, its: DcItemDraft[]) => JSON.stringify({ form: numberChosen ? f : { ...f, dc_number: '' }, items: its }), [numberChosen])
  useEffect(() => { if (!loading && snapshotRef.current === null) snapshotRef.current = snapshotOf(form, items) }, [loading, form, items, snapshotOf])
  const dirty = snapshotRef.current !== null && snapshotOf(form, items) !== snapshotRef.current

  // Seed option lists once, then load them for the pickers.
  useEffect(() => {
    if (!organization) return
    let active = true
    void (async () => {
      try {
        await dcApi.bootstrapOptions()
        const rows = await dcApi.options(organization.id)
        if (!active) return
        const grouped: Record<string, string[]> = {}
        for (const row of rows) (grouped[row.option_group] ??= []).push(row.option_value)
        setOptions(grouped)
      } catch (cause) {
        if (active) setError(explainError(cause, 'Could not load DC options.'))
      }
    })()
    return () => { active = false }
  }, [organization])


  useEffect(() => {
    if (!organization) return
    const preset = params.get('party')
    if (preset) {
      // The error was discarded here, so a stale or wrong ?party= link left the
      // picker silently empty with no explanation.
      void settle(() => db.from('customers').select('id,name,gstin,party_type').eq('id', preset)
        .eq('organization_id', organization.id).single()).then(result => {
          if (!result.ok) { setError(explainError(result.error, 'Could not open the requested party.')); return }
          if (result.value.error) { setError(explainError(result.value.error, 'Could not open the requested party.')); return }
          if (result.value.data) { setParty(result.value.data as Party); setForm(f => ({ ...f, party_id: preset })) }
          else setError('That party could not be found. Choose one from the list.')
        })
    }
  }, [organization, params])

  /**
   * Opened from an inward challan: /dc/outward/new?fromInward=<id>.
   *
   * This is the job-work flow in one click. The customer is taken from the
   * inward challan, every line that still has material on it is brought over
   * with the customer's own challan numbers attached, and the inward challan
   * is named as the reference - which is what makes the outward challan take
   * the same serial (migration 0035).
   *
   * The lines are added at their available quantity. The database still caps
   * the dispatch at what is left of each inward line, so a number typed here
   * can never move more than the customer actually sent.
   */
  useEffect(() => {
    const fromInward = params.get('fromInward')
    if (!organization || !fromInward || id || dcType !== 'outward_customer') return
    let active = true
    void (async () => {
      const head = await settle(() => loadDcBundle(fromInward, organization.id))
      if (!active) return
      if (!head.ok) { setError(explainError(head.error, 'Could not open the inward challan.')); return }
      const inward = head.value.bundle?.document
      if (!inward) { setError('That inward challan could not be found.'); return }
      setParty({ id: inward.party_id, name: inward.party_name, gstin: inward.party_gstin, party_type: inward.party_type })
      setForm(old => ({ ...old, party_id: inward.party_id, reference_inward_dc_id: inward.id }))
      setReferenceInwardNumber(inward.dc_number)
      // Load all lines directly from the inward challan's items, regardless of
      // available quantity. `dc_inward_lines` filters to lines with available
      // quantity > 0, but this workflow bypasses that restriction — the database
      // will enforce balance checks when the outward DC is saved.
      const bundleItems = head.value.bundle?.items ?? []
      if (bundleItems.length) {
        setItems([])
        for (const item of bundleItems) {
          if (!active) return
          addFromInwardItem(item)
        }
      } else {
        setItems([])
      }
    })()
    return () => { active = false }
  }, [organization, params, id, dcType])

  /**
   * Opened from an outward challan: /dc/outward/new?fromOutward=<id>.
   *
   * Creates a continuation outward for what is still left to send: every line
   * with remaining quantity (declared − dispatched − rejected) is pre-filled at
   * its remaining quantity, and the challan takes the next number in the shared
   * inward/outward sequence (0140 after 0139) rather than mirroring the inward
   * serial with a -2 suffix. Lines keep their source_inward_item_id so the new
   * challan still draws from - and answers - the same inward challan.
   */
  useEffect(() => {
    const fromOutward = params.get('fromOutward')
    if (!organization || !fromOutward || id || dcType !== 'outward_customer') return
    let active = true
    void (async () => {
      const head = await settle(() => loadDcBundle(fromOutward, organization.id))
      if (!active) return
      if (!head.ok) { setError(explainError(head.error, 'Could not open the outward challan.')); return }
      const outward = head.value.bundle?.document
      if (!outward) { setError('That outward challan could not be found.'); return }
      const bundle = head.value.bundle
      setParty({ id: outward.party_id, name: outward.party_name, gstin: outward.party_gstin, party_type: outward.party_type })
      setForm(old => ({ ...old, party_id: outward.party_id }))
      if (bundle) {
        const drafts = bundle.items
          .map(item => {
            const remaining = Math.max(0, item.declared_qty - (item.qty_dispatched ?? 0) - (item.rejected_qty ?? 0))
            return { item, remaining }
          })
          .filter(line => line.remaining > 0)
          .map(line => {
            const item = line.item
            const draft = emptyItem()
            return {
              ...draft,
              part_number: item.part_number,
              customer_part_number: item.customer_part_number ?? '',
              customer_dc_number: item.customer_dc_number ?? item.source_inward_customer_dc_number ?? '',
              drawing_number: item.drawing_number ?? '',
              drawing_revision: item.drawing_revision ?? '',
              description: item.description ?? item.part_number,
              batch_lot_no: item.batch_lot_no ?? '',
              heat_no: item.heat_no ?? '',
              material_grade: item.material_grade ?? '',
              unit: item.unit,
              supply_source: item.supply_source,
              ordered_qty: item.ordered_qty != null ? String(item.ordered_qty) : '',
              processing_operation: item.processing_operation ?? '',
              material_owner_id: item.material_owner_id ?? '',
              item_remarks: item.item_remarks ?? '',
              declared_qty: String(line.remaining),
              qty: '',
              source_inward_item_id: item.source_inward_item_id,
              rejected_qty: '0',
              rejection_reason: '',
              rejection_reason_other: '',
            }
          })
        if (drafts.length) {
          setItems(old => {
            const first = old[0]
            const fresh = old.length === 1 && first != null && first.part_number.trim() === '' && first.declared_qty.trim() === '' && !first.source_inward_item_id
            if (fresh) return drafts
            return [...old, ...drafts]
          })
        }
      }
    })()
    return () => { active = false }
  }, [organization, params, id, dcType])

  /**
   * The DC number the form offers on a new challan: the next free number for
   * the document type, or the mirrored serial when an outward challan answers
   * one inward challan. It is a peek — it does not take the number — so the
   * field is a suggestion, and the number the save actually uses is the one
   * the database picks (the typed number included). Typing over the suggestion
   * records an older challan; a later peek never overwrites that choice.
   */
  useEffect(() => {
    if (!organization || id) return
    let active = true
    void settle(() => dcApi.nextDcNumber(organization.id, dcType, form.dc_date, form.reference_inward_dc_id || null))
      .then(result => {
        if (!active || !result.ok) return
        const next = result.value
        if (!next) return
        setForm(old => {
          if (form.reference_inward_dc_id) {
            // Mirrored number: the inward challan's serial is offered as a
            // suggestion. The field is editable so the operator can correct it;
            // once the user types or the field already has a value, it is left
            // alone (same rule as a standalone outward challan).
            if (numberChosen || old.dc_number.trim() !== '') return old
            return { ...old, dc_number: next }
          }
          if (numberChosen || old.dc_number.trim() !== '') return old
          return { ...old, dc_number: next }
        })
      })
    return () => { active = false }
  }, [organization, id, dcType, form.dc_date, form.reference_inward_dc_id, numberChosen])

  useEffect(() => {
    if (!id || !organization) return
    let active = true
    setLoading(true)
    setError('')
    void (async () => {
      // settle(), not a bare await: a rejected read used to skip setLoading(false)
      // entirely and leave this form spinning until the page was refreshed.
      const head = await settle(() => db.from('dc_documents').select('*').eq('id', id).eq('organization_id', organization.id).single())
      if (!active) return
      if (!head.ok) { setError(explainError(head.error, 'Could not load the challan.')); setLoading(false); return }
      if (head.value.error) { setError(explainError(head.value.error, 'Could not load the challan.')); setLoading(false); return }
      const data = head.value.data
      if (!data) { setError('Delivery challan not found.'); setLoading(false); return }
      const doc = data as unknown as Record<string, string | null>
      setVersion(typeof (data as { version?: unknown }).version === 'number' ? (data as { version: number }).version : null)
      setForm({
        dc_date: doc.dc_date ?? today(),
        dc_number: doc.dc_number ?? '',
        party_id: doc.party_id ?? '',
        purpose: doc.purpose ?? '',
        receipt_type: doc.receipt_type ?? '',
        movement_type: doc.movement_type ?? '',
        delivery_purpose: doc.delivery_purpose ?? '',
        external_dc_number: doc.external_dc_number ?? '',
        external_dc_date: doc.external_dc_date ?? '',
        external_notes: doc.external_notes ?? '',
        purchase_order_no: doc.purchase_order_no ?? '',
        customer_order_reference: doc.customer_order_reference ?? '',
        delivery_schedule_reference: doc.delivery_schedule_reference ?? '',
        mode_of_transport: doc.mode_of_transport ?? '',
        transporter_name: doc.transporter_name ?? '',
        vehicle_number: doc.vehicle_number ?? '',
        driver_name: doc.driver_name ?? '',
        driver_contact: doc.driver_contact ?? '',
        lr_number: doc.lr_number ?? '',
        docket_number: doc.docket_number ?? '',
        eway_bill_number: doc.eway_bill_number ?? '',
        package_count: doc.package_count === null ? '' : String(doc.package_count),
        expected_arrival_at: doc.expected_arrival_at ?? '',
        remarks: doc.remarks ?? '',
        prepared_by: doc.prepared_by ?? '',
        authorized_by: doc.authorized_by ?? '',
        received_from: doc.receiver_name ?? '',
        reference_inward_dc_id: doc.reference_inward_dc_id ?? '',
      })
      if (doc.party_id && typeof doc.party_id === 'string') {
        const partyId = doc.party_id
        // Scoped to the organization like every other party read. Without the
        // filter this one query relied on RLS alone to return a row.
        const owner = await settle(() => db.from('customers').select('id,name,gstin,party_type')
          .eq('id', partyId).eq('organization_id', organization.id).single())
        if (active && owner.ok) {
          const row = owner.value as { data?: unknown; error?: unknown }
          if (!row.error && row.data) setParty(row.data as Party)
        }
      }
      // The inward challan this one answers, for the read-only field above.
      if (doc.reference_inward_dc_id && typeof doc.reference_inward_dc_id === 'string') {
        const inwardId = doc.reference_inward_dc_id
        const ref = await settle(() => db.from('dc_documents').select('dc_number')
          .eq('id', inwardId).eq('organization_id', organization.id).maybeSingle())
        if (active && ref.ok) {
          const row = ref.value as { data?: { dc_number?: string } | null }
          if (row.data?.dc_number) setReferenceInwardNumber(row.data.dc_number)
        }
      }
      const lines = await settle(() => db.from('dc_items').select('*').eq('dc_id', id).eq('organization_id', organization.id).order('line_no'))
      if (!active) return
      if (!lines.ok) { setError(explainError(lines.error, 'Could not load the challan lines.')); setLoading(false); return }
      if (lines.value.error) { setError(explainError(lines.value.error, 'Could not load the challan lines.')); setLoading(false); return }
      if (lines.value.data?.length) setItems(lines.value.data.map(draftFromItem as never) as DcItemDraft[])
      setLoading(false)
    })()
    return () => { active = false }
  }, [id, organization])

  /**
   * The inward challan this one answers, worked out from the lines.
   *
   * When every line is drawn from one inward challan, that is the challan
   * this one answers, and it is what makes the outward number the same serial
   * (migration 0035). When the lines come from two different inward challans
   * there is no single one to answer, so the reference is dropped and the
   * challan takes its own number from the outward sequence.
   *
   * The reference is worked out rather than typed, so it cannot say one thing
   * while the lines say another - and the database refuses a save where the
   * two disagree.
   */
  useEffect(() => {
    const sources = new Map<string, string>()
    for (const item of items) {
      if (!item.source_inward_item_id) continue
      const line = inwardLines.find(candidate => candidate.item_id === item.source_inward_item_id)
      if (line) sources.set(line.inward_dc_id, line.inward_dc_number)
    }
    if (sources.size === 1) {
      const [id, number] = [...sources.entries()][0]!
      setForm(old => old.reference_inward_dc_id === id ? old : { ...old, reference_inward_dc_id: id })
      setReferenceInwardNumber(number)
      setMixedSources(false)
    } else if (sources.size > 1) {
      setForm(old => old.reference_inward_dc_id === '' ? old : { ...old, reference_inward_dc_id: '' })
      setReferenceInwardNumber('')
      setMixedSources(true)
    }
  }, [items, inwardLines])

  function set<K extends keyof Form>(key: K, value: Form[K]) {
    setForm(old => ({ ...old, [key]: value }))
  }

  // Inward lines available to draw from, refetched when the customer or the
  // search term changes. Only an outward challan needs this: an inward challan
  // is where the customer's material is recorded, not where it is drawn from.
  useEffect(() => {
    if (!organization || dcType !== 'outward_customer' || !party) {
      setInwardLines([])
      return
    }
    let active = true
    window.clearTimeout(sourceTimer.current)
    sourceTimer.current = window.setTimeout(() => {
      setSourcesLoading(true)
      void settle(() => dcApi.inwardLines(organization.id, party.id, sourceQuery))
        .then(result => {
          if (!active) return
          setSourcesLoading(false)
          if (!result.ok) { setError(explainError(result.error, 'Could not load the inward challans for this customer.')); return }
          setInwardLines(result.value)
        })
    }, sourceQuery.trim() ? 250 : 0)
    return () => { active = false }
  }, [organization, dcType, party, sourceQuery])

  // A line already used as a source cannot be used twice on one challan; the
  // figure would then be offered twice and the second dispatch would be refused
  // by the database for a reason the form did not show.
  const alreadyLinked = useMemo(
    () => new Set(items.map(item => item.source_inward_item_id).filter((id): id is string => Boolean(id))),
    [items],
  )

  const sourceLabels = useMemo(() => Object.fromEntries(inwardLines.map(line => [
    line.item_id,
    `${line.inward_dc_number}${line.customer_dc_number ? ` · ${line.customer_dc_number}` : ''} · line ${line.line_no}`,
  ])), [inwardLines])

  const shownLines = useMemo(
    () => readyOnly ? inwardLines.filter(line => line.fully_inspected) : inwardLines,
    [inwardLines, readyOnly],
  )

  /**
   * The customer DC numbers this outward challan will print.
   *
   * The number typed directly on a line (a direct outward challan), plus the
   * one that came in with a linked inward line. A line of our own finished
   * stock with no number typed contributes nothing, so a mixed challan names
   * only the customer DCs it actually carries.
   */
  const customerDcPreview = useMemo(() => {
    const numbers = new Set<string>()
    for (const item of items) {
      // A directly typed customer DC number (a direct outward challan), plus
      // the one inherited from a linked inward line.
      if (item.customer_dc_number && item.customer_dc_number.trim()) {
        numbers.add(item.customer_dc_number.trim())
      }
      const source = item.source_inward_item_id
        ? inwardLines.find(line => line.item_id === item.source_inward_item_id)
        : undefined
      if (source?.customer_dc_number) numbers.add(source.customer_dc_number)
    }
    return [...numbers].sort((a, b) => a.localeCompare(b))
  }, [items, inwardLines])

  /**
   * Preview bundle built from the current (unsaved) form state, so the operator
   * can see what the printed outward DC will look like before saving.
   */
  const previewBundle = useMemo<DcBundle | null>(() => {
    if (dcType !== 'outward_customer') return null

    const previewItems: DcItem[] = items.map((draft, index) => ({
      id: draft.key,
      dc_id: id ?? '',
      line_no: index + 1,
      product_id: draft.product_id,
      part_number: draft.part_number,
      customer_part_number: draft.customer_part_number || null,
      customer_dc_number: draft.customer_dc_number || null,
      description: draft.description || null,
      drawing_number: draft.drawing_number || null,
      drawing_revision: draft.drawing_revision || null,
      batch_lot_no: draft.batch_lot_no || null,
      heat_no: draft.heat_no || null,
      material_grade: draft.material_grade || null,
      unit: draft.unit,
      supply_source: draft.supply_source,
      declared_qty: parseQty(draft.declared_qty),
      received_qty: 0,
      shortage_qty: 0,
      excess_qty: 0,
      damaged_qty: 0,
      inspection_required: false,
      inspected_qty: 0,
      accepted_qty: 0,
      rejected_qty: parseQty(draft.rejected_qty),
      rework_qty: 0,
      pending_inspection_qty: 0,
      inspection_status: 'accepted',
      inspection_date: null,
      rejection_reason: draft.rejection_reason || null,
      inspection_report_no: null,
      inspection_remarks: null,
      processing_operation: draft.processing_operation || null,
      qty_sent: 0,
      expected_return_qty: null,
      returned_qty: 0,
      accepted_return_qty: 0,
      rejected_return_qty: 0,
      scrap_qty: 0,
      still_at_vendor_qty: null,
      ordered_qty: draft.ordered_qty === '' ? null : parseQty(draft.ordered_qty),
      previously_dispatched_qty: 0,
      qty_dispatched: parseQty(draft.qty),
      qty_delivered: 0,
      source_inward_item_id: draft.source_inward_item_id || null,
      source_inward_customer_dc_number: null,
      material_owner_id: draft.material_owner_id || null,
      production_order_id: null,
      storage_location: null,
      item_remarks: draft.item_remarks || null,
    }))

    const document: DcDocument = {
      id: id ?? '',
      organization_id: organization?.id ?? '',
      dc_type: dcType,
      dc_number: form.dc_number,
      dc_date: form.dc_date,
      financial_year: financialYear(form.dc_date),
      status: 'draft',
      party_id: form.party_id,
      party_type: party?.party_type ?? 'customer',
      party_name: party?.name ?? '',
      party_gstin: party?.gstin ?? null,
      party_phone: null,
      party_email: null,
      party_address: null,
      party_state_code: null,
      party_pincode: null,
      party_contact_person: null,
      party_ship_to: null,
      receipt_type: form.receipt_type,
      movement_type: form.movement_type,
      delivery_purpose: form.delivery_purpose,
      purpose: form.purpose,
      external_dc_number: form.external_dc_number,
      external_dc_date: form.external_dc_date || null,
      external_notes: form.external_notes,
      purchase_order_no: form.purchase_order_no,
      job_work_order_id: null,
      production_order_id: null,
      reference_inward_dc_id: form.reference_inward_dc_id || null,
      customer_order_reference: form.customer_order_reference,
      delivery_schedule_reference: form.delivery_schedule_reference,
      mode_of_transport: form.mode_of_transport,
      transporter_name: form.transporter_name,
      transporter_gstin: null,
      vehicle_number: form.vehicle_number,
      driver_name: form.driver_name,
      driver_contact: form.driver_contact,
      lr_number: form.lr_number,
      docket_number: form.docket_number,
      eway_bill_number: form.eway_bill_number,
      package_count: form.package_count === '' ? null : Number(form.package_count) || null,
      package_type: null,
      gross_weight: null,
      net_weight: null,
      dispatch_at: null,
      expected_arrival_at: form.expected_arrival_at || null,
      actual_arrival_at: null,
      expected_return_at: null,
      actual_delivery_at: null,
      receipt_date: null,
      receipt_time: null,
      received_by: form.received_from || null,
      prepared_by: form.prepared_by || null,
      authorized_by: form.authorized_by || null,
      receiver_name: null,
      proof_of_delivery_ref: null,
      unloading_remarks: null,
      dispatch_remarks: null,
      remarks: form.remarks,
      internal_remarks: null,
      version: version ?? 1,
      finalized_at: null,
      cancelled_at: null,
      cancel_reason: null,
      created_at: new Date().toISOString(),
    }

    const customerDcNumbers = [...new Set(items.map(item => item.customer_dc_number).filter(Boolean))].sort((a, b) => (a ?? '').localeCompare(b ?? ''))

    return {
      document,
      items: previewItems,
      movements: [],
      inspections: [],
      machining_results: [],
      rejections: [],
      customer_dc_numbers: customerDcNumbers.length > 0 ? customerDcNumbers : undefined,
    }
  }, [dcType, id, items, form, party, organization, version])

  /**
   * The letterhead for the preview: taken from the signed-in workspace.
   */
  const previewCompany = useMemo(() => ({
    name: organization?.name ?? 'Organization',
    gstin: organization?.gstin ?? null,
    address: organization?.address ?? null,
    phone: organization?.phone ?? null,
    email: organization?.email ?? null,
  }), [organization])

  /**
   * Turns a picked inward line into an outward line.
   *
   * The part, drawing and unit come across unchanged, because the material
   * leaving is the material that arrived under the same part and drawing. The
   * quantity defaults to everything still available on that inward line, which
   * is what dispatch will be capped at.
   */
  function addFromSource(line: DcInwardLine) {
    setItems(old => {
      if (old.some(item => item.source_inward_item_id === line.item_id)) return old
      const draft = emptyItem()
      return [...old, {
        ...draft,
        part_number: line.part_number,
        customer_part_number: line.customer_part_number ?? '',
        customer_dc_number: line.customer_dc_number ?? '',
        drawing_number: line.drawing_number ?? '',
        drawing_revision: line.drawing_revision ?? '',
        description: line.description ?? line.part_number,
        batch_lot_no: line.batch_lot_no ?? '',
        unit: line.unit,
        supply_source: 'customer_material',
        declared_qty: String(line.available_qty),
        qty: '',
        source_inward_item_id: line.item_id,
      }]
    })
  }

  /**
   * Same as addFromSource, but takes a DcItem from the inward bundle directly.
   * Used when the outward form is opened from an inward DC and the lines are
   * loaded from the bundle rather than from `dc_inward_lines` (which filters
   * to lines with available quantity > 0).
   */
  function addFromInwardItem(item: DcItem) {
    setItems(old => {
      if (old.some(draft => draft.source_inward_item_id === item.id)) return old
      const draft = emptyItem()
      return [...old, {
        ...draft,
        part_number: item.part_number,
        customer_part_number: item.customer_part_number ?? '',
        customer_dc_number: item.customer_dc_number ?? '',
        drawing_number: item.drawing_number ?? '',
        drawing_revision: item.drawing_revision ?? '',
        description: item.description ?? item.part_number,
        batch_lot_no: item.batch_lot_no ?? '',
        unit: item.unit,
        supply_source: 'customer_material',
        declared_qty: String(item.accepted_qty || item.declared_qty || (item.source_available_qty ?? 0)),
        qty: '',
        source_inward_item_id: item.id,
      }]
    })
  }

  function searchProducts(index: number, term: string) {
    if (!organization || term.trim().length < 2) return
    window.clearTimeout(searchTimer.current)
    searchTimer.current = window.setTimeout(async () => {
      // Match the name or the product code (part number): the part number is
      // how operators know the part.
      const q = escapeLike(term.trim())
      const { data } = await db.from('products').select('*').eq('organization_id', organization.id)
        .is('deleted_at', null).or(`name.ilike.%${q}%,product_code.ilike.%${q}%`).limit(6)
      setProductMatches(old => ({ ...old, [`${index}:${term}`]: (data ?? []) as Product[] }))
    }, 220)
  }

  /**
   * Search outward customer DCs by number, so the operator can pick a referenced
   * outward DC whose remaining lines should be pre-filled.
   */
  function searchRefOutward(term: string) {
    if (!organization || term.trim().length < 2) { setRefOutwardMatches([]); return }
    window.clearTimeout(refOutwardTimer.current)
    refOutwardToken.current++
    const token = refOutwardToken.current
    refOutwardTimer.current = window.setTimeout(async () => {
      const q = escapeLike(term.trim())
      const result = await settle(() => db.from('dc_documents').select('id,dc_number,dc_date,party_name')
        .eq('organization_id', organization.id)
        .eq('dc_type', 'outward_customer')
        .is('deleted_at', null)
        .ilike('dc_number', `${q}%`)
        .limit(10))
      if (token !== refOutwardToken.current) return
      if (!result.ok) { setRefOutwardError(explainError(result.error, 'Could not search outward DCs.')); return }
      // dc_documents has no `dc_id` column; map id -> dc_id so the rest of the
      // handler can keep using dc_id everywhere.
      const rows = ((result.value.data ?? []) as Array<{ id: string; dc_number: string; dc_date: string; party_name: string }>)
        .map(row => ({ dc_id: row.id, dc_number: row.dc_number, dc_date: row.dc_date, party_name: row.party_name }))
      setRefOutwardMatches(rows)
    }, 250)
    return () => { refOutwardToken.current++ }
  }

  /**
   * Load the referenced outward DC and pre-fill its remaining lines into the
   * material details. Remaining = declared − (dispatched + rejected), floored at
   * zero; only lines with something remaining are offered.
   */
  async function loadRefOutward(dcId: string, dcNumber: string) {
    if (!organization) return
    setRefOutwardLoading(true); setRefOutwardError('')
    try {
      const result = await settle(() => loadDcBundle(dcId, organization.id))
      if (!result.ok) throw new Error(explainError(result.error, 'That outward DC could not be loaded.'))
      const bundle = result.value.bundle
      if (!bundle) throw new Error('That outward DC could not be loaded.')

      const drafts = bundle.items
        .map(item => {
          // Remaining = declared − dispatched − rejected, floored at zero, for
          // every line regardless of whether it traces to an inward line.
          const remaining = Math.max(0, item.declared_qty - (item.qty_dispatched ?? 0) - (item.rejected_qty ?? 0))
          return { item, remaining }
        })
        .filter(line => line.remaining > 0)
        .map(line => {
          const item = line.item
          const draft = emptyItem()
          return {
            ...draft,
            part_number: item.part_number,
            customer_part_number: item.customer_part_number ?? '',
            customer_dc_number: item.customer_dc_number ?? item.source_inward_customer_dc_number ?? '',
            drawing_number: item.drawing_number ?? '',
            drawing_revision: item.drawing_revision ?? '',
            description: item.description ?? item.part_number,
            batch_lot_no: item.batch_lot_no ?? '',
            heat_no: item.heat_no ?? '',
            material_grade: item.material_grade ?? '',
            unit: item.unit,
            supply_source: item.supply_source,
            ordered_qty: item.ordered_qty != null ? String(item.ordered_qty) : '',
            processing_operation: item.processing_operation ?? '',
            material_owner_id: item.material_owner_id ?? '',
            item_remarks: item.item_remarks ?? '',
            declared_qty: String(line.remaining),
            qty: '',
            source_inward_item_id: item.source_inward_item_id,
            rejected_qty: '0',
            rejection_reason: '',
            rejection_reason_other: '',
          }
        })

      setItems(old => {
        const first = old[0]
        const fresh = old.length === 1
          && first != null
          && first.part_number.trim() === ''
          && first.declared_qty.trim() === ''
          && !first.source_inward_item_id
        if (fresh) return drafts
        const existing = new Set(old.map(i => i.source_inward_item_id).filter((id): id is string => Boolean(id)))
        const toAdd = drafts.filter(d => !d.source_inward_item_id || !existing.has(d.source_inward_item_id))
        return [...old, ...toAdd]
      })

      setRefOutwardDc(dcNumber)
      // Carry the referenced outward DC's customer over so the new challan is
      // raised against the same party and can't be mistakenly assigned to
      // someone else.
      const refParty = bundle.document
      if (refParty.party_id) {
        setParty({ id: refParty.party_id, name: refParty.party_name, gstin: refParty.party_gstin ?? null, party_type: refParty.party_type })
        set('party_id', refParty.party_id)
      }
      setRefOutwardMatches([])
      setRefOutwardNoRemaining(drafts.length === 0)
    } catch (cause) {
      setRefOutwardError(explainError(cause, 'Could not load the referenced outward DC.'))
    } finally {
      setRefOutwardLoading(false)
    }
  }

  function pickProduct(index: number, product: Product) {
    setItems(old => old.map((item, i) => (i === index
      ? {
        ...item,
        product_id: product.id,
        part_number: product.product_code || product.name,
        description: product.name ?? item.description,
        unit: product.unit || item.unit,
      }
      : item)))
  }

  function matchesFor(index: number) {
    const key = `${index}:${items[index]?.part_number ?? ''}`
    return productMatches[key] ?? []
  }

  async function save(finalize: boolean) {
    if (!organization || busy) return
    if (!party) { setError('Select a party first.'); return }
    if (items.some(item => !item.part_number.trim())) { setError('Every line needs a part number.'); return }

    // A quantity of zero (or blank) is never a valid line. Refuse the save and
    // take the operator to the field that needs fixing.
    const badLine = firstLineWithoutQuantity(items)
    if (badLine >= 0) {
      setError(`Line ${badLine + 1}: Quantity must be greater than 0.`)
      setQtyIssue(previous => ({ index: badLine, seq: (previous?.seq ?? 0) + 1 }))
      return
    }

    setBusy(true); setError('')
    try {
      const payload = {
        ...form,
        dc_id: id ?? null,
        party_id: party.id,
        finalize,
        // The typed number is sent when the operator chose one — on a new
        // challan to record an older number (the database assigns the next free
        // one otherwise), and on an edit to renumber it. On an edit the server
        // keeps the stored number when this is empty or unchanged, so a save
        // that never touched the field cannot alter it.
        dc_number: numberChosen && form.dc_number.trim() !== '' ? form.dc_number.trim() : null,
        // Optimistic concurrency. Without this the RPC's VERSION_CONFLICT guard
        // can never fire (0018 skips the check when the value is null), so two
        // people editing the same draft silently overwrote each other.
        ...(id && version !== null ? { expected_version: version } : {}),
        expected_arrival_at: form.expected_arrival_at || null,
        external_dc_date: form.external_dc_date || null,
        package_count: form.package_count || null,
        receiver_name: form.received_from || null,
        items: items.map(item => ({
          product_id: item.product_id,
          part_number: item.part_number.trim(),

          customer_part_number: item.customer_part_number || null,

          // Which of the customer's own challans this material arrived on. One
          // inward challan of ours can carry several of theirs, so it lives on
          // the line rather than on the header.
          customer_dc_number: item.customer_dc_number || null,

          // Which inward line this outward line is made from. Null for finished
          // stock we hold ourselves, which has no inward material behind it.
          source_inward_item_id: item.source_inward_item_id || null,

          description: item.description || null,
          drawing_number: item.drawing_number || null,

          drawing_revision: item.drawing_revision || null,
          batch_lot_no: item.batch_lot_no || null,


          // These three were carried by the form and then dropped on save. Since
          // the RPC deletes and re-inserts every line, opening a draft for editing
          // and saving it silently erased the heat number, the material grade and
          // the ordered quantity.
          heat_no: item.heat_no || null,
          material_grade: item.material_grade || null,
          ordered_qty: item.ordered_qty === '' ? null : Number(item.ordered_qty),

          unit: item.unit,

          supply_source: item.supply_source,

          declared_qty: item.declared_qty !== undefined && item.declared_qty !== '' ? item.declared_qty : 0,

          qty_dispatched: item.qty !== undefined && item.qty !== '' ? item.qty : 0,

          processing_operation: item.processing_operation || null,
          material_owner_id: item.material_owner_id || null,
          item_remarks: item.item_remarks || null,
          // Rejection quantity and reason, recorded on the outward line. Empty
          // or blank fields are sent as null so a draft that never recorded a
          // rejection does not overwrite an existing one on re-save.
          // When 'Other' is selected, the custom reason text is saved instead.
          rejected_qty: item.rejected_qty !== undefined && item.rejected_qty !== '' ? item.rejected_qty : 0,
          rejection_reason: (() => {
            if (item.rejection_reason === 'Other') {
              if (!item.rejection_reason_other || !item.rejection_reason_other.trim()) {
                throw new Error(`Line ${items.indexOf(item) + 1}: Please specify the rejection reason.`)
              }
              return item.rejection_reason_other.trim()
            }
            return item.rejection_reason || null
          })(),
        })),
      }

      const save = dcType === 'inward' ? dcApi.saveInward : dcApi.saveOutwardCustomer
      const bundle: DcBundle = await save(organization.id, payload)
      navigate(`/dc/${bundle.document.dc_type === 'inward' ? 'inward' : 'outward'}/${bundle.document.id}`)
    } catch (cause) {
      // explainError, not friendlyError: a cause that no rule recognises used to
      // collapse into "the request could not be completed", which told the person
      // filling in the challan nothing at all about what had actually gone wrong.
      setError(explainError(cause, 'Could not save the challan.'))
    } finally {
      setBusy(false)
    }
  }

  const units = useMemo(() => (options.unit?.length ? options.unit : ['NOS', 'Kg', 'Meter']), [options])

  if (loading || !organization) return <Loading label="Loading challan..." />

  return (
    <>
      <div className="no-print">
        <BackLink fallback={listPath} dirty={dirty} />
        <PageTitle
          eyebrow={id ? 'EDIT CHALLAN' : 'NEW CHALLAN'}
          title={id ? `Edit ${form.external_dc_number || 'challan'}` : title}
          description={DC_TYPE_DESCRIPTION[dcType]}
        />
      </div>

      {error && <p role="alert" className="error-box no-print">{error}</p>}

      <div className="dc-form no-print">
        <Card>
          <h2>DC information</h2>
          <div className="field-grid">
            <DateField label="DC date" required value={form.dc_date} onChange={v => { set('dc_date', v); if (!id && !numberChosen) setForm(f => ({ ...f, dc_number: '' })) }} />
            {/* The challan number. Offered on a new challan as the next free
                number, and typable so an older challan's number can be
                recorded — the same pattern as the bill number. On an existing
                challan it stays typable and renumbers the document, subject to
                the same checks (uniqueness, financial year, bill serials).
                Read-only only on an outward challan that answers an inward one,
                where the serial is shared and is a promise, not a choice. */}
            <Field
              label="DC number"
              value={form.dc_number}
              onChange={e => { set('dc_number', e.target.value); setNumberChosen(true) }}
              readOnly={false}
              hint={
                dcType === 'outward_customer' && form.reference_inward_dc_id
                  ? 'Suggested number mirrors the inward challan serial for the first outward; a continuation takes the next number in the shared sequence. You can edit it.'
                  : id != null
                    ? 'A saved challan can be renumbered here; the change is checked against other challans and bills.'
                    : `Next free number in ${financialYear(form.dc_date)}. Type another number to record an older challan.`
              }
            />
            {/* The header-level customer DC number is gone. One inward challan
                can carry material from several of the customer's own challans,
                so the number belongs on the line - where it also drives the
                outward challan and the search. dc_documents.external_dc_number
                still holds whatever was recorded before this, and is read as a
                fallback when printing a challan whose lines carry none, so no
                old record loses its number. */}
            {dcType === 'outward_customer' && (
              <>
                <Field label="Customer purchase order" value={form.customer_order_reference} onChange={e => set('customer_order_reference', e.target.value)} />
                <Field label="Schedule / delivery reference" value={form.delivery_schedule_reference} onChange={e => set('delivery_schedule_reference', e.target.value)} />
              </>
            )}
            {/* The inward challan this one answers. It is not typed by hand: it
                is worked out from the lines, and it decides the outward number
                (migration 0035). Shown read-only so the link is visible on the
                form and printed on the challan. */}
            {dcType === 'outward_customer' && form.reference_inward_dc_id && (
              <Field
                label="Answers inward challan"
                value={referenceInwardNumber || 'Loading...'}
                readOnly
                hint="This outward challan takes the same serial as the inward one."
              />
            )}
            {dcType === 'outward_customer' && (
              <>
                <Field
                  label="Reference outward DC"
                  value={refOutwardDc}
                  onChange={e => { setRefOutwardDc(e.target.value); searchRefOutward(e.target.value); setRefOutwardNoRemaining(false) }}
                  onKeyDown={async e => {
                    if (e.key !== 'Enter') return
                    e.preventDefault()
                    const val = refOutwardDc.trim()
                    if (!val) return
                    setRefOutwardError('')
                    setRefOutwardNoRemaining(false)
                    // Use an exact match already found by the live search, or
                    // look the number up directly so Enter works even before the
                    // debounced search has returned.
                    let match: { dc_id: string; dc_number: string } | undefined
                    const exact = refOutwardMatches.filter(m => m.dc_number === val)
                    if (exact.length === 1) {
                      match = exact[0]
                    }
                    if (!match) {
                      const result = await settle(() => db.from('dc_documents').select('id,dc_number')
                        .eq('organization_id', organization.id)
                        .eq('dc_type', 'outward_customer')
                        .is('deleted_at', null)
                        .eq('dc_number', val)
                        .maybeSingle())
                      if (!result.ok || !result.value.data) {
                        setRefOutwardError('No matching outward DC found.')
                        return
                      }
                      match = { dc_id: (result.value.data as { id: string; dc_number: string }).id, dc_number: (result.value.data as { id: string; dc_number: string }).dc_number }
                    }
                    void loadRefOutward(match.dc_id, match.dc_number)
                  }}
                  onFocus={() => {
                    if (!refOutwardDc.trim()) {
                      setRefOutwardDc(`KI/OUT/${financialYear(form.dc_date)}/`)
                    }
                  }}
                  onBlur={async e => {
                    const val = e.target.value.trim()
                    if (!val) return
                    setRefOutwardError('')
                    setRefOutwardNoRemaining(false)
                    // Direct exact lookup so typing the full DC number always
                    // loads it, even when it didn't appear in the prefix-search
                    // dropdown. Falls back to an exact match already found by
                    // the live search to avoid an extra round trip.
                    let match: { dc_id: string; dc_number: string } | undefined
                    const searchMatch = refOutwardMatches.find(m => m.dc_number === val)
                    if (searchMatch) {
                      match = { dc_id: searchMatch.dc_id, dc_number: searchMatch.dc_number }
                    }
                    if (!match) {
                      const result = await settle(() => db.from('dc_documents').select('id,dc_number')
                        .eq('organization_id', organization.id)
                        .eq('dc_type', 'outward_customer')
                        .is('deleted_at', null)
                        .eq('dc_number', val)
                        .maybeSingle())
                      if (!result.ok || !result.value.data) {
                        setRefOutwardError('No matching outward DC found.')
                        return
                      }
                      const row = result.value.data as { id: string; dc_number: string }
                      match = { dc_id: row.id, dc_number: row.dc_number }
                    }
                    void loadRefOutward(match.dc_id, match.dc_number)
                  }}
                  hint="Type an existing outward DC number; its remaining lines are pre-filled here."
                />
                {refOutwardLoading && <p className="muted">Loading outward DC...</p>}
                {refOutwardError && <p role="alert" className="error-box">{refOutwardError}</p>}
                {refOutwardNoRemaining && <p className="muted">This outward DC has no remaining quantities to pre-fill.</p>}
                {refOutwardMatches.length > 0 && (
                  <ul className="plain-list">
                    {refOutwardMatches.map(match => (
                      <li key={match.dc_id}>
                        <strong>{match.dc_number}</strong>
                        <span className="muted"> · {displayDate(match.dc_date)} · {match.party_name}</span>
                        <Button variant="secondary" disabled={refOutwardLoading} onClick={() => void loadRefOutward(match.dc_id, match.dc_number)}>
                          Load remaining lines
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
            {dcType === 'outward_customer' && mixedSources && (
              <p className="muted">
                These lines come from more than one inward challan, so this challan does not answer
                any single one of them and takes its own number.
              </p>
            )}
            {dcType === 'inward' && (
              <SelectField label="Material receipt type" value={form.receipt_type} onChange={e => set('receipt_type', e.target.value)}>
                <option value="">Not specified</option>
                {(options.receipt_type ?? [])
                  // Retired option: 'Customer Owned Component' can no longer be picked on a new
                  // challan, but an existing one that already holds it keeps showing its own value.
                  .filter(v => optionValue('receipt_type', v) !== 'customer_owned' || form.receipt_type === 'customer_owned')
                  .map(v => <option key={v} value={optionValue('receipt_type', v)}>{v}</option>)}
              </SelectField>
            )}

            {dcType === 'outward_customer' && (
              <SelectField label="Delivery purpose" value={form.delivery_purpose} onChange={e => set('delivery_purpose', e.target.value)}>
                <option value="">Not specified</option>
                {(options.delivery_purpose ?? []).map(v => <option key={v} value={optionValue('delivery_purpose', v)}>{v}</option>)}
              </SelectField>
            )}
            <Field label="Purchase order reference" value={form.purchase_order_no} onChange={e => set('purchase_order_no', e.target.value)} />
            <Field label="Purpose / remarks" value={form.purpose} onChange={e => set('purpose', e.target.value)} />
          </div>
          {dcType === 'inward' && (
            <TextArea label="Notes from the customer DC" value={form.external_notes} onChange={e => set('external_notes', e.target.value)} rows={2} />
          )}
        </Card>

        <Card>
          <h2>{dcType === 'outward_customer' ? 'Customer' : 'Customer or supplier'}</h2>
          <DcPartyPicker
            organizationId={organization.id}
            value={party}
            onChange={p => { setParty(p); set('party_id', p?.id ?? '') }}
            partyTypes={PARTY_TYPES[dcType]}
            label="Party"
            hint="Details are taken from the customer record and frozen on this challan when it is finalized."
          />
        </Card>

        <Card>
          <h2>Mode of transport</h2>
          <div className="field-grid">
            <SelectField label="Mode of transport" value={form.mode_of_transport} onChange={e => set('mode_of_transport', e.target.value)}>
              <option value="">Not specified</option>
              {(options.mot ?? []).map(v => <option key={v} value={v}>{v}</option>)}
            </SelectField>
            <Field label="Transporter" value={form.transporter_name} onChange={e => set('transporter_name', e.target.value)} />
            <Field label="Vehicle number" value={form.vehicle_number} onChange={e => set('vehicle_number', e.target.value)} />
            <Field label="Driver" value={form.driver_name} onChange={e => set('driver_name', e.target.value)} />
            <Field label="Driver contact" value={form.driver_contact} onChange={e => set('driver_contact', e.target.value)} />
            <Field label="LR / lorry receipt" value={form.lr_number} onChange={e => set('lr_number', e.target.value)} />
            <Field label="Docket number" value={form.docket_number} onChange={e => set('docket_number', e.target.value)} />
            <Field label="E-way bill" value={form.eway_bill_number} onChange={e => set('eway_bill_number', e.target.value)} />
            <Field label="Number of packages" type="number" min="0" step="0.001" value={form.package_count} onChange={e => set('package_count', e.target.value)} />
            {/* Expected arrival was dropped from the form. expected_arrival_at stays in the form
                state so re-saving an existing draft keeps whatever value it already has. */}
          </div>
          <p className="muted">Transport details that do not apply can be left blank.</p>
        </Card>

        {dcType === 'outward_customer' && party && (
          <Card>
            <h2>Against inward challans</h2>
            <p className="muted">
              Pick the inward lines this delivery is made from. A line can only be used once, and only
              what is left of it can be dispatched &mdash; accepted, less machining rejection, less
              anything already sent back.
            </p>
            <Field
              label="Search"
              value={sourceQuery}
              onChange={e => setSourceQuery(e.target.value)}
              hint="Part number, drawing, our inward number or the customer's DC number"
            />
            {sourcesLoading && <p className="muted">Loading inward lines...</p>}
            {!sourcesLoading && inwardLines.length === 0 && (
              <p className="muted">
                Nothing left to dispatch from this customer. Accepted material appears here once it
                has been inspected on an inward challan.
              </p>
            )}
            {inwardLines.length > 0 && (
              <>
                <label className="inline-control">
                  <input
                    type="checkbox"
                    checked={readyOnly}
                    onChange={e => setReadyOnly(e.target.checked)}
                  />
                  Show only fully received and inspected
                </label>
                {readyOnly && shownLines.length === 0 && (
                  <p className="muted">
                    Nothing is fully inspected yet. Every line still has material awaiting a
                    decision on the inward challan.
                  </p>
                )}
                {shownLines.length > 0 && (
                  <>
                    <p className="dc-picker-cue">
                      <span className="dc-picker-count">{shownLines.length}</span> inward line{shownLines.length !== 1 ? 's' : ''} available &mdash; scroll to see more
                    </p>
                    <div className="dc-picker-viewport">
                      <table>
                  <thead>
                    <tr>
                      <th>Inward DC</th><th>Customer DC</th><th>Line</th><th>Part</th><th>Description</th><th>Drawing</th>
                      <th className="num">Accepted</th>
                      <th className="num">Machining rej.</th>
                      <th className="num">Sent back</th>
                      <th className="num">Available</th>
                      <th>Inspection</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {shownLines.map(line => {
                      const used = alreadyLinked.has(line.item_id)
                      // A line with material still awaiting a decision is shown,
                      // marked, and offered - not hidden. Silently omitting it
                      // reads as though the inward challan had no such line, and
                      // the operator has no way to tell "not inspected yet" from
                      // "not there". What can actually be sent back is the
                      // accepted quantity, which is on the row either way.
                      const waiting = parseQty(String(line.pending_inspection_qty ?? 0)) > 0
                      return (
                        <tr key={line.item_id} className={used || waiting ? 'row-dim' : undefined}>
                          <td><span className="table-primary">{line.inward_dc_number}</span></td>
                          <td className="mono">{line.customer_dc_number || '—'}</td>
                          <td className="num">{line.line_no}</td>
                          <td>{line.part_number}</td>
                          <td>{line.description || '—'}</td>
                          <td>{line.drawing_number ? `${line.drawing_number}${line.drawing_revision ? ` rev ${line.drawing_revision}` : ''}` : '—'}</td>
                          <td className="num">{qty(line.accepted_qty)}</td>
                          <td className="num">{qty(line.machining_rejection_qty)}</td>
                          <td className="num">{qty(line.dispatched_qty)}</td>
                          <td className="num strong">{qty(line.available_qty)} {line.unit}</td>
                          <td>
                            {waiting
                              ? <span className="muted">{qty(line.pending_inspection_qty)} {line.unit} awaiting inspection</span>
                              : <span>Fully inspected</span>}
                          </td>
                          <td>
                            <Button
                              variant="secondary"
                              disabled={used}
                              onClick={() => addFromSource(line)}
                              aria-label={`Add ${line.part_number} from ${line.inward_dc_number} line ${line.line_no}`}
                            >
                              <Link2 size={15} /> {used ? 'Added' : 'Add'}
                            </Button>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              </>
                )}
              </>
            )}
            <p className="muted">
              A line with no inward material behind it &mdash; finished stock you hold yourself &mdash; is
              added with <strong>Add line</strong> below and left unlinked.
            </p>
          </Card>
        )}

        <Card>
          <h2>Material details</h2>
          <DcItemEditor
            items={items}
            onChange={next => { setItems(next); setQtyIssue(null) }}
            quantityIssue={qtyIssue}
            dcType={dcType}
            party={party}
            units={units}
            sourceLabels={sourceLabels}
            onProductSearch={searchProducts}
            productMatches={matchesFor}
            onPickProduct={pickProduct}
            onQuickCreate={organization?.role !== 'viewer' ? (index, term) => setQuickCreate({ index, term }) : undefined}
          />
          {dcType === 'outward_customer' && customerDcPreview.length > 0 && (
            <p className="muted dc-hint">
              <strong>Against customer DC{customerDcPreview.length === 1 ? '' : 's'}:</strong>{' '}
              {customerDcPreview.join(', ')}
            </p>
          )}
        </Card>

        <Card>
          <h2>Authorization</h2>
          <div className="field-grid">
            <Field label="Prepared by" value={form.prepared_by} onChange={e => set('prepared_by', e.target.value)} />
            <Field label="Authorized by" value={form.authorized_by} onChange={e => set('authorized_by', e.target.value)} />
            <Field label={dcType === 'outward_customer' ? 'Received by' : 'Received from'} value={form.received_from} onChange={e => set('received_from', e.target.value)} />
          </div>
          <TextArea label="Remarks" value={form.remarks} onChange={e => set('remarks', e.target.value)} rows={3} />
          <p className="muted">Finalizing reserves the document number and freezes the party details as they stand today.</p>
        </Card>

        {dcType === 'outward_customer' && previewBundle && (
          <Card>
            <h2>Preview</h2>
            <p className="muted">
              How the printed outward DC will look with the quantities typed above.{' '}
              <strong>REM</strong> shows only when Declared &minus; Qty &minus; Rej Qty is greater than zero.
            </p>
            <div className="dc-paper-preview">
              <DcPaper bundle={previewBundle} company={previewCompany} />
            </div>
          </Card>
        )}

        <div className="dc-form-actions no-print">
          <Button variant="secondary" disabled={busy || organization?.role === 'viewer'} onClick={() => void save(false)}>
            <Save size={16} /> Save draft
          </Button>
          <Button disabled={busy || organization?.role === 'viewer'} onClick={() => void save(true)}>
            <Send size={16} /> Finalize
          </Button>
        </div>
      </div>
      {quickCreate && organization && (
        <QuickCreateProduct
          initialName={quickCreate.term}
          initialCode={quickCreate.term}
          organizationId={organization.id}
          onClose={() => setQuickCreate(null)}
          onCreated={product => { pickProduct(quickCreate.index, product); setQuickCreate(null) }}
        />
      )}
    </>
  )
}
