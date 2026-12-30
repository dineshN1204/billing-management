import { StrictMode, Suspense, lazy, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { AuthProvider, useAuth } from './lib/auth'
import { backendConfigured, databaseConfigured } from './lib/db'
import { Shell } from './components/Shell'
import { EmptyState } from './components/ui'
import { SignIn, Onboarding, Boot, LoadWorkspaceError } from './pages/Access'
import { Dashboard } from './pages/Dashboard'
import './style.css'

/**
 * Every other page is loaded on demand.
 *
 * The single bundle this used to produce was ~975 kB, which on a 3G connection
 * in the factory office was long enough that people reopened the tab to "speed
 * it up" and, on a slow link, gave up entirely. Splitting by route means signing
 * in downloads only the sign-in screen, and the dashboard does not carry the
 * PDF engine or the whole delivery-challan module.
 *
 * Access stays eager on purpose: it is the first thing a signed-out employee
 * sees, and a lazy chunk there would only add a round trip to the screen that
 * must appear fastest.
 */
const Customers = lazy(() => import('./pages/Customers').then(m => ({ default: m.Customers })))
const CustomerDetail = lazy(() => import('./pages/Customers').then(m => ({ default: m.CustomerDetail })))
const Products = lazy(() => import('./pages/Products').then(m => ({ default: m.Products })))
const ProductDetail = lazy(() => import('./pages/Products').then(m => ({ default: m.ProductDetail })))
const ProductForm = lazy(() => import('./pages/Products').then(m => ({ default: m.ProductForm })))
const Bills = lazy(() => import('./pages/Bills').then(m => ({ default: m.Bills })))
const BillDetail = lazy(() => import('./pages/Bills').then(m => ({ default: m.BillDetail })))
const BillForm = lazy(() => import('./pages/BillForm').then(m => ({ default: m.BillForm })))
const BillSettingsPage = lazy(() => import('./pages/BillSettings').then(m => ({ default: m.BillSettingsPage })))
const Scan = lazy(() => import('./pages/Scan').then(m => ({ default: m.Scan })))
const ScanReview = lazy(() => import('./pages/Scan').then(m => ({ default: m.ScanReview })))
const Reports = lazy(() => import('./pages/Reports').then(m => ({ default: m.Reports })))
const ReceivedPayments = lazy(() => import('./pages/PaymentRecords').then(m => ({ default: m.ReceivedPayments })))
const DebitRecords = lazy(() => import('./pages/PaymentRecords').then(m => ({ default: m.DebitRecords })))
const Import = lazy(() => import('./pages/Import').then(m => ({ default: m.Import })))
const AuditLog = lazy(() => import('./pages/AuditLog').then(m => ({ default: m.AuditLog })))
const Exports = lazy(() => import('./pages/Exports').then(m => ({ default: m.Exports })))
const Settings = lazy(() => import('./pages/Settings').then(m => ({ default: m.Settings })))
const DcDashboard = lazy(() => import('./pages/DcDashboard').then(m => ({ default: m.DcDashboard })))
const DcForm = lazy(() => import('./pages/DcForm').then(m => ({ default: m.DcForm })))
const DcDetail = lazy(() => import('./pages/DcDetail').then(m => ({ default: m.DcDetail })))
const InwardList = lazy(() => import('./pages/DcList').then(m => ({ default: m.InwardList })))
const OutwardCustomerList = lazy(() => import('./pages/DcList').then(m => ({ default: m.OutwardCustomerList })))
const AllChallans = lazy(() => import('./pages/DcList').then(m => ({ default: m.AllChallans })))
const DcSearch = lazy(() => import('./pages/DcSearch').then(m => ({ default: m.DcSearch })))
const DcReports = lazy(() => import('./pages/DcReports').then(m => ({ default: m.DcReports })))
const DcSettingsPage = lazy(() => import('./pages/DcReports').then(m => ({ default: m.DcSettingsPage })))
const CustomerForm = lazy(() => import('./components/CustomerForm').then(m => ({ default: m.CustomerForm })))

/**
 * `/customers/new` opens the same dialog the list used to open in place.
 *
 * The lazy import is declared at module scope on purpose: re-creating it inside
 * this component gave every render a fresh, still-pending component, so the
 * route suspended indefinitely and the previous screen stayed on display even
 * though the URL had already changed.
 */
function NewCustomer() {
  const navigate = useNavigate()
  // Saving navigates to the new profile, which unmounts the dialog; its cleanup
  // calls close(), and the dialog's own onClose event would then navigate back
  // to the list. The flag keeps that unmount-time close from overriding onSaved.
  const saved = useRef(false)
  return (
    <CustomerForm
      onClose={() => { if (!saved.current) navigate('/customers', { replace: true }) }}
      onSaved={customer => { saved.current = true; navigate(`/customers/${customer.id}`, { replace: true }) }}
    />
  )
}

/**
 * The session gate lives inside the router so the address bar always matches the
 * screen. Rendering SignIn/Onboarding as siblings of <Routes> left the URL on the
 * last protected route while a different screen was shown, which broke sign-out,
 * signed-out bookmarks and the Back button.
 */
function RequireSession() {
  const { user, organization, loading, loadError, refresh } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()
  const [retrying, setRetrying] = useState(false)
  // A grace check re-reads the membership once before sending a returning member
  // to onboarding. The initial mount's lookup can race with a cold compute or a
  // stale PostgREST schema cache and come back empty even though the user has a
  // workspace; a second read a moment later usually finds it.
  const [graceChecked, setGraceChecked] = useState(false)
  // Must run unconditionally every render (Rules of Hooks) so hook order stays
  // stable across re-renders and redirects.
  useEffect(() => {
    if (!user || organization || loadError || graceChecked) return
    setGraceChecked(true)
    void refresh().then(snapshot => {
      if (snapshot.organization) navigate('/', { replace: true })
      else if (snapshot.loadError) navigate('/', { replace: true })
      else navigate('/onboarding', { replace: true })
    })
  }, [user, organization, loadError, graceChecked, refresh, navigate])
  if (loading) return <Boot />
  const from = `${location.pathname}${location.search}`
  // A failed session/workspace read is "unknown", never "signed out": only a
  // clean no-session answer (loadError stays null) may redirect to sign-in.
  // Sending a transient failure to /signin is what made a refresh flash an
  // auth error that a second refresh then mysteriously cured.
  if (!user && !loadError) return <Navigate to="/signin" replace state={{ from }} />
  if (loadError) return <LoadWorkspaceError message={loadError} busy={retrying} onRetry={() => { setRetrying(true); void refresh().finally(() => setRetrying(false)) }} />
  if (!user) return <Navigate to="/signin" replace state={{ from }} />
  if (!organization) return <Boot />
  // Route chunks download on demand, so every protected screen is wrapped in a
  // boundary. Without it a chunk failure would blank the app with no recovery,
  // and a slow connection would show a blank page mid-navigation.
  return <Suspense fallback={<Boot />}><Outlet /></Suspense>
}

function AppRoutes() {
  return <Routes>
    <Route path="/signin" element={<SignIn />} />
    <Route path="/onboarding" element={<Onboarding />} />
    <Route element={<RequireSession />}>
      <Route element={<Shell />}><Route path="/" element={<Navigate to="/dc-dashboard" replace />} /><Route path="/billing-dashboard" element={<Dashboard />} /><Route path="/customers" element={<Customers />} /><Route path="/customers/new" element={<NewCustomer />} /><Route path="/customers/:id" element={<CustomerDetail />} /><Route path="/products" element={<Products />} /><Route path="/products/new" element={<ProductForm />} /><Route path="/products/:id" element={<ProductDetail />} /><Route path="/products/:id/edit" element={<ProductForm />} /><Route path="/bills" element={<Bills />} /><Route path="/bills/new" element={<BillForm />} /><Route path="/bills/settings" element={<BillSettingsPage />} /><Route path="/bills/:id" element={<BillDetail />} /><Route path="/bills/:id/edit" element={<BillForm />} /><Route path="/scan" element={<Scan />} /><Route path="/scan/review/:id" element={<ScanReview />} /><Route path="/reports" element={<Reports />} /><Route path="/reports/outstanding" element={<Navigate to="/reports" replace />} /><Route path="/payment-records" element={<Navigate to="/payment-records/received" replace />} /><Route path="/payment-records/received" element={<ReceivedPayments />} /><Route path="/payment-records/debit" element={<DebitRecords />} /><Route path="/import" element={<Import />} /><Route path="/exports" element={<Exports />} /><Route path="/audit-log" element={<AuditLog />} /><Route path="/settings" element={<Settings />} /><Route path="*" element={<EmptyState title="Page not found" description="This route is not available." action="Go to dashboard" href="/billing-dashboard" />} /></Route>

      {/*
        Delivery Challan module. It sits in the same session gate as Billing,
        so switching between them never asks for a second login. The existing
        /customers and /products pages are deliberately reused rather than
        duplicated - only /dc/ledger and /dc/rejections are DC-specific.
      */}
      <Route element={<Shell />}>
        <Route path="/dc-dashboard" element={<DcDashboard />} />
        <Route path="/dc/inward" element={<InwardList />} />
        <Route path="/dc/inward/new" element={<DcForm dcType="inward" />} />
        <Route path="/dc/inward/:id" element={<DcDetail />} />
        <Route path="/dc/inward/:id/edit" element={<DcForm dcType="inward" />} />
        <Route path="/dc/outward" element={<OutwardCustomerList />} />
        <Route path="/dc/outward/new" element={<DcForm dcType="outward_customer" />} />
        <Route path="/dc/outward/:id" element={<DcDetail />} />
        <Route path="/dc/outward/:id/edit" element={<DcForm dcType="outward_customer" />} />
        {/* The old outward customer paths stay as aliases, so a challan
            bookmarked before the rename to "Outward DC" still opens. */}
        <Route path="/dc/outward/customer" element={<OutwardCustomerList />} />
        <Route path="/dc/outward/customer/new" element={<DcForm dcType="outward_customer" />} />
        <Route path="/dc/outward/customer/:id" element={<DcDetail />} />
        <Route path="/dc/outward/customer/:id/edit" element={<DcForm dcType="outward_customer" />} />
        <Route path="/dc/all" element={<AllChallans />} />
        <Route path="/dc/search" element={<DcSearch />} />
        <Route path="/dc/reports" element={<DcReports />} />
        <Route path="/dc/settings" element={<DcSettingsPage />} />
      </Route>
    </Route>
  </Routes>
}

function App() {
  if (!databaseConfigured) return <main className="setup-layout"><div className="card access-card"><h1>Configuration required</h1><p>Set VITE_NEON_DATABASE_URL in .env, then restart the development server.</p></div></main>
  if (!backendConfigured) return <main className="setup-layout"><div className="card access-card"><h1>Backend not configured</h1><p>Set VITE_NEON_API_URL and VITE_NEON_PROCESS_BILL_URL in .env to the deployed Neon Function URLs, then restart the development server.</p></div></main>
  return <AppRoutes />
}

// GitHub Pages serves 404.html for unknown client-side routes. The 404.html
// above redirects here with ?__path=/original/route so React Router can load
// the intended screen instead of landing on the homepage.
(function () {
  const params = new URLSearchParams(window.location.search);
  const spaPath = params.get('__path');
  if (spaPath) {
    params.delete('__path');
    const qs = params.toString();
    window.history.replaceState(
      null,
      '',
      '/' + spaPath + (qs ? '?' + qs : '') + window.location.hash
    );
  }
})();

createRoot(document.getElementById('root')!).render(<StrictMode><BrowserRouter><AuthProvider><App /></AuthProvider></BrowserRouter></StrictMode>)