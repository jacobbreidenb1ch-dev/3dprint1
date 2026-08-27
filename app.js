if ('serviceWorker' in navigator) {
  navigator.serviceWorker.getRegistrations().then(function(registrations) {
    for(let registration of registrations) { registration.unregister(); }
  });
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/service-worker.js')
      .then(r => console.log('ServiceWorker OK'))
      .catch(e => console.log('ServiceWorker failed:', e));
  });
}

// ===== SUPABASE + LEMON SQUEEZY CONFIG =====
const SUPABASE_URL = 'https://ycltkvohdigvpgfzgnha.supabase.co';
const SUPABASE_KEY = 'sb_publishable_rdoWUTlQPqCcJlGaMo6Juw_VjKUn-AA';
const LS_CHECKOUT_URL = 'https://tactiprint3d.lemonsqueezy.com/checkout/buy/95e93707-6f36-403e-ba53-719e3f234284';
const LS_PRODUCT_ID = '1319427';
const LS_VARIANT_ID = '2062774';

// ===== FREE TIER LIMITS =====
const FREE_LIMITS = { products: 3, spools: 2, sales: 20, financeEntries: 15 };

let USER_ID = null;
let AUTH_USER = null;
let IS_PRO = false;

const sb = supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

let PRINTER_IP = localStorage.getItem('tactiprint_printer_ip') || '';
let PRINTER_KWH_PER_HOUR = parseFloat(localStorage.getItem('tactiprint_power_draw')) || 0.3;
let ELECTRICITY_RATE = parseFloat(localStorage.getItem('tactiprint_elec_rate')) || 0.15;
let WASTE_FACTOR = parseFloat(localStorage.getItem('tactiprint_waste_factor')) || 8;

let state = {
    inventory: [], filament: [], products: [], colors: [], activeSpools: {},
    sales: [], expenses: [], income: [],
    monthlyData: { labels: [], revenue: [], expenses: [], netProfit: [] },
    ytdTotals: { revenue: 0, expenses: 0, netProfit: 0 }
};

let salesChartInstance = null, expensesChartInstance = null, profitChartInstance = null;
let editingExpense = null, editingIncome = null, editingProduct = null;
let lastPrintAction = null, lastSaleAction = null, lastAction = null;

document.addEventListener('DOMContentLoaded', async () => {
    initRouter(); initEventListeners(); initTheme(); setDefaultDates();
    await initAuth();
});
document.addEventListener('visibilitychange', () => { if (!document.hidden && AUTH_USER) loadData(); });

// ===== AUTH =====
async function initAuth() {
    const { data: { session } } = await sb.auth.getSession();
    if (session && session.user) {
        AUTH_USER = session.user;
        USER_ID = session.user.id;
        document.getElementById('signInScreen').classList.add('hidden');
        const emailEl = document.getElementById('accountEmailDisplay');
        if (emailEl) emailEl.value = session.user.email || '';
        await loadData();
        await checkProStatus();
    } else {
        document.getElementById('signInScreen').classList.remove('hidden');
        document.getElementById('loadingOverlay').classList.add('hidden');
    }
    const { data: authListener } = sb.auth.onAuthStateChange(async (event, session) => {
        if (event === 'SIGNED_IN' && session && session.user) {
            AUTH_USER = session.user;
            USER_ID = session.user.id;
            document.getElementById('signInScreen').classList.add('hidden');
            const emailEl = document.getElementById('accountEmailDisplay');
            if (emailEl) emailEl.value = session.user.email || '';
            await loadData();
            await checkProStatus();
        }
        if (event === 'SIGNED_OUT') {
            AUTH_USER = null; USER_ID = null; IS_PRO = false;
            document.getElementById('signInScreen').classList.remove('hidden');
        }
    });
}

async function signInWithGoogle() {
    const errEl = document.getElementById('signInError');
    if (errEl) errEl.textContent = '';
    const { error } = await sb.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: window.location.origin + window.location.pathname }
    });
    if (error && errEl) errEl.textContent = 'Sign-in failed. Try again.';
}

async function signOut() {
    await sb.auth.signOut();
    showNotification('Signed out.');
}

// ===== PRO / LICENSE =====
async function checkProStatus() {
    if (state.pro === true) { setPro(true); return; }
    setPro(false);
}

function setPro(isPro) {
    IS_PRO = isPro;
    const badge = document.getElementById('proBadge');
    const activeBox = document.getElementById('proActiveBox');
    const upgradeBox = document.getElementById('proUpgradeBox');
    if (badge) badge.classList.toggle('hidden', !isPro);
    if (activeBox) activeBox.classList.toggle('hidden', !isPro);
    if (upgradeBox) upgradeBox.classList.toggle('hidden', isPro);
}

async function activateLicenseKey() {
    const key = document.getElementById('licenseKeyInput').value.trim();
    if (!key) { showNotification('Please paste your license key.'); return; }
    const btn = document.getElementById('activateLicenseBtn');
    btn.textContent = 'Checking...'; btn.disabled = true;
    try {
        const res = await fetch(`https://api.lemonsqueezy.com/v1/licenses/activate?license_key=${encodeURIComponent(key)}&product_id=${LS_PRODUCT_ID}&instance_name=TactiPrint3D`, { method: 'POST' });
        const data = await res.json();
        if (data.activated === true || (data.license_key && data.license_key.status === 'active')) {
            state.pro = true;
            await saveToSupabase();
            setPro(true);
            showNotification('🎉 Pro activated! Enjoy unlimited everything.');
        } else {
            showNotification('Invalid or inactive license key. Check your purchase email.');
        }
    } catch (err) {
        showNotification('Could not verify key. Check your connection and try again.');
    }
    btn.textContent = 'Activate Pro'; btn.disabled = false;
}

// ===== FREE TIER LIMIT CHECKS =====
function checkLimit(type) {
    if (IS_PRO) return true;
    let count = 0, limit = 0, what = '';
    if (type === 'product') { count = state.inventory.length; limit = FREE_LIMITS.products; what = `${limit} products`; }
    if (type === 'spool') { count = state.filament.length; limit = FREE_LIMITS.spools; what = `${limit} filament spools`; }
    if (type === 'sale') { count = state.sales.length; limit = FREE_LIMITS.sales; what = `${limit} sales records`; }
    if (type === 'finance') { count = state.income.length + state.expenses.length; limit = FREE_LIMITS.financeEntries; what = `${limit} income/expense entries`; }
    if (count >= limit) {
        document.getElementById('upgradeDescription').textContent = `You've used ${count} of ${limit} free ${what}. Upgrade to Pro for unlimited.`;
        document.getElementById('upgradeModal').classList.remove('hidden');
        return false;
    }
    return true;
}

function getChartColors() {
    const s = getComputedStyle(document.documentElement);
    return { text: s.getPropertyValue('--chart-text').trim() || '#98989F', grid: s.getPropertyValue('--chart-grid').trim() || '#2C2C2E', accent: s.getPropertyValue('--accent-primary').trim() || '#1A2B4A', danger: s.getPropertyValue('--danger').trim() || '#FF453A', border: s.getPropertyValue('--bg-tertiary').trim() || '#2C2C2E' };
}
function todayStamp() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; }
function setDefaultDates() { const t = todayStamp(); ['expDate','incDate','newFilDate'].forEach(id => { const el = document.getElementById(id); if (el) el.value = t; }); }
function initTheme() { const t = localStorage.getItem('theme') || 'dark'; document.documentElement.setAttribute('data-theme', t); const tg = document.getElementById('themeToggle'); if (tg) { tg.checked = (t === 'light'); tg.addEventListener('change', () => { const n = tg.checked ? 'light' : 'dark'; document.documentElement.setAttribute('data-theme', n); localStorage.setItem('theme', n); renderSalesChart(); renderProfitChart(); renderExpensesChart(); }); } }

// ===== DATA FUNCTIONS =====
async function loadData() {
    if (!USER_ID) return;
    const overlay = document.getElementById('loadingOverlay');
    const isFirstLoad = !loadData.hasLoaded;
    if (overlay && isFirstLoad) overlay.classList.remove('hidden');
    try {
        const res = await fetch(`${SUPABASE_URL}/rest/v1/appdata?id=eq.${USER_ID}`, { headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` } });
        if (!res.ok) throw new Error('Network error');
        const rows = await res.json();
        if (rows && rows.length > 0) { applyState(rows[0].data || {}); }
        else { await createNewUser(); }
        recalculateDerived(); recalculateFinances(); renderAll();
        loadData.hasLoaded = true;
        if (overlay) overlay.classList.add('hidden');
        document.getElementById('loadingText').textContent = 'Loading your data...';
        document.getElementById('loadingError').classList.add('hidden');
    } catch (error) {
        console.error('Load error:', error);
        if (overlay && isFirstLoad) { document.getElementById('loadingText').textContent = "Couldn't load your data"; document.getElementById('loadingError').classList.remove('hidden'); }
        else { showNotification('Refresh failed. Showing last loaded data.'); }
    }
}

async function createNewUser() {
    const empty = { inventory: [], filament: [], products: [], colors: [], activeSpools: {}, sales: [], expenses: [], income: [], monthlyData: { labels: [], revenue: [], expenses: [], netProfit: [] }, ytdTotals: { revenue: 0, expenses: 0, netProfit: 0 } };
    const res = await fetch(`${SUPABASE_URL}/rest/v1/appdata`, {
        method: 'POST', headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json', 'Prefer': 'resolution=merge-duplicates' },
        body: JSON.stringify({ id: USER_ID, data: empty })
    });
    if (!res.ok) throw new Error('Failed to create account');
    applyState(empty);
}

async function saveToSupabase() {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/appdata?id=eq.${USER_ID}`, {
        method: 'PATCH', headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: state })
    });
    if (!res.ok) throw new Error('Save failed');
}

async function postAction(payload) {
    const backup = JSON.parse(JSON.stringify(state));
    try {
        processAction(payload);
        recalculateDerived(); recalculateFinances();
        await saveToSupabase();
        renderAll();
        return true;
    } catch (error) {
        state = backup; renderAll();
        showNotification('Save failed. Check your connection.');
        console.error('Save error:', error);
        return false;
    }
}

function processAction(payload) {
    switch(payload.action) {
        case 'printItem': handlePrintLocal(payload); break;
        case 'recordSale': handleSaleLocal(payload); break;
        case 'addFilament': handleAddFilamentLocal(payload); break;
        case 'removeSpool': handleRemoveSpoolLocal(payload); break;
        case 'setActiveSpool': handleSetActiveSpoolLocal(payload); break;
        case 'addProduct': handleAddProductLocal(payload); break;
        case 'editProduct': handleEditProductLocal(payload); break;
        case 'removeProduct': handleRemoveProductLocal(payload); break;
        case 'addExpense': handleAddExpenseLocal(payload); break;
        case 'removeExpense': handleRemoveExpenseLocal(payload); break;
        case 'addIncome': handleAddIncomeLocal(payload); break;
        case 'removeIncome': handleRemoveIncomeLocal(payload); break;
    }
}

function handlePrintLocal(p) {
    const item = state.inventory.find(i => i.product === p.product && i.color === p.color);
    if (item) { item.quantity = (Number(item.quantity) || 0) + p.qty; const sid = state.activeSpools[p.color] || ''; if (sid && item.weight) { const sp = state.filament.find(s => s.id === sid); if (sp) sp.grams = Math.max(0, (Number(sp.grams) || 0) - (Number(item.weight) * p.qty)); } }
}
function handleSaleLocal(p) {
    const item = state.inventory.find(i => i.product === p.product && i.color === p.color); if (item) item.quantity = Math.max(0, (Number(item.quantity) || 0) - p.qty);
    state.sales.push({ product: p.product, color: p.color, qty: p.qty, date: todayStamp(), price: Number(p.price) || 0 });
}
function handleAddFilamentLocal(p) {
    const sw = Number(p.spoolWeight) || 1000;
    state.filament.push({ id: p.spoolId, color: p.color, grams: p.grams !== undefined ? Number(p.grams) : sw, date: p.date, cost: Number(p.cost) || 0, brand: p.brand || 'ELEGOO', material: p.material || 'Matte PLA', purchaseLink: p.purchaseLink || '', spoolWeight: sw });
}
function handleRemoveSpoolLocal(p) {
    state.filament = state.filament.filter(s => s.id !== p.spoolId);
    Object.keys(state.activeSpools).forEach(c => { if (state.activeSpools[c] === p.spoolId) state.activeSpools[c] = ''; });
}
function handleSetActiveSpoolLocal(p) { state.activeSpools[p.color] = p.spoolId; }
function handleAddProductLocal(p) {
    state.inventory.push({ sku: p.sku || '', product: p.product || '', color: p.color || '', quantity: Number(p.quantity) || 0, weight: p.weight !== undefined ? Number(p.weight) : '', printTime: p.printTime || '', dimensions: p.dimensions || '', sellingPrice: p.sellingPrice !== undefined ? Number(p.sellingPrice) : '', packagingCost: p.packagingCost !== undefined ? Number(p.packagingCost) : 0, marketplaceFees: p.marketplaceFees !== undefined ? Number(p.marketplaceFees) : 0, status: (Number(p.quantity) > 0) ? 'In Stock' : 'Out of Stock', purchaseLink: p.purchaseLink || '' });
}
function handleEditProductLocal(p) {
    const oldSku = p.oldSku || p.sku; const item = state.inventory.find(i => String(i.sku) === String(oldSku));
    if (item) { if (p.sku !== undefined) item.sku = p.sku; if (p.product !== undefined) item.product = p.product; if (p.color !== undefined) item.color = p.color; if (p.quantity !== undefined) { item.quantity = Number(p.quantity) || 0; item.status = Number(p.quantity) > 0 ? 'In Stock' : 'Out of Stock'; } if (p.weight !== undefined) item.weight = Number(p.weight) || ''; if (p.printTime !== undefined) item.printTime = p.printTime; if (p.dimensions !== undefined) item.dimensions = p.dimensions; if (p.sellingPrice !== undefined) item.sellingPrice = Number(p.sellingPrice) || ''; if (p.packagingCost !== undefined) item.packagingCost = Number(p.packagingCost) || 0; if (p.marketplaceFees !== undefined) item.marketplaceFees = Number(p.marketplaceFees) || 0; if (p.purchaseLink !== undefined) item.purchaseLink = p.purchaseLink; }
}
function handleRemoveProductLocal(p) { state.inventory = state.inventory.filter(i => String(i.sku) !== String(p.sku)); }
function handleAddExpenseLocal(p) { state.expenses.push({ date: p.date, category: p.category, description: p.description, amount: Number(p.amount) || 0 }); }
function handleRemoveExpenseLocal(p) { const r = p.rowData; const i = state.expenses.findIndex(e => String(e.date).trim() === String(r.date).trim() && String(e.description).trim() === String(r.description).trim() && Number(e.amount).toFixed(2) === Number(r.amount).toFixed(2)); if (i !== -1) state.expenses.splice(i, 1); }
function handleAddIncomeLocal(p) { state.income.push({ date: p.date, description: p.description, amount: Number(p.amount) || 0 }); }
function handleRemoveIncomeLocal(p) { const r = p.rowData; const i = state.income.findIndex(e => String(e.date).trim() === String(r.date).trim() && String(e.description).trim() === String(r.description).trim() && Number(e.amount).toFixed(2) === Number(r.amount).toFixed(2)); if (i !== -1) state.income.splice(i, 1); }

function recalculateDerived() {
    const ps = new Set(); state.inventory.forEach(i => ps.add(i.product)); state.products = Array.from(ps);
    const cs = new Set(); state.filament.forEach(s => cs.add(s.color)); state.colors = Array.from(cs);
}
function recalculateFinances() {
    const mm = {}; let tr = 0, te = 0;
    state.income.forEach(i => { const m = getMonthFromDate(i.date); if (!m) return; if (!mm[m]) mm[m] = { rev: 0, exp: 0 }; mm[m].rev += Number(i.amount) || 0; tr += Number(i.amount) || 0; });
    state.expenses.forEach(e => { const m = getMonthFromDate(e.date); if (!m) return; if (!mm[m]) mm[m] = { rev: 0, exp: 0 }; mm[m].exp += Number(e.amount) || 0; te += Number(e.amount) || 0; });
    state.monthlyData = { labels: [], revenue: [], expenses: [], netProfit: [] };
    Object.keys(mm).sort().forEach(m => { const d = new Date(m + '-01T00:00:00'); state.monthlyData.labels.push(d.toLocaleString('default', { month: 'short', year: 'numeric' })); state.monthlyData.revenue.push(mm[m].rev); state.monthlyData.expenses.push(mm[m].exp); state.monthlyData.netProfit.push(mm[m].rev - mm[m].exp); });
    state.ytdTotals = { revenue: tr, expenses: te, netProfit: tr - te };
}
function getMonthFromDate(d) { if (!d) return ''; const dt = new Date(d); if (!isNaN(dt.getTime())) return dt.getFullYear() + '-' + ('0' + (dt.getMonth()+1)).slice(-2); const p = String(d).split(/[/\-]/); if (p.length === 3) { let y, m; if (p[0].length === 4) { y = p[0]; m = p[1]; } else { y = p[2]; m = p[0]; } if (m && m.length === 1) m = '0' + m; if (y && y.length === 2) y = '20' + y; if (y && m) return y + '-' + m; } return ''; }

function applyState(r) { state.inventory = r.inventory || []; state.filament = r.filament || []; state.products = r.products || []; state.colors = r.colors || []; state.activeSpools = r.activeSpools || {}; state.sales = r.sales || []; state.expenses = r.expenses || []; state.income = r.income || []; state.monthlyData = r.monthlyData || { labels: [], revenue: [], expenses: [], netProfit: [] }; state.ytdTotals = r.ytdTotals || { revenue: 0, expenses: 0, netProfit: 0 }; state.pro = r.pro === true; }
function renderAll() { renderDashboard(); renderInventory(); renderFilament(); renderFinances(); populateDropdowns(); updatePrintStatus(); updateSalesStatus(); }

function initRouter() {
    const topNav = document.getElementById('topNavLinks'); const mobileMenuLinks = document.getElementById('mobileMenuLinks');
    const pages = [ { name: 'Dashboard', icon: '<path d="M3 12L12 3l9 9M5 10v10h4v-6h6v6h4V10"/>' }, { name: 'Inventory', icon: '<path d="M21 8L12 3 3 8m18 0l-9 5m9-5v8l-9 5m0-8L3 8m9 5v8"/>' }, { name: 'Print', icon: '<path d="M12 5v14m-7-7h14"/>' }, { name: 'Sales', icon: '<path d="M3 3v18h18M7 14l4-4 4 4 5-5"/>' }, { name: 'Filament', icon: '<path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2zm0 18a8 8 0 1 1 8-8 8 8 0 0 1-8 8z"/><path d="M12 6v6l4 2"/>' }, { name: 'Finances', icon: '<path d="M12 1v22M17 5H9.5a3.5 3.5 0 1 0 0 7h5a3.5 3.5 0 1 1 0 7H6"/>' }, { name: 'Printer', icon: '<path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5"/><path d="M2 12l10 5 10-5"/>' } ];
    pages.forEach(p => { const b = document.createElement('button'); b.className = 'nav-link'; b.textContent = p.name; b.dataset.page = p.name.toLowerCase(); b.addEventListener('click', () => navigateTo(p.name.toLowerCase())); topNav.appendChild(b); });
    const mp = [...pages, { name: 'Settings', icon: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>' }];
    mp.forEach(p => { const b = document.createElement('button'); b.className = 'menu-link'; b.dataset.page = p.name.toLowerCase(); b.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${p.icon}</svg><span>${p.name}</span>`; b.addEventListener('click', () => { closeMenu(); navigateTo(p.name.toLowerCase()); }); mobileMenuLinks.appendChild(b); });
    document.getElementById('settingsBtn').addEventListener('click', () => navigateTo('settings'));
}
function openMenu() { document.getElementById('mobileMenu').classList.add('open'); document.body.style.overflow = 'hidden'; }
function closeMenu() { document.getElementById('mobileMenu').classList.remove('open'); document.body.style.overflow = ''; }
function navigateTo(id) { document.querySelectorAll('.page').forEach(p => p.classList.remove('active')); document.querySelectorAll('.nav-link, .menu-link').forEach(n => n.classList.remove('active')); document.getElementById(`page-${id}`).classList.add('active'); document.querySelectorAll(`[data-page="${id}"]`).forEach(n => n.classList.add('active')); window.scrollTo(0, 0); if (id === 'dashboard') renderSalesChart(); if (id === 'finances') { renderProfitChart(); renderExpensesChart(); } if (id === 'printer') updatePrinterPage(); }
function isPageActive(id) { const el = document.getElementById(`page-${id}`); return !!el && el.classList.contains('active'); }
function emptyStateGraphic(icon, title, subtitle) { return `<div class="empty-state-graphic"><div class="empty-state-icon"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${icon}</svg></div><p class="empty-state-title">${title}</p>${subtitle ? `<p class="empty-state-subtitle">${subtitle}</p>` : ''}</div>`; }

function recordUndo(d, u) { lastAction = { description: d, undoPayloads: u }; const b = document.getElementById('undoBtn'); if (b) b.classList.remove('hidden'); }
function clearUndo() { lastAction = null; lastPrintAction = null; lastSaleAction = null; const b = document.getElementById('undoBtn'); if (b) b.classList.add('hidden'); const pu = document.getElementById('printUndoBtn'); if (pu) { pu.classList.add('hidden'); pu.disabled = false; pu.textContent = 'Undo'; } const su = document.getElementById('salesUndoBtn'); if (su) { su.classList.add('hidden'); su.disabled = false; su.textContent = 'Undo'; } const ps = document.getElementById('printSuccess'); if (ps) ps.classList.add('hidden'); const ss = document.getElementById('salesSuccess'); if (ss) ss.classList.add('hidden'); }
async function executeUndo() { if (!lastAction) return; const { description, undoPayloads } = lastAction; showNotification(`Undoing: ${description}`); for (const p of undoPayloads) { await postAction(p); } showNotification(`Undid: ${description}`); clearUndo(); }

function updatePrinterPage() { const iframe = document.getElementById('printerIframe'); const link = document.getElementById('printerInterfaceLink'); if (iframe) iframe.src = PRINTER_IP ? PRINTER_IP + '/' : 'about:blank'; if (link) link.href = PRINTER_IP ? PRINTER_IP + '/' : '#'; }

function renderDashboard() {
    const ti = state.inventory.reduce((s, i) => s + (Number(i.quantity) || 0), 0); const oos = state.inventory.filter(i => Number(i.quantity) === 0).length;
    const as = state.filament.filter(s => Object.values(state.activeSpools).includes(s.id)).length; const fr = state.filament.reduce((s, sp) => s + (Number(sp.grams) || 0), 0);
    document.getElementById('invTotal').textContent = ti; document.getElementById('invOutOfStock').textContent = oos; document.getElementById('filTotal').textContent = as; document.getElementById('filRemaining').textContent = fr;
    const ts = state.sales.reduce((s, x) => s + (Number(x.qty) || 0), 0); const psc = {}; state.sales.forEach(s => { psc[s.product] = (psc[s.product] || 0) + (Number(s.qty) || 0); }); const tp = Object.keys(psc).length > 0 ? Object.keys(psc).reduce((a, b) => psc[a] > psc[b] ? a : b) : '-';
    const tr = state.income.reduce((s, i) => s + (Number(i.amount) || 0), 0); const sc = state.sales.length; const aov = sc > 0 ? (tr / sc) : 0;
    const e1 = document.getElementById('dashTotalSales'); const e2 = document.getElementById('dashTopProduct'); const e3 = document.getElementById('dashAOV'); if (e1) e1.textContent = ts; if (e2) e2.textContent = tp; if (e3) e3.textContent = `$${aov.toFixed(2)}`;
    const al = document.getElementById('alertsList'); if (!al) return; al.innerHTML = '';
    const zi = state.inventory.filter(i => Number(i.quantity) === 0); const ls = state.filament.filter(s => Object.values(state.activeSpools).includes(s.id) && (Number(s.grams) || 0) < 100);
    if (zi.length === 0 && ls.length === 0) { al.innerHTML = '<p class="stat-label">Everything looks good.</p>'; } else { zi.forEach(i => { al.innerHTML += `<div class="alert-item"><span><strong>${i.product}</strong> (${i.color})</span><span class="alert-badge out">Out of Stock</span></div>`; }); ls.forEach(sp => { al.innerHTML += `<div class="alert-item"><span>Spool <strong>${sp.id}</strong> (${sp.color})</span><span class="alert-badge low">Low: ${sp.grams}g</span></div>`; }); }
    if (isPageActive('dashboard')) renderSalesChart();
}
function renderSalesChart() { const ctx = document.getElementById('salesChart')?.getContext('2d'); if (!ctx) return; const c = getChartColors(); const ps = {}; state.sales.forEach(s => { ps[s.product] = (ps[s.product] || 0) + s.qty; }); if (salesChartInstance) salesChartInstance.destroy(); salesChartInstance = new Chart(ctx, { type: 'bar', data: { labels: Object.keys(ps), datasets: [{ label: 'Units Sold', data: Object.values(ps), backgroundColor: c.accent, borderRadius: 4 }] }, options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { y: { ticks: { color: c.text }, grid: { color: c.grid } }, x: { ticks: { color: c.text }, grid: { display: false } } } } }); }
function renderInventory(q = '') { const tb = document.getElementById('inventoryTableBody'); tb.innerHTML = ''; const f = state.inventory.filter(i => (i.product||'').toLowerCase().includes(q.toLowerCase()) || (i.color||'').toLowerCase().includes(q.toLowerCase()) || (i.sku||'').toLowerCase().includes(q.toLowerCase())); if (state.inventory.length === 0) { tb.innerHTML = `<tr><td colspan="10">${emptyStateGraphic('<path d="M21 8L12 3 3 8m18 0l-9 5m9-5v8l-9 5m0-8L3 8m9 5v8"/>', 'No inventory yet', 'Tap "Add Product" to create your first item.')}</td></tr>`; return; } if (f.length === 0) { tb.innerHTML = `<tr><td colspan="10">${emptyStateGraphic('<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>', 'No matching items', 'Try a different SKU, product, or color.')}</td></tr>`; return; } const e = (v) => encodeURIComponent(v || ''); f.forEach(item => { const tr = document.createElement('tr'); const qty = Number(item.quantity) || 0; const oos = qty === 0; const price = item.sellingPrice ? `$${Number(item.sellingPrice).toFixed(2)}` : ''; const st = item.status || (oos ? 'Out of Stock' : 'In Stock'); tr.innerHTML = `<td>${item.sku||''}</td><td>${item.product||''}</td><td>${item.color||''}</td><td class="${oos?'warning-text':''}">${oos?'0 (Out)':qty}</td><td>${item.weight?item.weight+'g':''}</td><td>${item.printTime||''}</td><td>${item.dimensions||''}</td><td>${price}</td><td>${st}</td><td><div class="row-actions"><button class="btn-edit-row" data-action="editProduct" data-sku="${e(item.sku)}" data-product="${e(item.product)}" data-color="${e(item.color)}" data-qty="${qty}" data-weight="${item.weight||''}" data-printtime="${e(item.printTime)}" data-dimensions="${e(item.dimensions)}" data-price="${item.sellingPrice||''}" data-packaging="${item.packagingCost||''}" data-fees="${item.marketplaceFees||''}" data-link="${e(item.purchaseLink)}">Edit</button><button class="btn-delete-row" data-action="removeProduct" data-sku="${e(item.sku)}">Delete</button></div></td>`; tb.appendChild(tr); }); }
function renderFilament() { const g = document.getElementById('filamentGrid'); g.innerHTML = ''; if (state.filament.length === 0) { g.innerHTML = emptyStateGraphic('<path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2zm0 18a8 8 0 1 1 8-8 8 8 0 0 1-8 8z"/><path d="M12 6v6l4 2"/>', 'No spools yet', 'Tap "Add Filament" to register your first spool.'); return; } state.filament.forEach(sp => { const grams = Number(sp.grams) || 0; const isLow = grams < 100; const isActive = Object.values(state.activeSpools).includes(sp.id); const fw = Number(sp.spoolWeight) || (grams > 1000 ? Math.ceil(grams/1000)*1000 : 1000); const pct = Math.max(0, Math.min(100, (grams/fw)*100)); const cost = Number(sp.cost) || 0; const c = document.createElement('div'); c.className = 'spool-card'; c.innerHTML = `<div class="spool-color-dot" style="background-color: ${getHexColor(sp.color)};"></div><div class="spool-info"><span>ID:</span> <strong>${sp.id||'N/A'}</strong></div><div class="spool-info"><span>Color:</span> <strong>${sp.color||'Unknown'}</strong></div><div class="spool-info"><span>Remaining:</span> <strong>${grams} g ${isLow?'(Low)':''}</strong></div><div class="progress-track"><div class="progress-fill ${isLow?'low':''}" style="width: ${pct}%;"></div></div><div class="spool-info"><span>Purchased:</span> <strong>${formatDate(sp.date)}</strong></div><div class="spool-info"><span>Cost/kg:</span> <strong>$${cost.toFixed(2)}</strong></div>${sp.purchaseLink?`<div class="spool-info"><span>Reorder:</span> <a href="${sp.purchaseLink}" target="_blank" style="color: var(--accent-text); text-decoration: none; font-weight: 500;">Buy Again ↗</a></div>`:''}<div class="spool-info" style="margin-top: 0.8rem; display: flex; justify-content: space-between; align-items: center;"><span class="status-badge status-${isActive?'active':'inactive'}">${isActive?'Active':'Inactive'}</span><button class="btn-delete-row btn-remove-spool" data-spool-id="${sp.id}">Remove</button></div>`; g.appendChild(c); }); }
function renderFinances() { const r = document.getElementById('ytdRevenue'), e = document.getElementById('ytdExpenses'), p = document.getElementById('ytdProfit'); if (r) r.textContent = `$${state.ytdTotals.revenue.toFixed(2)}`; if (e) e.textContent = `$${state.ytdTotals.expenses.toFixed(2)}`; if (p) { const pr = state.ytdTotals.netProfit; p.textContent = `$${pr.toFixed(2)}`; p.style.color = pr < 0 ? 'var(--danger)' : 'var(--success)'; } const et = document.getElementById('expensesTableBody'); if (et) { et.innerHTML = ''; if (state.expenses.length === 0) { et.innerHTML = `<tr><td colspan="5">${emptyStateGraphic('<rect x="1" y="4" width="22" height="16" rx="2"/><line x1="1" y1="10" x2="23" y2="10"/>', 'No expenses yet', 'Log your first expense.')}</td></tr>`; } else { state.expenses.slice().reverse().forEach(x => { const eD = encodeURIComponent(x.description), eC = encodeURIComponent(x.category); et.innerHTML += `<tr><td>${formatDate(x.date)}</td><td>${x.category}</td><td>${x.description}</td><td>$${Number(x.amount).toFixed(2)}</td><td><div class="row-actions"><button class="btn-edit-row" data-action="editExpense" data-date="${x.date}" data-cat="${eC}" data-desc="${eD}" data-amt="${x.amount}">Edit</button><button class="btn-delete-row" data-action="removeExpense" data-date="${x.date}" data-desc="${eD}" data-amt="${x.amount}">Delete</button></div></td></tr>`; }); } } const it = document.getElementById('incomeTableBody'); if (it) { it.innerHTML = ''; if (state.income.length === 0) { it.innerHTML = `<tr><td colspan="4">${emptyStateGraphic('<path d="M12 1v22M17 5H9.5a3.5 3.5 0 1 0 0 7h5a3.5 3.5 0 1 1 0 7H6"/>', 'No income yet', 'Sales and other income will appear here.')}</td></tr>`; } else { state.income.slice().reverse().forEach(x => { const eD = encodeURIComponent(x.description); it.innerHTML += `<tr><td>${formatDate(x.date)}</td><td>${x.description}</td><td>$${Number(x.amount).toFixed(2)}</td><td><div class="row-actions"><button class="btn-edit-row" data-action="editIncome" data-date="${x.date}" data-desc="${eD}" data-amt="${x.amount}">Edit</button><button class="btn-delete-row" data-action="removeIncome" data-date="${x.date}" data-desc="${eD}" data-amt="${x.amount}">Delete</button></div></td></tr>`; }); } } if (isPageActive('finances')) { renderProfitChart(); renderExpensesChart(); } }
function renderProfitChart() { const ctx = document.getElementById('profitChart')?.getContext('2d'); if (!ctx) return; const c = getChartColors(); const { labels, revenue, expenses } = state.monthlyData; if (profitChartInstance) profitChartInstance.destroy(); profitChartInstance = new Chart(ctx, { type: 'bar', data: { labels: labels, datasets: [{ label: 'Revenue', data: revenue, backgroundColor: c.accent, borderRadius: 4 }, { label: 'Expenses', data: expenses, backgroundColor: c.danger, borderRadius: 4 }] }, options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { labels: { color: c.text } } }, scales: { y: { ticks: { color: c.text, callback: function(v) { return '$' + v; } }, grid: { color: c.grid } }, x: { ticks: { color: c.text }, grid: { display: false } } } } }); }
function renderExpensesChart() { const ctx = document.getElementById('expensesChart')?.getContext('2d'); if (!ctx) return; const c = getChartColors(); const ct = {}; state.expenses.forEach(e => { ct[e.category] = (ct[e.category] || 0) + Number(e.amount); }); if (expensesChartInstance) expensesChartInstance.destroy(); expensesChartInstance = new Chart(ctx, { type: 'doughnut', data: { labels: Object.keys(ct), datasets: [{ data: Object.values(ct), backgroundColor: [c.accent, c.text, '#5E6AD2', c.danger, c.border], borderColor: c.border, borderWidth: 2 }] }, options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'bottom', labels: { color: c.text } } } } }); }
function populateDropdowns() { ['printProduct','salesProduct'].forEach(id => { const s = document.getElementById(id); if (!s) return; s.innerHTML = ''; state.products.forEach(p => s.innerHTML += `<option value="${p}">${p}</option>`); }); ['printColor','salesColor'].forEach(id => { const s = document.getElementById(id); if (!s) return; s.innerHTML = ''; state.colors.forEach(c => s.innerHTML += `<option value="${c}">${c}</option>`); }); const dl = document.getElementById('colorOptions'); if (dl) { dl.innerHTML = ''; state.colors.forEach(c => dl.innerHTML += `<option value="${c}">`); } const sg = document.getElementById('activeSpoolsGrid'); if (sg) { sg.innerHTML = ''; if (state.colors.length === 0) { sg.innerHTML = '<p class="stat-label" style="grid-column: 1 / -1; text-align: center;">Add filament to see active spool controls.</p>'; } else { state.colors.forEach(color => { const ca = state.activeSpools[color] || ''; const sp = state.filament.filter(s => s.color === color && s.grams > 0); const gp = document.createElement('div'); gp.className = 'form-group'; const lb = document.createElement('label'); lb.textContent = color.replace(/^Matte\s+/i, ''); gp.appendChild(lb); const sl = document.createElement('select'); sl.className = 'select-input'; sl.dataset.color = color; if (sp.length === 0) { sl.innerHTML = '<option value="">No spools available</option>'; } else { sp.forEach(s => { const sel = ca === s.id; sl.innerHTML += `<option value="${s.id}" ${sel?'selected':''}>${s.id} (${s.grams}g)</option>`; }); if (sp.length === 1 && !ca) { state.activeSpools[color] = sp[0].id; postAction({ action: 'setActiveSpool', color, spoolId: sp[0].id }); } } const cp = ca; sl.addEventListener('change', async (e) => { const ns = e.target.value; await postAction({ action: 'setActiveSpool', color, spoolId: ns }); if (ns !== cp) recordUndo(`Changed ${color} active spool`, [{ action: 'setActiveSpool', color, spoolId: cp }]); showNotification(`${color} active spool updated.`); }); gp.appendChild(sl); sg.appendChild(gp); }); } } }
function parsePrintTimeHours(pt) { if (pt === undefined || pt === null || pt === '') return 0; if (typeof pt === 'number') return pt; const s = String(pt).toLowerCase().trim(); if (/^\d+(\.\d+)?$/.test(s)) return parseFloat(s); let h = 0; const hm = s.match(/(\d+(?:\.\d+)?)\s*(?:h|hr|hrs|hour|hours)/); const mm = s.match(/(\d+)\s*(?:m|min|mins|minutes)\b/); if (hm) h += parseFloat(hm[1]); if (mm) h += parseInt(mm[1], 10) / 60; return h; }
function calculateElectricityCost(h) { return h * PRINTER_KWH_PER_HOUR * ELECTRICITY_RATE; }
function getWasteAdjustedCost(mc) { return mc * (1 + WASTE_FACTOR / 100); }

function updatePrintStatus() { const p = document.getElementById('printProduct')?.value, c = document.getElementById('printColor')?.value, se = document.getElementById('printStatusStock'), we = document.getElementById('printStatusWeight'), ee = document.getElementById('printStatusElec'), pe = document.getElementById('printStatusSpool'), ge = document.getElementById('printStatusGrams'); if (!p || !c || !se) return; const it = state.inventory.find(i => i.product === p && i.color === c); if (it) { se.textContent = it.quantity; we.textContent = it.weight ? `${it.weight}g` : '-'; if (ee) { const h = parsePrintTimeHours(it.printTime); ee.textContent = h > 0 ? `$${calculateElectricityCost(h).toFixed(2)}` : '-'; } } else { se.textContent = '0'; we.textContent = '-'; if (ee) ee.textContent = '-'; } const si = state.activeSpools[c] || ''; const sp = state.filament.find(s => s.id === si); if (sp) { pe.textContent = sp.id; ge.textContent = `${sp.grams}g`; } else { pe.textContent = '-'; ge.textContent = '-'; } }

function updateSalesStatus() {
    const p = document.getElementById('salesProduct')?.value, c = document.getElementById('salesColor')?.value, se = document.getElementById('salesStatusStock'), pe = document.getElementById('salesStatusPrice'), ce = document.getElementById('salesStatusCost'), ee = document.getElementById('salesStatusElec'), fe = document.getElementById('salesStatusProfit');
    const pgEl = document.getElementById('salesStatusPackaging'), feeEl = document.getElementById('salesStatusFees'), mgEl = document.getElementById('salesStatusMargin'), phEl = document.getElementById('salesStatusPerHour');
    if (!p || !c || !se) return;
    const it = state.inventory.find(i => i.product === p && i.color === c);
    if (it) {
        se.textContent = it.quantity;
        const price = Number(it.sellingPrice) || 0;
        pe.textContent = price ? `$${price.toFixed(2)}` : '-';
        let material = 0;
        const si = state.activeSpools[c] || '';
        const sp = state.filament.find(s => s.id === si);
        if (sp && it.weight) { const cpg = (Number(sp.cost) / 1000) || 0; material = getWasteAdjustedCost(cpg * Number(it.weight)); ce.textContent = `$${material.toFixed(2)}`; }
        else { ce.textContent = '-'; }
        const h = parsePrintTimeHours(it.printTime);
        const elec = calculateElectricityCost(h);
        if (ee) ee.textContent = h > 0 ? `$${elec.toFixed(2)}` : '-';
        let packaging = 0, fees = 0;
        if (IS_PRO) {
            packaging = Number(it.packagingCost) || 0;
            fees = price * ((Number(it.marketplaceFees) || 0) / 100);
            if (pgEl) pgEl.textContent = `$${packaging.toFixed(2)}`;
            if (feeEl) feeEl.textContent = `$${fees.toFixed(2)}`;
        } else {
            if (pgEl) pgEl.textContent = '🔒 Pro';
            if (feeEl) feeEl.textContent = '🔒 Pro';
        }
        const profit = price - material - elec - (IS_PRO ? packaging + fees : 0);
        fe.textContent = price ? `$${profit.toFixed(2)}` : '-';
        if (mgEl) { if (IS_PRO && price > 0) { mgEl.textContent = `${((profit / price) * 100).toFixed(1)}%`; } else { mgEl.textContent = '🔒 Pro'; } }
        if (phEl) { if (IS_PRO && h > 0) { phEl.textContent = `$${(profit / h).toFixed(2)}`; } else { phEl.textContent = '🔒 Pro'; } }
    } else {
        se.textContent = '0'; pe.textContent = '-'; ce.textContent = '-'; fe.textContent = '-'; if (ee) ee.textContent = '-'; if (pgEl) pgEl.textContent = '-'; if (feeEl) feeEl.textContent = '-'; if (mgEl) mgEl.textContent = '-'; if (phEl) phEl.textContent = '-';
    }
}

function exportToCSV(data, filename) { if (!data || data.length === 0) { showNotification('Nothing to export yet.'); return; } const headers = Object.keys(data[0]); const esc = (v) => { const s = (v === undefined || v === null) ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }; const rows = data.map(r => headers.map(h => esc(r[h])).join(',')); const csv = [headers.join(','), ...rows].join('\n'); const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' }); const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url; link.download = filename; document.body.appendChild(link); link.click(); document.body.removeChild(link); URL.revokeObjectURL(url); showNotification(`${filename} downloaded.`); }

function initEventListeners() {
    const retryBtn = document.getElementById('retryLoadBtn');
    if (retryBtn) retryBtn.addEventListener('click', () => { document.getElementById('loadingError').classList.add('hidden'); document.getElementById('loadingText').textContent = 'Loading your data...'; loadData(); });

    document.getElementById('googleSignInBtn').addEventListener('click', signInWithGoogle);
    document.getElementById('signOutBtn').addEventListener('click', signOut);
    document.getElementById('activateLicenseBtn').addEventListener('click', activateLicenseKey);

    const um = document.getElementById('upgradeModal');
    document.getElementById('dismissUpgradeBtn').addEventListener('click', () => um.classList.add('hidden'));
    um.addEventListener('click', (e) => { if (e.target === um) um.classList.add('hidden'); });

    document.querySelectorAll('[data-action]').forEach(b => b.addEventListener('click', (e) => { if(!e.currentTarget.dataset.nav) navigateTo(e.currentTarget.dataset.action); }));
    document.querySelectorAll('[data-nav]').forEach(b => b.addEventListener('click', (e) => navigateTo(e.currentTarget.dataset.nav)));
    const bl = document.getElementById('brandLogoLink'); if (bl) bl.addEventListener('click', () => navigateTo('dashboard'));

    document.getElementById('menuBtn').addEventListener('click', openMenu);
    document.getElementById('closeMenuBtn').addEventListener('click', closeMenu);
    const mm = document.getElementById('mobileMenu'); mm.addEventListener('click', (e) => { if (e.target === mm) closeMenu(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeMenu(); document.querySelectorAll('.modal-overlay:not(.hidden)').forEach(m => m.classList.add('hidden')); } });

    document.getElementById('undoBtn').addEventListener('click', () => { if (!lastAction) return; document.getElementById('undoDescription').textContent = lastAction.description; document.getElementById('undoConfirmModal').classList.remove('hidden'); });
    const uc = document.getElementById('undoConfirmModal'); document.getElementById('cancelUndoBtn').addEventListener('click', () => uc.classList.add('hidden')); uc.addEventListener('click', (e) => { if (e.target === uc) uc.classList.add('hidden'); });
    document.getElementById('confirmUndoBtn').addEventListener('click', async () => { uc.classList.add('hidden'); await executeUndo(); });

    const ei = document.getElementById('exportIncomeBtn'); if (ei) ei.addEventListener('click', () => exportToCSV(state.income, `tactiprint-income-${todayStamp()}.csv`));
    const ex = document.getElementById('exportExpensesBtn'); if (ex) ex.addEventListener('click', () => exportToCSV(state.expenses, `tactiprint-expenses-${todayStamp()}.csv`));

    document.getElementById('refreshBtn').addEventListener('click', async () => { showNotification('Refreshing data...'); await loadData(); });
    document.getElementById('inventorySearch').addEventListener('input', (e) => renderInventory(e.target.value));

    document.getElementById('printProduct').addEventListener('change', updatePrintStatus);
    document.getElementById('printColor').addEventListener('change', updatePrintStatus);
    document.getElementById('salesProduct').addEventListener('change', updateSalesStatus);
    document.getElementById('salesColor').addEventListener('change', updateSalesStatus);

    document.body.addEventListener('click', async (e) => {
        if (e.target.classList.contains('btn-remove-spool')) { const b = e.target; if (b.disabled) return; const sid = b.dataset.spoolId; const sd = state.filament.find(s => s.id === sid); b.textContent = 'Deleting...'; b.disabled = true; showNotification('Removing spool...'); const s = await postAction({ action: 'removeSpool', spoolId: sid }); if (s && sd) recordUndo(`Removed spool ${sid}`, [{ action: 'addFilament', color: sd.color, brand: sd.brand, material: sd.material, cost: sd.cost, date: sd.date, spoolId: sd.id, grams: sd.grams, purchaseLink: sd.purchaseLink, spoolWeight: sd.spoolWeight }]); showNotification(`Spool ${sid} removed.`); }
        else if (e.target.classList.contains('btn-edit-row')) { const b = e.target;
            if (b.dataset.action === 'editIncome') { editingIncome = { date: b.dataset.date, description: decodeURIComponent(b.dataset.desc || ''), amount: parseFloat(b.dataset.amt || 0) }; document.getElementById('editIncDate').value = editingIncome.date; document.getElementById('editIncDescription').value = editingIncome.description; document.getElementById('editIncAmount').value = editingIncome.amount; document.getElementById('editIncomeModal').classList.remove('hidden'); }
            else if (b.dataset.action === 'editProduct') { editingProduct = { sku: decodeURIComponent(b.dataset.sku || ''), product: decodeURIComponent(b.dataset.product || ''), color: decodeURIComponent(b.dataset.color || ''), quantity: parseFloat(b.dataset.qty || 0), weight: parseFloat(b.dataset.weight || 0), printTime: decodeURIComponent(b.dataset.printtime || ''), dimensions: decodeURIComponent(b.dataset.dimensions || ''), sellingPrice: parseFloat(b.dataset.price || 0), packagingCost: parseFloat(b.dataset.packaging || 0), marketplaceFees: parseFloat(b.dataset.fees || 0), purchaseLink: decodeURIComponent(b.dataset.link || '') }; document.getElementById('editProdSku').value = editingProduct.sku; document.getElementById('editProdProduct').value = editingProduct.product; document.getElementById('editProdColor').value = editingProduct.color || ''; document.getElementById('editProdQty').value = editingProduct.quantity; document.getElementById('editProdWeight').value = editingProduct.weight || ''; document.getElementById('editProdPrintTime').value = editingProduct.printTime; document.getElementById('editProdDimensions').value = editingProduct.dimensions; document.getElementById('editProdPrice').value = editingProduct.sellingPrice || ''; document.getElementById('editProdPackaging').value = editingProduct.packagingCost || ''; document.getElementById('editProdFees').value = editingProduct.marketplaceFees || ''; document.getElementById('editProdLink').value = editingProduct.purchaseLink || ''; document.getElementById('editProductModal').classList.remove('hidden'); }
            else { editingExpense = { date: b.dataset.date, category: decodeURIComponent(b.dataset.cat || ''), description: decodeURIComponent(b.dataset.desc || ''), amount: parseFloat(b.dataset.amt || 0) }; document.getElementById('editExpDate').value = editingExpense.date; const cs = document.getElementById('editExpCategory'); if (editingExpense.category && !Array.from(cs.options).some(o => o.value === editingExpense.category)) { const o = document.createElement('option'); o.value = editingExpense.category; o.textContent = editingExpense.category; cs.appendChild(o); } cs.value = editingExpense.category; document.getElementById('editExpDescription').value = editingExpense.description; document.getElementById('editExpAmount').value = editingExpense.amount; document.getElementById('editExpenseModal').classList.remove('hidden'); }
        }
        else if (e.target.classList.contains('btn-delete-row') && !e.target.dataset.spoolId) { const b = e.target; if (b.disabled) return; const act = b.dataset.action;
            if (act === 'removeProduct') { const sku = decodeURIComponent(b.dataset.sku || ''); const p = state.inventory.find(i => String(i.sku || '') === String(sku)); b.textContent = 'Deleting...'; b.disabled = true; showNotification('Removing product...'); const s = await postAction({ action: 'removeProduct', sku }); if (s && p) recordUndo(`Removed ${p.product || sku}`, [{ action: 'addProduct', sku: p.sku || '', product: p.product || '', color: p.color || '', quantity: p.quantity || 0, weight: p.weight || '', printTime: p.printTime || '', dimensions: p.dimensions || '', sellingPrice: p.sellingPrice || '', packagingCost: p.packagingCost || 0, marketplaceFees: p.marketplaceFees || 0, purchaseLink: p.purchaseLink || '' }]); showNotification('Product removed.'); b.textContent = 'Delete'; b.disabled = false; }
            else { const rd = { date: b.dataset.date || '', description: decodeURIComponent(b.dataset.desc || ''), amount: parseFloat(b.dataset.amt || 0) }; let snap = null; if (act === 'removeExpense') snap = state.expenses.find(x => String(x.date||'').trim() === String(rd.date).trim() && String(x.description||'').trim() === String(rd.description).trim()); else snap = state.income.find(x => String(x.date||'').trim() === String(rd.date).trim() && String(x.description||'').trim() === String(rd.description).trim()); b.textContent = 'Deleting...'; b.disabled = true; showNotification('Deleting entry...'); const s = await postAction({ action: act, rowData: rd }); if (s && snap) { if (act === 'removeExpense') recordUndo(`Deleted expense: ${snap.description}`, [{ action: 'addExpense', date: snap.date, category: snap.category, description: snap.description, amount: snap.amount }]); else recordUndo(`Deleted income: ${snap.description}`, [{ action: 'addIncome', date: snap.date, description: snap.description, amount: snap.amount }]); } showNotification('Entry deleted.'); }
        }
    });

    const eem = document.getElementById('editExpenseModal');
    document.getElementById('closeEditExpenseModalBtn').addEventListener('click', () => eem.classList.add('hidden'));
    document.getElementById('cancelEditExpenseBtn').addEventListener('click', () => eem.classList.add('hidden'));
    eem.addEventListener('click', (e) => { if (e.target === eem) eem.classList.add('hidden'); });
    document.getElementById('saveEditExpenseBtn').addEventListener('click', async (e) => { const b = e.currentTarget; if (b.disabled || !editingExpense) return; if (!checkLimit('finance')) return; const od = { date: editingExpense.date, description: editingExpense.description, amount: editingExpense.amount }; const nd = { date: document.getElementById('editExpDate').value, category: document.getElementById('editExpCategory').value, description: document.getElementById('editExpDescription').value, amount: parseFloat(document.getElementById('editExpAmount').value) }; if(!nd.date || !nd.category || !nd.description || !nd.amount) { showNotification('Please fill out all fields.'); return; } b.textContent = 'Saving...'; b.disabled = true; showNotification('Updating expense...'); eem.classList.add('hidden'); await postAction({ action: 'removeExpense', rowData: od }); const s = await postAction({ action: 'addExpense', ...nd }); if (s) recordUndo(`Edited expense: ${nd.description}`, [{ action: 'removeExpense', rowData: { date: nd.date, description: nd.description, amount: nd.amount } }, { action: 'addExpense', date: od.date, category: od.category, description: od.description, amount: od.amount }]); showNotification('Expense updated.'); b.textContent = 'Save Changes'; b.disabled = false; editingExpense = null; });

    const eim = document.getElementById('editIncomeModal');
    document.getElementById('closeEditIncomeModalBtn').addEventListener('click', () => eim.classList.add('hidden'));
    document.getElementById('cancelEditIncomeBtn').addEventListener('click', () => eim.classList.add('hidden'));
    eim.addEventListener('click', (e) => { if (e.target === eim) eim.classList.add('hidden'); });
    document.getElementById('saveEditIncomeBtn').addEventListener('click', async (e) => { const b = e.currentTarget; if (b.disabled || !editingIncome) return; if (!checkLimit('finance')) return; const od = { date: editingIncome.date, description: editingIncome.description, amount: editingIncome.amount }; const nd = { date: document.getElementById('editIncDate').value, description: document.getElementById('editIncDescription').value, amount: parseFloat(document.getElementById('editIncAmount').value) }; if (!nd.date || !nd.description || !nd.amount) { showNotification('Please fill out all fields.'); return; } b.textContent = 'Saving...'; b.disabled = true; showNotification('Updating income...'); eim.classList.add('hidden'); await postAction({ action: 'removeIncome', rowData: od }); const s = await postAction({ action: 'addIncome', ...nd }); if (s) recordUndo(`Edited income: ${nd.description}`, [{ action: 'removeIncome', rowData: { date: nd.date, description: nd.description, amount: nd.amount } }, { action: 'addIncome', date: od.date, description: od.description, amount: od.amount }]); showNotification('Income updated.'); b.textContent = 'Save Changes'; b.disabled = false; editingIncome = null; });

    const apm = document.getElementById('addProductModal');
    // Gray out Pro-only fields for free users when opening Add Product
    document.getElementById('openAddProductBtn').addEventListener('click', () => {
        const pg = document.getElementById('newProdPackaging'); const fw = document.getElementById('newProdFees');
        if (pg) pg.disabled = !IS_PRO; if (fw) fw.disabled = !IS_PRO;
        apm.classList.remove('hidden');
    });
    document.getElementById('closeAddProductBtn').addEventListener('click', () => apm.classList.add('hidden'));
    document.getElementById('cancelAddProductBtn').addEventListener('click', () => apm.classList.add('hidden'));
    apm.addEventListener('click', (e) => { if (e.target === apm) apm.classList.add('hidden'); });
    document.getElementById('saveAddProductBtn').addEventListener('click', async (e) => { const b = e.currentTarget; if (b.disabled) return; if (!checkLimit('product')) return; const sku = document.getElementById('newProdSku').value, product = document.getElementById('newProdProduct').value, color = document.getElementById('newProdColor').value, quantity = document.getElementById('newProdQty').value, weight = document.getElementById('newProdWeight').value, printTime = document.getElementById('newProdPrintTime').value, dimensions = document.getElementById('newProdDimensions').value, sellingPrice = document.getElementById('newProdPrice').value, packagingCost = IS_PRO ? document.getElementById('newProdPackaging').value : 0, marketplaceFees = IS_PRO ? document.getElementById('newProdFees').value : 0, purchaseLink = document.getElementById('newProdLink').value; if(!sku || !product || !color) { showNotification('Please fill out at least SKU, Product, and Color.'); return; } b.textContent = 'Saving...'; b.disabled = true; showNotification('Adding product...'); apm.classList.add('hidden'); const s = await postAction({ action: 'addProduct', sku, product, color, quantity: Number(quantity) || 0, weight: Number(weight) || 0, printTime, dimensions, sellingPrice: Number(sellingPrice) || 0, packagingCost: Number(packagingCost) || 0, marketplaceFees: Number(marketplaceFees) || 0, purchaseLink }); if (s) recordUndo(`Added product: ${product}`, [{ action: 'removeProduct', sku }]); showNotification('Product added.'); document.getElementById('newProdSku').value = ''; document.getElementById('newProdProduct').value = ''; document.getElementById('newProdQty').value = '0'; document.getElementById('newProdWeight').value = ''; document.getElementById('newProdPrintTime').value = ''; document.getElementById('newProdDimensions').value = ''; document.getElementById('newProdPrice').value = ''; document.getElementById('newProdPackaging').value = ''; document.getElementById('newProdFees').value = ''; document.getElementById('newProdLink').value = ''; b.textContent = 'Add Product'; b.disabled = false; });

    const epm = document.getElementById('editProductModal');
    document.getElementById('closeEditProductBtn').addEventListener('click', () => epm.classList.add('hidden'));
    document.getElementById('cancelEditProductBtn').addEventListener('click', () => epm.classList.add('hidden'));
    epm.addEventListener('click', (e) => { if (e.target === epm) epm.classList.add('hidden'); });
    document.getElementById('saveEditProductBtn').addEventListener('click', async (e) => { const b = e.currentTarget; if (b.disabled || !editingProduct) return; const oldSku = editingProduct.sku; const nd = { sku: document.getElementById('editProdSku').value, product: document.getElementById('editProdProduct').value, color: document.getElementById('editProdColor').value, quantity: Number(document.getElementById('editProdQty').value) || 0, weight: Number(document.getElementById('editProdWeight').value) || 0, printTime: document.getElementById('editProdPrintTime').value, dimensions: document.getElementById('editProdDimensions').value, sellingPrice: Number(document.getElementById('editProdPrice').value) || 0, packagingCost: Number(document.getElementById('editProdPackaging').value) || 0, marketplaceFees: Number(document.getElementById('editProdFees').value) || 0, purchaseLink: document.getElementById('editProdLink').value }; if(!nd.sku || !nd.product || !nd.color) { showNotification('Please fill out at least SKU, Product, and Color.'); return; } b.textContent = 'Saving...'; b.disabled = true; showNotification('Updating product...'); epm.classList.add('hidden'); const s = await postAction({ action: 'editProduct', oldSku, ...nd }); if (s) recordUndo(`Edited product: ${nd.product}`, [{ action: 'editProduct', oldSku: nd.sku, sku: editingProduct.sku, product: editingProduct.product, color: editingProduct.color, quantity: editingProduct.quantity, weight: editingProduct.weight, printTime: editingProduct.printTime, dimensions: editingProduct.dimensions, sellingPrice: editingProduct.sellingPrice, packagingCost: editingProduct.packagingCost || 0, marketplaceFees: editingProduct.marketplaceFees || 0, purchaseLink: editingProduct.purchaseLink || '' }]); showNotification('Product updated.'); b.textContent = 'Save Changes'; b.disabled = false; editingProduct = null; });

    // Warn when filament can't be deducted (no active spool or no weight)
    document.getElementById('printSubmitBtn').addEventListener('click', async (e) => { const b = e.currentTarget; if (b.disabled) return; const product = document.getElementById('printProduct').value, color = document.getElementById('printColor').value, qty = Number(document.getElementById('printQty').value) || 1; const ub = document.getElementById('printUndoBtn'), sm = document.getElementById('printSuccess'); b.textContent = 'Saving...'; b.disabled = true; showNotification('Recording print...'); const pItem = state.inventory.find(i => i.product === product && i.color === color); const pSpoolId = state.activeSpools[color] || ''; if (!pSpoolId) showNotification('⚠️ No active spool for this color — filament not deducted.'); else if (pItem && !pItem.weight) showNotification('⚠️ Product has no weight set — filament not deducted.'); const s = await postAction({ action: 'printItem', product, color, qty }); if (s) { lastPrintAction = { product, color, qty }; recordUndo(`Printed ${qty}x ${product} (${color})`, [{ action: 'recordSale', product, color, qty }]); showNotification(`Print recorded (${qty}x).`); sm.classList.remove('hidden'); ub.classList.remove('hidden'); document.getElementById('printQty').value = 1; setTimeout(() => sm.classList.add('hidden'), 3000); } b.textContent = 'Finished Printing'; b.disabled = false; });
    document.getElementById('printUndoBtn').addEventListener('click', async (e) => { const b = e.currentTarget; if (b.disabled || !lastPrintAction) return; const { product, color, qty } = lastPrintAction; b.textContent = 'Undoing...'; b.disabled = true; showNotification('Undoing print...'); await postAction({ action: 'recordSale', product, color, qty }); clearUndo(); showNotification('Print undone.'); });

    document.getElementById('salesSubmitBtn').addEventListener('click', async (e) => { const b = e.currentTarget; if (b.disabled) return; if (!checkLimit('sale')) return; const product = document.getElementById('salesProduct').value, color = document.getElementById('salesColor').value, qty = Number(document.getElementById('salesQty').value) || 1; const it = state.inventory.find(i => i.product === product && i.color === color); const ub = document.getElementById('salesUndoBtn'), sm = document.getElementById('salesSuccess'); b.textContent = 'Saving...'; b.disabled = true; showNotification('Recording sale...'); const s = await postAction({ action: 'recordSale', product, color, qty, price: it ? it.sellingPrice : 0 }); if (s) { lastSaleAction = { product, color, qty }; recordUndo(`Sold ${qty}x ${product} (${color})`, [{ action: 'printItem', product, color, qty }]); showNotification(`Sale recorded (${qty}x).`); sm.classList.remove('hidden'); ub.classList.remove('hidden'); document.getElementById('salesQty').value = 1; setTimeout(() => sm.classList.add('hidden'), 3000); } b.textContent = 'Record Sale'; b.disabled = false; });
    document.getElementById('salesUndoBtn').addEventListener('click', async (e) => { const b = e.currentTarget; if (b.disabled || !lastSaleAction) return; const { product, color, qty } = lastSaleAction; b.textContent = 'Undoing...'; b.disabled = true; showNotification('Undoing sale...'); await postAction({ action: 'printItem', product, color, qty }); clearUndo(); showNotification('Sale undone.'); });

    const fm = document.getElementById('filamentModal');
    document.getElementById('openModalBtn').addEventListener('click', () => { if (!checkLimit('spool')) return; fm.classList.remove('hidden'); });
    document.getElementById('closeModalBtn').addEventListener('click', () => fm.classList.add('hidden'));
    document.getElementById('cancelModalBtn').addEventListener('click', () => fm.classList.add('hidden'));
    fm.addEventListener('click', (e) => { if (e.target === fm) fm.classList.add('hidden'); });
    document.getElementById('saveFilamentBtn').addEventListener('click', async (e) => { const b = e.currentTarget; if (b.disabled) return; const color = document.getElementById('newFilColor').value, brand = document.getElementById('newFilBrand').value || 'ELEGOO', material = document.getElementById('newFilMaterial').value || 'Matte PLA', cost = document.getElementById('newFilCost').value, purchaseLink = document.getElementById('newFilLink').value, date = document.getElementById('newFilDate').value, spoolId = document.getElementById('newFilSpoolId').value, spoolWeight = Number(document.getElementById('newFilWeight').value) || 1000; if(!color || !cost || !date || !spoolId) { showNotification('Please fill out all fields.'); return; } b.textContent = 'Saving...'; b.disabled = true; showNotification('Adding filament...'); fm.classList.add('hidden'); const s = await postAction({ action: 'addFilament', color, brand, material, cost: parseFloat(cost), date, spoolId, purchaseLink, spoolWeight }); if (s) recordUndo(`Added spool ${spoolId}`, [{ action: 'removeSpool', spoolId }]); showNotification('Filament added.'); document.getElementById('newFilSpoolId').value = ''; document.getElementById('newFilCost').value = ''; document.getElementById('newFilLink').value = ''; document.getElementById('newFilDate').value = todayStamp(); b.textContent = 'Save Filament'; b.disabled = false; });

    document.getElementById('expSubmitBtn').addEventListener('click', async (e) => { const b = e.currentTarget; if (b.disabled) return; if (!checkLimit('finance')) return; const date = document.getElementById('expDate').value, category = document.getElementById('expCategory').value, description = document.getElementById('expDescription').value, amount = document.getElementById('expAmount').value; if(!date || !category || !description || !amount) { showNotification('Please fill out all fields.'); return; } b.textContent = 'Saving...'; b.disabled = true; showNotification('Adding expense...'); const s = await postAction({ action: 'addExpense', date, category, description, amount: parseFloat(amount) }); if (s) recordUndo(`Added expense: ${description}`, [{ action: 'removeExpense', rowData: { date, description, amount: parseFloat(amount) } }]); showNotification('Expense added.'); document.getElementById('expDescription').value = ''; document.getElementById('expAmount').value = ''; b.textContent = 'Add Expense'; b.disabled = false; });

    document.getElementById('incSubmitBtn').addEventListener('click', async (e) => { const b = e.currentTarget; if (b.disabled) return; if (!checkLimit('finance')) return; const date = document.getElementById('incDate').value, description = document.getElementById('incDescription').value, amount = document.getElementById('incAmount').value; if(!date || !description || !amount) { showNotification('Please fill out all fields.'); return; } b.textContent = 'Saving...'; b.disabled = true; showNotification('Adding income...'); const s = await postAction({ action: 'addIncome', date, description, amount: parseFloat(amount) }); if (s) recordUndo(`Added income: ${description}`, [{ action: 'removeIncome', rowData: { date, description, amount: parseFloat(amount) } }]); showNotification('Income added.'); document.getElementById('incDescription').value = ''; document.getElementById('incAmount').value = ''; b.textContent = 'Add Income'; b.disabled = false; });

    const pip = document.getElementById('printerIpInput'), spb = document.getElementById('savePrinterIpBtn');
    if (PRINTER_IP && pip) pip.value = PRINTER_IP.replace(/^https?:\/\//, '');
    if (spb) spb.addEventListener('click', () => { let ip = pip.value.trim(); if (ip) { if (!ip.startsWith('http')) ip = 'http://' + ip; localStorage.setItem('tactiprint_printer_ip', ip); PRINTER_IP = ip; updatePrinterPage(); showNotification('Printer IP saved!'); } else { showNotification('Please enter a valid IP.'); } });

    const wf = document.getElementById('wasteFactorInput'), er = document.getElementById('elecRateInput'), pd = document.getElementById('powerDrawInput');
    if (wf) wf.value = WASTE_FACTOR; if (er) er.value = ELECTRICITY_RATE; if (pd) pd.value = PRINTER_KWH_PER_HOUR;
    const scs = document.getElementById('saveCostSettingsBtn');
    if (scs) scs.addEventListener('click', () => { WASTE_FACTOR = parseFloat(wf.value) || 8; ELECTRICITY_RATE = parseFloat(er.value) || 0.15; PRINTER_KWH_PER_HOUR = parseFloat(pd.value) || 0.3; localStorage.setItem('tactiprint_waste_factor', WASTE_FACTOR); localStorage.setItem('tactiprint_elec_rate', ELECTRICITY_RATE); localStorage.setItem('tactiprint_power_draw', PRINTER_KWH_PER_HOUR); updatePrintStatus(); updateSalesStatus(); showNotification('Cost settings saved!'); });

    const eab = document.getElementById('exportAllDataBtn');
    if (eab) eab.addEventListener('click', () => { const backup = { exportDate: new Date().toISOString(), account: AUTH_USER ? AUTH_USER.email : '', inventory: state.inventory, filament: state.filament, income: state.income, expenses: state.expenses, sales: state.sales, activeSpools: state.activeSpools }; const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' }); const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url; link.download = `tactiprint3d-backup-${todayStamp()}.json`; document.body.appendChild(link); link.click(); document.body.removeChild(link); URL.revokeObjectURL(url); showNotification('Backup downloaded.'); });
}

function showNotification(m) { const c = document.getElementById('notificationContainer'); const t = document.createElement('div'); t.className = 'notification'; t.textContent = m; c.appendChild(t); setTimeout(() => { t.style.opacity = '0'; t.style.transition = 'opacity 0.3s ease'; setTimeout(() => t.remove(), 300); }, 3000); }
function formatDate(d) { if (!d) return 'N/A'; return new Date(d).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }); }
function getHexColor(n) { const m = { "Matte White": "#E5E5E5", "Matte Black": "#222222", "Matte Navy Blue": "#1a2b4a", "Navy Blue": "#1a2b4a", "Army Green": "#4b5320", "Sunset Orange": "#ff5e3a" }; if (m[n]) return m[n]; let h = 0; for (let i = 0; i < n.length; i++) { h = n.charCodeAt(i) + ((h << 5) - h); } return `hsl(${Math.abs(h) % 360}, 40%, 50%)`; }