const el = (id) => document.getElementById(id);

const state = {
  cfg: null,
  token: null,
  session: null,
  drawFilter: '',
  searchQuery: '',
  statusFilter: '',
  agentFilter: '',
  sortBy: 'date_desc',
  page: 1,
  pageSize: 15,
  activeView: 'dashboard',
  summary: null,
  agents: [],
  orders: [],
  charts: {}
};

// Formatters
export function formatINR(paise) {
  const rupees = Math.round((Number(paise) || 0) / 100);
  return '₹' + rupees.toLocaleString('en-IN');
}

function formatDateTimeIST(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}


function getTicketNumbers(o) {
  const arr = o.coupon_codes || o.ticket_numbers || (o.coupon_code ? [o.coupon_code] : null);
  if (Array.isArray(arr) && arr.length) return arr.map((c) => String(c).trim()).filter(Boolean);
  return o.order_code ? [String(o.order_code)] : ['—'];
}
function formatTicketDisplay(o) {
  return getTicketNumbers(o).join(', ');
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function toast(message) {
  const container = el('toastContainer');
  if (!container) return;
  const node = document.createElement('div');
  node.className = 'toast';
  node.textContent = message;
  container.appendChild(node);
  setTimeout(() => node.remove(), 4200);
}

function updateISTClock() {
  const clockEl = el('istClock');
  if (!clockEl) return;
  clockEl.textContent = new Date().toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  }) + ' IST';
}
setInterval(updateISTClock, 1000);
updateISTClock();

async function apiCall(path, body, method) {
  const isAuth = path.startsWith('/auth/');
  const url = (isAuth ? state.cfg.url : '') + path;
  const headers = {
    'Content-Type': 'application/json',
    ...(isAuth ? { apikey: state.cfg.key } : {}),
    ...(state.token ? { Authorization: 'Bearer ' + state.token } : {})
  };
  const res = await fetch(url, {
    method: method || (body ? 'POST' : 'GET'),
    headers,
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.msg || data.error || 'Request failed');
  return data;
}

// Invite token handling
const fragment = new URLSearchParams(location.hash.slice(1));
history.replaceState(null, '', location.pathname);
const isInviteFlow = fragment.get('type') === 'invite' && fragment.get('access_token');
if (isInviteFlow) {
  state.token = fragment.get('access_token');
}

// Init config
(async function init() {
  try {
    state.cfg = await fetch('/api/config').then((r) => r.json());
  } catch {
    showAuthError('Unable to load server configuration.');
  }
  if (window.lucide) window.lucide.createIcons();
  if (isInviteFlow) {
    el('loginHeading').textContent = 'Set Your Password';
    el('loginSub').textContent = 'Complete your Classic Page staff invitation.';
    el('emailField').hidden = true;
    el('loginEmail').required = false;
    el('loginEmail').disabled = true;
  }
})();

function showAuthError(msg) {
  const errEl = el('authError');
  errEl.textContent = msg;
  errEl.hidden = false;
}

// Password visibility toggle
el('togglePassword')?.addEventListener('click', () => {
  const pw = el('loginPassword');
  const isPw = pw.type === 'password';
  pw.type = isPw ? 'text' : 'password';
});

// Login submit
el('loginForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  el('authError').hidden = true;
  const btn = el('signInBtn');
  btn.disabled = true;
  btn.textContent = 'Signing in...';
  try {
    const password = el('loginPassword').value;
    if (state.token && isInviteFlow) {
      await apiCall('/auth/v1/user', { password }, 'PUT');
    } else {
      const email = el('loginEmail').value.trim();
      const authRes = await apiCall('/auth/v1/token?grant_type=password', { email, password });
      state.token = authRes.access_token;
    }
    el('loginForm').reset();
    state.session = await apiCall('/api/session');
    if (!['owner', 'agent'].includes(state.session.role)) {
      throw new Error('Staff access required.');
    }
    enterWorkspace();
    await refreshData();
  } catch (err) {
    showAuthError(err.message || 'Authentication failed.');
    if (!isInviteFlow) state.token = null;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Sign In';
  }
});

function enterWorkspace() {
  el('loginScreen').hidden = true;
  el('crmWorkspace').hidden = false;
  const isOwner = state.session.role === 'owner';
  const invite = el('openAgentModalBtn');
  el('testTitanBtn')?.remove();
  if (isOwner && invite) {
    const button = document.createElement('button');
    button.id = 'testTitanBtn';
    button.type = 'button';
    button.className = 'btn-primary';
    button.style.width = 'auto';
    button.textContent = 'Send test email';
    button.onclick = async () => {
      button.disabled = true;
      try {
        await apiCall('/api/owner/email-test', {});
        toast('Titan accepted the test. Check sheshu@classicpage.in.');
      } catch (err) {
        toast(err.message || 'Email test failed');
      } finally {
        button.disabled = false;
      }
    };
    invite.before(button);
  }
  el('roleBadge').textContent = isOwner ? 'Owner' : 'Agent';
  el('userNameDisplay').textContent = state.session.display_name || state.session.email || (isOwner ? 'Owner' : state.session.agent_code || 'Agent');
  document.querySelectorAll('[data-owner-only]').forEach((node) => {
    node.hidden = !isOwner;
  });
  switchView('dashboard');
}

// Navigation
function switchView(view) {
  state.activeView = view;
  document.querySelectorAll('.nav-item[data-view]').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === view);
  });
  document.querySelectorAll('.bottom-nav button[data-view]').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === view);
  });
  document.querySelectorAll('[data-page]').forEach((p) => {
    p.hidden = p.dataset.page !== view;
  });
  el('sidebar')?.classList.remove('open');
  renderActiveView();
}

document.querySelectorAll('[data-view]').forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});

el('sidebarToggle')?.addEventListener('click', () => {
  el('sidebar').classList.toggle('collapsed');
});
el('mobileMenuBtn')?.addEventListener('click', () => {
  el('sidebar').classList.toggle('open');
});
el('signOutBtn')?.addEventListener('click', () => location.reload());
el('refreshBtn')?.addEventListener('click', () => refreshData());
el('drawFilter')?.addEventListener('change', (e) => {
  state.drawFilter = e.target.value;
  refreshData();
});
el('globalSearch')?.addEventListener('input', (e) => {
  state.searchQuery = e.target.value.trim().toLowerCase();
  state.page = 1;
  renderActiveView();
});

async function refreshData() {
  if (!state.session) return;
  const isOwner = state.session.role === 'owner';
  const q = '?drawNumber=' + encodeURIComponent(state.drawFilter);
  try {
    const [sumData, ordData] = await Promise.all([
      apiCall('/api/dashboard/summary' + q),
      apiCall('/api/' + state.session.role + '/orders' + q)
    ]);
    state.summary = sumData.summary || {};
    state.agents = sumData.agents || [];
    state.orders = ordData.orders || [];
    renderActiveView();
  } catch (err) {
    toast(err.message || 'Failed to load dashboard data.');
  }
}

function renderActiveView() {
  if (!state.session) return;
  if (state.activeView === 'dashboard') renderDashboard();
  if (state.activeView === 'orders') renderOrders();
  if (state.activeView === 'customers') renderCustomers();
  if (state.activeView === 'agents') renderAgents();
  if (state.activeView === 'verify') renderVerifyQueue();
  if (window.lucide) window.lucide.createIcons();
}

function renderDashboard() {
  const s = state.summary || {};
  const isOwner = state.session.role === 'owner';
  const kpiEl = el('kpiGrid');
  const cards = isOwner ? [
    { label: 'Total Revenue', val: formatINR(s.confirmed_sales_paise), sub: 'Confirmed sales', icon: 'indian-rupee' },
    { label: 'Total Orders', val: String(s.orders ?? 0), sub: 'All recorded orders', icon: 'shopping-bag', view: 'orders' },
    { label: 'Confirmed Coupons', val: String(s.confirmed_coupons ?? 0), sub: 'Verified & issued', icon: 'ticket' },
    { label: 'Pending Payments', val: String(s.pending_orders ?? 0), sub: 'Awaiting verification', icon: 'clock', view: 'verify' },
    { label: 'Active Agents', val: String(state.agents.filter(a=>a.active).length), sub: 'Enabled accounts', icon: 'users', view: 'agents' },
    { label: 'Confirmed Orders', val: String(s.confirmed_orders ?? 0), sub: 'Verified orders', icon: 'check-circle-2' }
  ] : [
    { label: 'My Revenue', val: formatINR(s.confirmed_sales_paise), sub: 'Confirmed sales', icon: 'indian-rupee' },
    { label: 'My Orders', val: String(s.orders ?? 0), sub: 'Referred orders', icon: 'shopping-bag', view: 'orders' },
    { label: 'My Confirmed Coupons', val: String(s.confirmed_coupons ?? 0), sub: 'Verified coupons', icon: 'ticket' },
    { label: 'Pending Orders', val: String(s.pending_orders ?? 0), sub: 'Awaiting payment', icon: 'clock' }
  ];

  kpiEl.innerHTML = cards.map((c) => `
    <div class="kpi-card ${c.view ? 'clickable' : ''}" ${c.view ? `data-jump="${c.view}"` : ''}>
      <div class="kpi-top">
        <span>${esc(c.label)}</span>
        <span class="kpi-icon"><i data-lucide="${c.icon}"></i></span>
      </div>
      <div class="kpi-val">${esc(c.val)}</div>
      <div class="kpi-sub">${esc(c.sub)}</div>
    </div>
  `).join('');

  kpiEl.querySelectorAll('[data-jump]').forEach((node) => {
    node.addEventListener('click', () => switchView(node.dataset.jump));
  });

  // Agent referral card
  const refCard = el('agentReferralCard');
  if (!isOwner && state.session.agent_code) {
    refCard.hidden = false;
    const link = `${location.origin}/?agent=${encodeURIComponent(state.session.agent_code)}`;
    el('agentRefInput').value = link;
    el('copyAgentRefBtn').onclick = () => {
      navigator.clipboard.writeText(link).then(() => toast('Referral link copied.'));
    };
  } else {
    refCard.hidden = true;
  }

  renderCharts();
}

function renderCharts() {
  if (!window.Chart) return;
  const destroyChart = (key) => { if (state.charts[key]) { state.charts[key].destroy(); delete state.charts[key]; } };
  destroyChart('status');
  destroyChart('agents');

  const statusCounts = {
    confirmed: state.orders.filter((o) => o.order_status === 'confirmed').length,
    awaiting_payment: state.orders.filter((o) => o.order_status === 'awaiting_payment').length,
    expired: state.orders.filter((o) => o.order_status === 'expired').length
  };
  const statusCtx = el('statusChart')?.getContext('2d');
  if (statusCtx) {
    state.charts.status = new window.Chart(statusCtx, {
      type: 'doughnut',
      data: {
        labels: ['Confirmed', 'Awaiting Payment', 'Expired'],
        datasets: [{
          data: [statusCounts.confirmed, statusCounts.awaiting_payment, statusCounts.expired],
          backgroundColor: ['#4ade80', '#e8c575', '#f87171'],
          borderWidth: 0
        }]
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        plugins: { legend: { position: 'bottom', labels: { color: '#9ca0ab' } } }
      }
    });
  }

  const agentCtx = el('agentChart')?.getContext('2d');
  if (agentCtx) {
    const labels = state.agents.map((a) => a.display_name || a.agent_code);
    const values = state.agents.map((a) => Math.round((a.confirmed_sales_paise || 0) / 100));
    state.charts.agents = new window.Chart(agentCtx, {
      type: 'bar',
      data: {
        labels: labels.length ? labels : ['No agent sales yet'],
        datasets: [{
          label: 'Confirmed Sales (₹)',
          data: values.length ? values : [0],
          backgroundColor: '#e8c575',
          borderRadius: 6
        }]
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        scales: {
          x: { ticks: { color: '#9ca0ab' }, grid: { display: false } },
          y: { ticks: { color: '#9ca0ab' }, grid: { color: 'rgba(255,255,255,0.06)' } }
        },
        plugins: { legend: { display: false } }
      }
    });
  }
}

function statusBadge(status) {
  if (status === 'confirmed') return '<span class="badge badge-green">Confirmed</span>';
  if (status === 'awaiting_payment') return '<span class="badge badge-amber">Awaiting Payment</span>';
  if (status === 'expired') return '<span class="badge badge-red">Expired</span>';
  return `<span class="badge badge-blue">${esc(status || 'Pending')}</span>`;
}

function renderOrders() {
  let list = [...state.orders];
  if (state.searchQuery) {
    list = list.filter((o) =>
      [formatTicketDisplay(o), o.order_code, o.buyer_name, o.buyer_mobile, o.agent_code, o.draw_title]
        .some((v) => String(v || '').toLowerCase().includes(state.searchQuery))
    );
  }
  if (state.statusFilter) list = list.filter((o) => o.order_status === state.statusFilter);

  const tbody = el('ordersTableBody');
  const mobileList = el('ordersMobileList');
  if (!list.length) {
    tbody.innerHTML = '';
    mobileList.innerHTML = '';
    el('ordersEmpty').hidden = false;
    return;
  }
  el('ordersEmpty').hidden = true;

  tbody.innerHTML = list.map((o) => `
    <tr class="clickable-row" data-oid="${esc(o.order_id ?? o.order_code)}">
      <td><strong>${esc(formatTicketDisplay(o))}</strong></td>
      <td>${esc(formatDateTimeIST(o.created_at))}</td>
      <td>${esc(o.buyer_name || '—')}</td>
      <td>${esc(o.buyer_mobile || '—')}</td>
      <td>${esc(o.draw_title || '—')}</td>
      <td>${esc(o.quantity ?? 0)}</td>
      <td>${esc(formatINR(o.amount_paise))}</td>
      <td>${esc(o.agent_code || state.session.agent_code || 'Direct')}</td>
      <td>${statusBadge(o.order_status)}</td>
    </tr>
  `).join('');

  mobileList.innerHTML = list.map((o) => `
    <div class="record-card" data-oid="${esc(o.order_id ?? o.order_code)}">
      <div class="row">
        <strong>${esc(formatTicketDisplay(o))}</strong>
        ${statusBadge(o.order_status)}
      </div>
      <p class="muted" style="margin:6px 0">${esc(o.buyer_name || '—')} · ${esc(o.buyer_mobile || '—')}</p>
      <div class="row">
        <span>${esc(o.draw_title || '—')} (${esc(o.quantity ?? 0)} coupons)</span>
        <strong style="color:var(--gold)">${esc(formatINR(o.amount_paise))}</strong>
      </div>
    </div>
  `).join('');

  document.querySelectorAll('[data-oid]').forEach((row) => {
    row.addEventListener('click', () => openOrderDrawer(row.dataset.oid));
  });
}

el('statusFilter')?.addEventListener('change', (e) => {
  state.statusFilter = e.target.value;
  renderOrders();
});
el('clearFiltersBtn')?.addEventListener('click', () => {
  state.searchQuery = '';
  state.statusFilter = '';
  if (el('globalSearch')) el('globalSearch').value = '';
  if (el('statusFilter')) el('statusFilter').value = '';
  renderOrders();
});
el('exportCsvBtn')?.addEventListener('click', () => {
  if (!state.orders.length) return toast('No orders to export.');
  const headers = ['Ticket Numbers', 'Booking Ref', 'Date IST', 'Customer', 'Mobile', 'Draw', 'Quantity', 'Amount INR', 'Agent', 'Status'];
  const rows = state.orders.map((o) => [
    formatTicketDisplay(o), o.order_code, formatDateTimeIST(o.created_at), o.buyer_name, o.buyer_mobile,
    o.draw_title, o.quantity, (o.amount_paise || 0) / 100, o.agent_code || state.session.agent_code || 'Direct', o.order_status
  ].map((v) => '"' + String(v ?? '').replace(/^([\s]*[=+@-])/, "'$1").replace(/"/g, '""') + '"').join(','));
  const blob = new Blob([[headers.join(','), ...rows].join('\n')], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'classicpage-orders.csv';
  a.click();
});

function openOrderDrawer(orderId) {
  const o = state.orders.find((x) => String(x.order_id ?? x.order_code) === String(orderId));
  if (!o) return;
  const ticketsText = formatTicketDisplay(o);
  el('drawerTitle').textContent = `Ticket ${ticketsText}`;
  el('drawerBody').innerHTML = `
    <div style="display:flex;gap:8px;align-items:center;margin-bottom:12px;flex-wrap:wrap">
      <button id="copyTicketBtn" class="btn-secondary" type="button"><i data-lucide="copy" style="width:14px;height:14px"></i> Copy Ticket Number</button>
    </div>
    <div class="detail-grid">
      <div class="detail-item"><label>Ticket Number(s)</label><span><strong>${esc(ticketsText)}</strong></span></div>
      <div class="detail-item"><label>Booking Ref</label><span>${esc(o.order_code)}</span></div>
      <div class="detail-item"><label>Status</label><span>${statusBadge(o.order_status)}</span></div>
      <div class="detail-item"><label>Amount</label><span>${esc(formatINR(o.amount_paise))}</span></div>
      <div class="detail-item"><label>Customer</label><span>${esc(o.buyer_name || '—')}</span></div>
      <div class="detail-item"><label>Mobile</label><span>${esc(o.buyer_mobile || '—')}</span></div>
      <div class="detail-item"><label>Draw</label><span>${esc(o.draw_title || '—')}</span></div>
      <div class="detail-item"><label>Coupons</label><span>${esc(o.quantity ?? 0)}</span></div>
      <div class="detail-item"><label>UPI Route</label><span>${esc(o.payment_upi_id || '—')}</span></div>
      <div class="detail-item"><label>Expires</label><span>${esc(formatDateTimeIST(o.reservation_expires_at))}</span></div>
    </div>
  `;
  el('recordDrawer').hidden = false;
  if (window.lucide) window.lucide.createIcons();
  el('copyTicketBtn')?.addEventListener('click', () => {
    navigator.clipboard.writeText(ticketsText).then(() => toast('Ticket number copied.'));
  });
}
el('closeDrawerBtn')?.addEventListener('click', () => { el('recordDrawer').hidden = true; });

function renderCustomers() {
  const map = new Map();
  for (const o of state.orders) {
    const key = o.buyer_mobile || o.buyer_name || o.order_code;
    if (!map.has(key)) {
      map.set(key, {
        name: o.buyer_name || '—',
        mobile: o.buyer_mobile || '—',
        email: o.buyer_email || '—',
        orders: 0,
        coupons: 0,
        spentPaise: 0
      });
    }
    const c = map.get(key);
    c.orders += 1;
    if (o.order_status === 'confirmed') c.coupons += Number(o.quantity || 0);
    if (o.order_status === 'confirmed') c.spentPaise += Number(o.amount_paise || 0);
  }
  const customers = [...map.values()];
  const tbody = el('customersTableBody');
  if (!customers.length) {
    tbody.innerHTML = '';
    el('customersEmpty').hidden = false;
    return;
  }
  el('customersEmpty').hidden = true;
  tbody.innerHTML = customers.map((c) => `
    <tr>
      <td><strong>${esc(c.name)}</strong></td>
      <td>${esc(c.mobile)}</td>
      <td>${esc(c.email)}</td>
      <td>${c.orders}</td>
      <td>${c.coupons}</td>
      <td>${esc(formatINR(c.spentPaise))}</td>
    </tr>
  `).join('');
}

function renderAgents() {
  const tbody = el('agentsTableBody');
  if (!state.agents.length) {
    tbody.innerHTML = '';
    el('agentsEmpty').hidden = false;
    return;
  }
  el('agentsEmpty').hidden = true;
  tbody.innerHTML = state.agents.map((a) => `
    <tr>
      <td><strong>${esc(a.display_name || '—')}</strong></td>
      <td>${esc(a.agent_code)}</td>
      <td>${a.orders ?? 0}</td>
      <td>${esc(formatINR(a.confirmed_sales_paise))}</td>
    </tr>
  `).join('');
}

// Create Agent Modal
el('openAgentModalBtn')?.addEventListener('click', () => {
  el('agentInviteResult').hidden = true;
  el('agentModal').hidden = false;
});
el('closeAgentModalBtn')?.addEventListener('click', () => { el('agentModal').hidden = true; });
el('createAgentForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = el('createAgentSubmit');
  btn.disabled = true;
  try {
    const data = await apiCall('/api/owner/agents', {
      displayName: el('agentNameInput').value.trim(),
      email: el('agentEmailInput').value.trim()
    });
    el('createAgentForm').reset();
    el('agentInviteLink').value = data.invite_link || '';
    el('agentInviteResult').hidden = false;
    toast('Agent invitation created.');
  } catch (err) {
    toast(err.message || 'Failed to create agent.');
  } finally {
    btn.disabled = false;
  }
});
el('copyInviteBtn')?.addEventListener('click', () => {
  navigator.clipboard.writeText(el('agentInviteLink').value).then(() => toast('Invitation link copied.'));
});

function mountPaymentTest(){
 const panel=el('paymentTest');
 if(!panel||state.session?.role!=='owner'||panel.childElementCount)return;
 panel.innerHTML='<summary style="cursor:pointer">₹1 internal payment test</summary><div class="test-body"></div>';
 const body=panel.querySelector('div');
 async function call(data){
   body.textContent='Checking…';
   try{
     const result=await apiCall('/api/owner/payment-test',data);
     body.replaceChildren();
     const add=(tag,txt)=>{const e=document.createElement(tag);e.textContent=txt;body.append(e);return e};
     const button=(txt,fn)=>{const e=add('button',txt);e.type='button';e.className='btn-primary';e.onclick=fn};
     if(result.state==='empty'){
       add('p','Real ₹1 transfer · No tickets or sales. Use a second inbox you control for the buyer copy.');
       const email=add('input','');email.type='email';email.required=true;email.placeholder='Test buyer email';email.style.cssText='width:100%;padding:12px;margin-bottom:12px';
       button('Create ₹1 test',()=>{if(email.reportValidity())call({action:'create',email:email.value})});
       return;
     }
     add('p',result.id+' · '+result.state+' · '+result.email);
     if(result.state==='PENDING'){
       add('p','Pay ₹1 once to '+result.payee+' from a different account. Check the recipient in your UPI app. If already paid, skip this step.');
       if(window.ClassicQR){
         const qr=new window.ClassicQR(-1,1);qr.addData(result.uri);qr.make();
         const n=qr.getModuleCount(),c=add('canvas','');c.width=c.height=(n+8)*6;c.style.cssText='display:block;width:min(220px,100%);margin-bottom:12px';
         const g=c.getContext('2d');g.fillStyle='white';g.fillRect(0,0,c.width,c.height);g.fillStyle='black';
         for(let y=0;y<n;y++)for(let x=0;x<n;x++)if(qr.isDark(y,x))g.fillRect((x+4)*6,(y+4)*6,6,6);
       }
       if(result.uri?.startsWith('upi://pay?')){const link=add('a','Open UPI app · ₹1');link.href=result.uri;link.style.color='#f6d794'}
       add('p','After checking the receiving bank statement, enter the credited amount in rupees and the 12-digit UPI reference.');
       const amount=add('input',''),ref=add('input','');
       amount.type='number';amount.step='0.01';amount.placeholder='Amount received (₹)';ref.placeholder='12-digit UPI reference';ref.inputMode='numeric';
       for(const e of [amount,ref])e.style.cssText='width:100%;padding:12px;margin-bottom:10px';
       const label=add('label',' I matched this ₹1 credit and reference in the receiving bank statement.');
       label.style.display='block';const check=document.createElement('input');check.type='checkbox';label.prepend(check);
       button('Confirm credit and send test emails',()=>{
         if(!check.checked||Number(amount.value)!==1||!/^\d{12}$/.test(ref.value.trim()))return toast('Match the amount, reference and statement first.');
         call({action:'verify',id:result.id,amount:100,ref:ref.value.trim(),matched:true});
       });
     }else add('p','Owner email: '+result.ownerResult+' · Buyer email: '+result.buyerResult+' · Check both inboxes for delivery.');
     button('Refresh test status',()=>call({action:'status'}));
   }catch(e){body.textContent=e.message;const retry=document.createElement('button');retry.textContent='Reload test status';retry.onclick=()=>call({action:'status'});body.append(retry)}
 }
 panel.ontoggle=()=>{if(panel.open)call({action:'status'})};
}

function renderVerifyQueue() {
  mountPaymentTest();
  const pending = state.orders.filter((o) => o.order_status === 'awaiting_payment' && Date.parse(o.reservation_expires_at) > Date.now());
  const container = el('verifyQueueList');
  if (!pending.length) {
    container.innerHTML = '<div class="empty-state">No pending payments awaiting verification.</div>';
    return;
  }
  container.innerHTML = pending.map((o) => `
    <div class="card" style="margin-bottom:14px">
      <div class="row">
        <div>
          <strong>${esc(formatTicketDisplay(o))}</strong> · ${esc(o.draw_title || '')}
          <p class="muted" style="margin:4px 0">Expected: ${esc(formatINR(o.amount_paise))} · UPI: ${esc(o.payment_upi_id || '—')} · Expires: ${esc(formatDateTimeIST(o.reservation_expires_at))}</p>
        </div>
      </div>
      <form class="verify-form" data-order-id="${esc(o.order_id ?? o.order_code)}" style="margin-top:12px;display:flex;gap:10px;flex-wrap:wrap;align-items:center">
        <input required placeholder="Bank reference" minlength="4" class="select-control" style="min-width:180px">
        <input required type="number" step="0.01" min="0.01" placeholder="Received ₹" class="select-control" style="width:140px">
        <label style="display:flex;align-items:center;gap:6px;font-size:13px">
          <input type="checkbox" required> Bank statement matched
        </label>
        <button type="submit" class="btn-primary" style="width:auto;padding:0 18px">Confirm Payment</button>
      </form>
    </div>
  `).join('');

  container.querySelectorAll('.verify-form').forEach((form) => {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!window.confirm('Confirm that you matched this credit in the receiving bank statement?')) return;
      const btn = form.querySelector('button[type="submit"]');
      btn.disabled = true;
      try {
        const result = await apiCall('/api/owner/orders/' + form.dataset.orderId + '/verify-payment', {
          paymentReference: form.elements[0].value.trim(),
          amountPaise: Math.round(Number(form.elements[1].value) * 100),
          checkedBankStatement: form.elements[2].checked
        });
        toast('Payment confirmed · ' + (result.sheet_sync || 'Updated'));
        await refreshData();
      } catch (err) {
        toast(err.message || 'Verification failed.');
        btn.disabled = false;
      }
    });
  });
}
