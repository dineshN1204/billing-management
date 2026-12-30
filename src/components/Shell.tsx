import { Fragment, useEffect, useState } from 'react'
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom'
import {
  BarChart3, BookOpen, Boxes, ChartNoAxesCombined, ChevronDown, ChevronRight, FileText, LayoutDashboard,
  LogOut, Menu, Package, Plus, ScanLine, Search, Settings, Truck, Users, Wallet, X,
} from 'lucide-react'
import { DebitNoteDialog, ReceivedPaymentDialog } from './PaymentRecordForms'
import { GlobalSearch } from './GlobalSearch'
import { PageErrorBoundary } from './PageErrorBoundary'
import { PwaStatus } from './PwaStatus'
import { useAuth } from '../lib/auth'
import { usePwa } from '../lib/pwa'
import { friendlyError } from '../lib/format'

/**
 * Billing Management and Delivery Challans share one session, one organization
 * and one role. The switcher below changes the navigation set and nothing else -
 * no second sign-in, no separate workspace.
 */
const BILLING_NAV = [
  { to: '/billing-dashboard', label: 'Overview', icon: LayoutDashboard },
  { to: '/customers', label: 'Customers', icon: Users },
  { to: '/bills', label: 'Bills', icon: FileText },
  { to: '/products', label: 'Products', icon: Package },
  { to: '/scan', label: 'Scan bills', icon: ScanLine },
  { to: '/reports', label: 'Reports', icon: ChartNoAxesCombined },
  { to: '/import', label: 'Import', icon: Package },
  { to: '/exports', label: 'Exports', icon: FileText },
  { to: '/audit-log', label: 'Audit log', icon: Settings },
  { to: '/bills/settings', label: 'Bill settings', icon: Settings },
  { to: '/settings', label: 'Company settings', icon: Settings },
]

const DC_NAV = [
  { to: '/dc-dashboard', label: 'DC dashboard', icon: LayoutDashboard },
  { to: '/dc/inward', label: 'Inward DC', icon: Package },
  { to: '/dc/outward', label: 'Outward DC', icon: Truck },
  { to: '/dc/all', label: 'All challans', icon: Boxes },
  { to: '/dc/search', label: 'Find a challan', icon: Search },
  { to: '/dc/reports', label: 'Reports', icon: BarChart3 },
  { to: '/dc/settings', label: 'Challan settings', icon: Settings },
  // The company details live in the billing module's settings screen, and the
  // two modules share one session. Without this link the DC sidebar led
  // nowhere near the GSTIN, address and phone that print on every challan.
  { to: '/settings', label: 'Company settings', icon: Users },
]

/** Last module the user was in, so module-neutral screens keep their sidebar. */
const MODULE_KEY = 'billbook:last-module'
type Module = 'dc' | 'billing'

function rememberedModule(): Module {
  try { return window.sessionStorage.getItem(MODULE_KEY) === 'dc' ? 'dc' : 'billing' } catch { return 'billing' }
}

export function Shell() {
  const { organization, user, signOut } = useAuth()
  const { offline } = usePwa()
  const location = useLocation()
  const navigate = useNavigate()
  const [mobile, setMobile] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const [signOutError, setSignOutError] = useState('')
  const [remembered, setRemembered] = useState<Module>(rememberedModule)
  const [paymentsOpen, setPaymentsOpen] = useState(() => location.pathname.startsWith('/payment-records'))
  const [recordKind, setRecordKind] = useState<'received' | 'debit' | null>(null)
  const paymentsActive = location.pathname.startsWith('/payment-records')

  // The module follows the URL for DC and Billing pages, so a bookmark or a
  // refresh lands in the module the link belongs to. Company settings
  // (/settings) belongs to both modules, so it keeps whichever sidebar the
  // user came from instead of silently flipping the DC sidebar to Billing.
  const neutral = location.pathname === '/settings'
  const module: Module = location.pathname.startsWith('/dc') ? 'dc' : neutral ? remembered : 'billing'
  useEffect(() => {
    if (neutral) return
    setRemembered(module)
    try { window.sessionStorage.setItem(MODULE_KEY, module) } catch { /* storage unavailable */ }
  }, [module, neutral])
  const nav = module === 'dc' ? DC_NAV : BILLING_NAV

  async function leave() {
    setLeaving(true); setSignOutError('')
    const failure = await signOut()
    // On success the provider drops the user and the shell unmounts.
    if (failure) { setSignOutError(friendlyError(failure)); setLeaving(false) }
  }

  return (
    <div className="app-layout">
      {mobile && <button className="mobile-backdrop" aria-label="Close menu" onClick={() => setMobile(false)} />}
      <aside className={`sidebar ${mobile ? 'sidebar-open' : ''}`}>
        <div className="brand">
          <div className="brand-icon">{module === 'dc' ? <Truck size={20} /> : <BookOpen size={20} />}</div>
          <div>
            <strong>billbook</strong>
            <small>{module === 'dc' ? 'DELIVERY CHALLANS' : 'BUSINESS ARCHIVE'}</small>
          </div>
          <button className="menu-close" aria-label="Close navigation" onClick={() => setMobile(false)}><X size={20} /></button>
        </div>

        <div className="module-switch" role="group" aria-label="Module">
          <button
            type="button"
            className={module === 'dc' ? 'active' : ''}
            aria-pressed={module === 'dc'}
            onClick={() => { navigate('/dc-dashboard'); setMobile(false) }}
          >
            <Truck size={15} /> DC
          </button>
          <button
            type="button"
            className={module === 'billing' ? 'active' : ''}
            aria-pressed={module === 'billing'}
            onClick={() => { navigate('/billing-dashboard'); setMobile(false) }}
          >
            <BookOpen size={15} /> Billing
          </button>
        </div>

        <div className="nav-caption">{module === 'dc' ? 'DELIVERY CHALLANS' : 'WORKSPACE'}</div>
        <nav aria-label="Main navigation">
          {nav.map(({ to, label, icon: Icon }) => (
            <Fragment key={to}>
              <NavLink to={to} end={to === '/dc-dashboard' || to === '/reports'} onClick={() => setMobile(false)} className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>
                <Icon size={18} /><span>{label}</span>
              </NavLink>
              {module === 'billing' && to === '/bills' && (
                <div className="nav-group">
                  <button type="button" className={`nav-link nav-group-toggle${paymentsActive ? ' active' : ''}`} aria-expanded={paymentsOpen} onClick={() => setPaymentsOpen(o => !o)}>
                    <Wallet size={18} /><span>Payment Records</span>{paymentsOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                  </button>
                  {paymentsOpen && (
                    <div className="nav-sub">
                      <div className="nav-sub-row">
                        <NavLink to="/payment-records/received" onClick={() => setMobile(false)} className={({ isActive }) => `nav-sub-link${isActive ? ' active' : ''}`}>Received</NavLink>
                        {organization?.role !== 'viewer' && <button type="button" className="nav-add" aria-label="Record a received payment" onClick={() => { setMobile(false); setRecordKind('received') }}><Plus size={18} /></button>}
                      </div>
                      <div className="nav-sub-row">
                        <NavLink to="/payment-records/debit" onClick={() => setMobile(false)} className={({ isActive }) => `nav-sub-link${isActive ? ' active' : ''}`}>Debit</NavLink>
                        {organization?.role === 'admin' && <button type="button" className="nav-add" aria-label="Record a debit note" onClick={() => { setMobile(false); setRecordKind('debit') }}><Plus size={18} /></button>}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </Fragment>
          ))}
        </nav>
        <div className="sidebar-bottom">
          {signOutError && <p role="alert" className="sidebar-error">{signOutError}</p>}
          <div className="org-avatar">{organization?.name.charAt(0).toUpperCase()}</div>
          <div className="org-info"><strong>{organization?.name}</strong><small>{organization?.role} · {user?.email}</small></div>
          <button className="signout" title="Sign out" aria-label="Sign out" disabled={leaving} onClick={() => void leave()}><LogOut size={17} /></button>
        </div>
      </aside>
      <div className="main-column">
        <PwaStatus />
        <header className="topbar">
          <button className="mobile-menu" onClick={() => setMobile(true)} aria-label="Open navigation"><Menu size={22} /></button>
          <GlobalSearch />
          <div className="topbar-right">
            <span className={`online-dot ${offline ? 'online-dot-offline' : ''}`} />
            {offline ? 'Offline' : 'Secure workspace'}
          </div>
          {/*
            A sign-out that does not depend on the sidebar.
            The sidebar footer is fine on a desktop, but below 850px the sidebar is
            a hidden drawer, so signing out meant opening the menu first - and on a
            short viewport the footer itself used to be clipped away entirely. This
            button is always on screen, in both modules, at every width.
          */}
          <button
            className="topbar-signout"
            title="Sign out"
            aria-label="Sign out"
            disabled={leaving}
            onClick={() => void leave()}
          >
            <LogOut size={17} />
            <span className="topbar-signout-label">Sign out</span>
          </button>
        </header>
        <main className="content">
          {/* A screen that throws while rendering must not take the whole
              application down with it: the boundary keeps the navigation, the
              session and the other screens alive, and says what went wrong. */}
          <PageErrorBoundary label={module === 'dc' ? 'delivery challan' : 'billing'}>
            <Outlet />
          </PageErrorBoundary>
        </main>
      </div>
      {recordKind === 'received' && <ReceivedPaymentDialog onClose={() => setRecordKind(null)} />}
      {recordKind === 'debit' && <DebitNoteDialog onClose={() => setRecordKind(null)} />}
    </div>
  )
}