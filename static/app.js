const state = {
  tickets: [], knowledge: [], selected: null, run: null,
  filter: 'all', query: '', busy: false, view: 'home',
};

const $ = (selector) => document.querySelector(selector);
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));
const publicText = (value) => String(value ?? '').replaceAll('本地演示模式', '规则模式')
  .replaceAll('本地演示', '规则生成').replaceAll('演示项目', '当前系统');
const routes = {
  auto: '自动答复', needs_lookup: '待核查',
  human_review: '人工审批', escalate: '紧急升级',
};
const stageNames = {
  classify: '意图识别', lookup: '账户查询', retrieve: '知识匹配',
  draft: '生成草稿', review: '人工审批', finalize: '完成',
};

function toast(message) {
  const node = $('#toast');
  node.textContent = message;
  node.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => node.classList.remove('show'), 3500);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  const data = await response.json();
  if (!response.ok) throw Error(data.detail || '请求失败');
  return data;
}

function shortTime(value) {
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    timeZone: 'Asia/Shanghai',
  }).format(new Date(value));
}

function group(ticket) {
  const text = ticket.subject + ticket.message;
  if (/账单|付款|发票|退款|订阅|扣费/.test(text)) return 'billing';
  if (/邀请|登录|权限|席位|验证/.test(text)) return 'access';
  return 'technical';
}

function visibleTickets() {
  return state.tickets.filter(ticket =>
    (state.filter === 'all' || group(ticket) === state.filter) &&
    (!state.query || (ticket.subject + ticket.message + ticket.org_name + ticket.ticket_id).toLowerCase().includes(state.query))
  );
}

function renderTickets() {
  const items = visibleTickets();
  $('#ticketCount').textContent = items.length;
  $('#ticketList').innerHTML = items.map(ticket => `
    <article class="ticket-row"><div class="ticket-row-main">
      <div class="ticket-row-meta"><span class="ticket-id">${esc(ticket.ticket_id)}</span><span class="ticket-time">${shortTime(ticket.created_at)}</span><span class="mini-badge">${group(ticket) === 'billing' ? '账单' : group(ticket) === 'access' ? '权限' : '技术'}</span></div>
      <h3>${esc(ticket.subject)}</h3><p>${esc(ticket.message)}</p>
      <div class="ticket-row-org">${esc(ticket.org_name)} · ${esc(ticket.requester_role)} · ${esc(ticket.channel)}</div>
    </div><button class="ticket-process-button" type="button" data-process-id="${esc(ticket.ticket_id)}" aria-label="处理工单 ${esc(ticket.ticket_id)}">处理</button></article>`).join('') || '<div class="empty-state" style="min-height:180px"><p>没有匹配的工单</p></div>';
  document.querySelectorAll('[data-process-id]').forEach(node =>
    node.addEventListener('click', () => { selectTicket(node.dataset.processId); setView('process'); })
  );
}

function renderHomeCase() {
  const ticket = state.tickets[0];
  if (!ticket) return;
  $('#homeCaseMeta').textContent = `${ticket.ticket_id} · ${ticket.org_name} · ${shortTime(ticket.created_at)}`;
  $('#homeCaseTitle').textContent = ticket.subject;
  $('#homeCaseMessage').textContent = ticket.message;
  $('#homeCaseButton').dataset.ticketId = ticket.ticket_id;
  $('#homeCaseButton').disabled = false;
}

function renderPicker() {
  const ticket = state.selected;
  $('#pickerCurrent').textContent = ticket ? `${ticket.ticket_id} · ${ticket.subject}` : '选择一张工单';
  const query = $('#pickerSearch').value.trim().toLowerCase();
  const items = state.tickets.filter(item =>
    !query || `${item.ticket_id} ${item.subject} ${item.org_name}`.toLowerCase().includes(query));
  $('#pickerOptions').innerHTML = items.map(item => `<button class="picker-option ${item.ticket_id === ticket?.ticket_id ? 'active' : ''}" type="button" data-picker-id="${esc(item.ticket_id)}">
    <span class="picker-option-id">${esc(item.ticket_id)} <small>${esc(item.org_name)}</small></span><strong>${esc(item.subject)}</strong></button>`).join('') || '<div class="picker-empty">没有匹配的工单</div>';
  document.querySelectorAll('[data-picker-id]').forEach(node => node.addEventListener('click', () => {
    selectTicket(node.dataset.pickerId);
    closePicker();
  }));
}

function closePicker() {
  $('#processPicker').hidden = true;
  $('#processTicketTrigger').setAttribute('aria-expanded', 'false');
}

function setView(view, updateHash = true) {
  if (!['home', 'tickets', 'process', 'knowledge'].includes(view)) view = 'home';
  state.view = view;
  const names = {home:'首页',tickets:'工单列表',process:'工单处理',knowledge:'知识库'};
  document.querySelectorAll('.page-view').forEach(section => {
    section.hidden = section.id !== 'view' + view[0].toUpperCase() + view.slice(1);
  });
  document.querySelectorAll('.view-nav[data-view]').forEach(button => {
    button.classList.toggle('active', button.dataset.view === view);
    if (button.dataset.view === view) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  $('#pageCrumb').textContent = names[view];
  if (updateHash && location.hash !== '#' + view) location.hash = view;
  closePicker();
  window.scrollTo(0, 0);
}

function flowHtml(run) {
  const sequence = ['classify', ...(run?.events?.some(e => e.step === 'lookup') ? ['lookup'] : []),
    'retrieve', 'draft', ...(run && run.route !== 'auto' ? ['review'] : []), 'finalize'];
  const completed = new Set((run?.events || []).map(event => event.step));
  return `<div class="flow">${sequence.map((step, index) => {
    const waiting = step === 'review' && run?.status === 'waiting_review';
    const status = completed.has(step) ? '已完成' : waiting ? '等待中' : '待执行';
    const summary = !run ? status : step === 'classify' ? run.category :
      step === 'lookup' ? '信息已读取' :
      step === 'retrieve' ? (run.sources?.map(source => source.id).join('、') || '无匹配文档') :
      step === 'draft' ? '草稿已生成' :
      step === 'review' ? (waiting ? '等待审批' : '审批已完成') : status;
    return `<div class="flow-step ${completed.has(step) ? 'done' : waiting ? 'waiting' : ''}">
      <div class="flow-index">${index + 1}</div><div class="flow-name">${stageNames[step]}</div>
      <div class="flow-detail">${esc(summary)}</div></div>`;
  }).join('')}</div>`;
}

function renderDetail() {
  const ticket = state.selected;
  const run = state.run;
  if (!ticket) return;
  const sources = run?.sources || [];
  const status = run?.status === 'waiting_review' ? '等待人工审批' :
    run?.status === 'complete' ? '流程已完成' : '尚未运行';
  const routeReason = !run ? '运行后显示处理依据' :
    run.route === 'auto' ? '有明确产品规则，可生成参考答复' :
    run.route === 'needs_lookup' ? '现有信息不足，需核查账户或业务记录' :
    run.route === 'escalate' ? '可能影响服务或安全，优先升级' :
    '涉及敏感操作，需要人工审阅';

  $('#detailPane').innerHTML = `
    <div class="detail-head"><div><div class="section-kicker">${esc(ticket.ticket_id)} · ${esc(ticket.org_name)}</div>
      <h2>${esc(ticket.subject)}</h2><p>${esc(ticket.requester_role)} · ${esc(ticket.channel)} · ${shortTime(ticket.created_at)}</p></div>
      <button class="primary-button" id="runButton" ${state.busy ? 'disabled' : ''}>${run ? '重新运行' : '运行工作流'}</button></div>
    <div class="detail-content">
      <div class="ticket-meta"><span class="tag">${esc(status)}</span>${run ? `
        <span class="tag">${esc(run.category)}</span>
        <span class="tag ${run.priority === '高' ? 'high' : ''}">${esc(run.priority)}优先级</span>
        <span class="tag ${run.route !== 'auto' ? 'review' : ''}">${esc(routes[run.route])}</span>` : ''}</div>
      <div class="case-pair">
        <div class="case-question"><div class="field-label">客户问题</div><p>${esc(ticket.message)}</p></div>
        <div class="case-result"><div class="field-label">${run?.final ? '处理结果' : '建议答复'}</div>
          <div class="answer-card"><div class="answer-head"><span>${run?.final ? '最终答复' : '答复草稿'}</span>
            <small>${run?.status === 'waiting_review' ? '待审核' : run ? '已保存' : '待生成'}</small></div>
            <p>${esc(run?.final || run?.draft || '运行工作流后，这里会显示参考答复。')}</p></div>
          ${run?.status === 'waiting_review' ? `<div class="review-box"><h4>人工审批 · 可修改答复</h4>
            <textarea id="reviewText" aria-label="审批后的答复">${esc(run.draft)}</textarea>
            <div class="review-actions"><button id="approveButton" class="secondary-button">批准并完成</button>
              <button id="rejectButton" class="danger-button">驳回草稿</button></div></div>` : ''}
        </div>
      </div>
      <div class="case-flow"><div class="section-title">处理路径</div>${flowHtml(run)}</div>
      <div class="case-context"><div class="section-title">判断与依据</div>
          <div class="insight-grid">
            <div class="info-card"><h4>处理方式</h4><strong>${run ? esc(routes[run.route]) : '等待运行'}</strong><p>${esc(routeReason)}</p></div>
            <div class="info-card"><h4>参考文档</h4><strong>${sources.length ? sources.map(source =>
              `<span class="source-chip">${esc(source.id)}</span>`).join('') : '暂无引用'}</strong>
              <p>${sources.length ? esc(sources.map(source => source.title).join(' · ')) :
                '匹配到文档后会在这里展示'}</p></div>
            ${run?.account ? `<div class="info-card"><h4>账户信息</h4><strong>${esc(run.account.name)} · ${esc(run.account.plan)}</strong>
              <p>已购席位 ${run.account.purchased_seats} · 活跃成员 ${run.account.active_seats} · 待接受邀请 ${run.account.pending_invites}</p></div>` : ''}
          </div>
      </div>
      ${run?.events?.length ? `<details class="trace-panel"><summary>执行记录 <span>${run.events.length} 个步骤</span></summary>
        <div class="event-list">${run.events.map(event =>
          `<div class="event"><i></i><div><strong>${esc(event.title)}</strong> · ${esc(publicText(event.detail))}</div></div>`).join('')}</div></details>` : ''}
    </div>`;
  $('#runButton').addEventListener('click', startRun);
  $('#approveButton')?.addEventListener('click', () => review('approve'));
  $('#rejectButton')?.addEventListener('click', () => review('reject'));
}

async function selectTicket(id) {
  state.selected = state.tickets.find(ticket => ticket.ticket_id === id);
  state.run = null;
  renderTickets();
  renderPicker();
  renderDetail();
  const stored = JSON.parse(localStorage.getItem('support-runs') || '{}')[id];
  if (stored) {
    try {
      const run = await api('/api/runs/' + encodeURIComponent(stored));
      if (state.selected?.ticket_id === id) { state.run = run; renderDetail(); }
    } catch { /* A missing local run leaves the ticket ready to start again. */ }
  }
}

async function startRun() {
  if (state.busy || !state.selected) return;
  state.busy = true;
  renderDetail();
  try {
    state.run = await api('/api/runs', { method: 'POST', body: JSON.stringify({ ticket_id: state.selected.ticket_id }) });
    const runs = JSON.parse(localStorage.getItem('support-runs') || '{}');
    runs[state.selected.ticket_id] = state.run.run_id;
    localStorage.setItem('support-runs', JSON.stringify(runs));
    toast(state.run.status === 'waiting_review' ? '流程已暂停，等待人工审批' : '工作流运行完成');
  } catch (error) {
    toast('运行失败：' + error.message);
  } finally {
    state.busy = false;
    renderDetail();
  }
}

async function review(decision) {
  const text = $('#reviewText')?.value || '';
  if (decision === 'approve' && !text.trim()) { toast('请填写审批后的答复'); return; }
  try {
    state.run = await api('/api/runs/' + encodeURIComponent(state.run.run_id) + '/review', {
      method: 'POST', body: JSON.stringify({ decision, text }),
    });
    renderDetail();
    toast(decision === 'approve' ? '审批完成，流程已恢复' : '草稿已驳回');
  } catch (error) {
    toast('审批失败：' + error.message);
  }
}

async function init() {
  try {
    const [meta, tickets, knowledge] = await Promise.all([
      api('/api/meta'), api('/api/tickets'), api('/api/knowledge'),
    ]);
    state.tickets = tickets;
    state.knowledge = knowledge;
    $('#navTicketCount').textContent = meta.ticket_count;
    $('#modeText').textContent = meta.mode;
    renderTickets();
    renderHomeCase();
    if (tickets.length) selectTicket(tickets[0].ticket_id);
    $('#knowledgeGrid').innerHTML = knowledge.map(item => `
      <article class="knowledge-card"><span class="source-chip">${esc(item.id)}</span>
      <h2>${esc(item.title)}</h2><p>${esc(item.content)}</p></article>`).join('');
    setView(location.hash.slice(1) || 'home', false);
  } catch (error) {
    toast('无法连接后端：' + error.message);
  }
}

document.querySelectorAll('.filter').forEach(button => button.addEventListener('click', () => {
  document.querySelectorAll('.filter').forEach(item => item.classList.remove('active'));
  button.classList.add('active');
  state.filter = button.dataset.filter;
  renderTickets();
}));
$('#searchInput').addEventListener('input', event => {
  state.query = event.target.value.trim().toLowerCase();
  renderTickets();
});
document.querySelectorAll('.view-nav[data-view]').forEach(button =>
  button.addEventListener('click', () => setView(button.dataset.view))
);
document.querySelectorAll('[data-go]').forEach(button =>
  button.addEventListener('click', () => setView(button.dataset.go))
);
$('#homeCaseButton').addEventListener('click', event => {
  const id = event.currentTarget.dataset.ticketId;
  if (!id) return;
  selectTicket(id);
  setView('process');
});
$('#processTicketTrigger').addEventListener('click', () => {
  const picker = $('#processPicker');
  picker.hidden = !picker.hidden;
  $('#processTicketTrigger').setAttribute('aria-expanded', String(!picker.hidden));
  if (!picker.hidden) { $('#pickerSearch').value = ''; renderPicker(); $('#pickerSearch').focus(); }
});
$('#pickerSearch').addEventListener('input', renderPicker);
document.addEventListener('click', event => {
  if (!event.target.closest('.picker-wrap')) closePicker();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') closePicker();
});
window.addEventListener('hashchange', () => setView(location.hash.slice(1), false));
init();
