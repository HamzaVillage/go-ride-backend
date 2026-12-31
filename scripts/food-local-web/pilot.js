const apiRoot = new URL('../', import.meta.url);
const queryParams = new URLSearchParams(window.location.search);
const surface = queryParams.get('surface');
const authMode = queryParams.get('auth');
const opsPath = authMode === 'staff' ? '/admin/food-local' : '/local/ops';
const screen = document.querySelector('#screen');
const notice = document.querySelector('#notice');
const formatMoney = minor => 'PKR ' + new Intl.NumberFormat('en-PK', { maximumFractionDigits: 2 }).format(minor / 100);
const stateNames = {
  awaiting_restaurant: 'Waiting for restaurant', preparing: 'Preparing', ready: 'Ready',
  picked_up: 'Out for delivery', delivered: 'Delivered', collected: 'Collected',
  expired: 'Restaurant timed out', rejected: 'Rejected', cancelled: 'Cancelled',
};
const modeName = mode => mode === 'delivery' ? 'Delivery' : 'Self Pickup';
const issueLabels = {
  restaurant_unresponsive: 'Restaurant response overdue', no_bike: 'Bike assignment delayed',
  pickup_no_show: 'Pickup window missed', cancel_request: 'Cancellation requested',
  item_unavailable: 'Item unavailable', wrong_pin: 'Incorrect address pin',
  customer_unreachable: 'Customer unreachable', missing_pin: 'Missing handoff PIN',
  damaged_order: 'Damaged order', incomplete_order: 'Incomplete order', payment_issue: 'Payment issue',
};
const sharedIssues = ['damaged_order', 'incomplete_order', 'payment_issue'];

const terminal = new Set(['delivered', 'collected', 'expired', 'rejected', 'cancelled']);
let role = 'customer';
let mode = 'delivery';
let addressKey = 'nearby';
let search = '';
let menu;
let cart = [];
let orderId;
let quote;
let requestKey;
let roleVersion = 0;
let pollId;
let audioContext;
let seenPending = new Set();
let fixture;

async function api(route, { body, as = role } = {}) {
  const headers = {};
  if (fixture.tokens[as]) headers.Authorization = 'Bearer ' + fixture.tokens[as];
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(new URL(route.slice(1), apiRoot), {
    method: body === undefined ? 'GET' : 'POST',
    headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.message || 'Request failed.');
  return payload.data;
}

function element(tag, value, attributes = {}, children = []) {
  const node = document.createElement(tag);
  if (value !== undefined && value !== null) node.textContent = value;
  for (const [name, attribute] of Object.entries(attributes)) {
    if (attribute === undefined) continue;
    node.setAttribute(name, attribute);
  }
  node.append(...children);
  return node;
}
const heading = (value, level = 2) => element('h' + level, value);
const paragraph = (value, className) => element('p', value, { class: className });
const container = (className, ...children) => element('div', null, { class: className }, children);
const pill = value => element('span', value, { class: 'pill' });
const card = (...children) => container('card', ...children);

function showNotice(message) {
  notice.textContent = message;
  notice.hidden = !message;
}

function button(label, action, options = {}) {
  const node = element('button', label, { type: 'button', class: options.primary ? 'primary' : undefined });
  node.onclick = async () => {
    node.disabled = true;
    showNotice('');
    try {
      await action();
    } catch (error) {
      showNotice(error.message);
    } finally {
      node.disabled = false;
    }
  };
  return node;
}

function render(...nodes) {
  screen.replaceChildren(...nodes);
}
function clearPoll() {
  clearInterval(pollId);
  pollId = undefined;
}
function poll(task) {
  clearPoll();
  const version = roleVersion;
  let working = false;
  pollId = setInterval(async () => {
    if (working || version !== roleVersion) return;
    working = true;
    try {
      await task(version);
    } catch (error) {
      if (version === roleVersion) showNotice(error.message);
    } finally {
      working = false;
    }
  }, 2500);
}

function inputLabel(title, node) {
  return element('label', null, {}, [element('span', title), node]);
}

function select(options, selected) {
  const control = element('select');
  for (const [value, label] of options) control.append(element('option', label, { value }));
  control.value = selected;
  return control;
}

function invalidateQuote() {
  quote = undefined;
  requestKey = undefined;
}

async function changeFulfillment(next) {
  if (next === mode) return;
  if (cart.length && !window.confirm('Switch fulfillment method and start a new cart?')) return;
  mode = next;
  menu = undefined;
  cart = [];
  invalidateQuote();
  await discovery();
}

async function discovery() {
  clearPoll();
  const version = roleVersion;
  const query = new URLSearchParams({ q: search, fulfillment_type: mode });
  if (mode === 'delivery') {
    const { lat, lng } = fixture.locations[addressKey];
    query.set('lat', lat);
    query.set('lng', lng);
  }
  const { branches, next_cursor: nextCursor } = await api('/food/restaurants?' + query);
  if (version !== roleVersion) return;
  const delivery = button('Delivery', () => changeFulfillment('delivery'));
  delivery.setAttribute('aria-pressed', String(mode === 'delivery'));
  const pickup = button('Self Pickup', () => changeFulfillment('pickup'));
  pickup.setAttribute('aria-pressed', String(mode === 'pickup'));
  const queryInput = element('input', null, { type: 'search', value: search, placeholder: 'Zinger Burger or Burger House', maxlength: '100' });
  const form = element('form', null, { class: 'inline' }, [
    inputLabel('Search restaurants or dishes', queryInput), element('button', 'Search', { type: 'submit', class: 'primary' }),
  ]);
  form.onsubmit = event => {
    event.preventDefault();
    search = queryInput.value;
    discovery().catch(error => showNotice(error.message));
  };
  const address = select([
    ['nearby', 'Gulberg · 3.6 km by road'],
    ['tooFar', 'North Gulberg · 4.3 km by road'],
  ], addressKey);
  address.onchange = () => {
    addressKey = address.value;
    invalidateQuote();
    discovery().catch(error => showNotice(error.message));
  };
  const results = container('grid');
  function appendBranches(items) {
    results.append(...items.map(branch => card(
      heading(branch.restaurant_name, 3),
      paragraph(branch.name + ' · ' + branch.address, 'muted'),
      paragraph(mode === 'delivery' ? formatMoney(branch.delivery_fee_minor) + ' delivery' : 'Approx. ' + branch.prep_minutes + ' min to prepare'),
      button('View menu', () => openMenu(branch.id), { primary: true }),
    )));
  }
  appendBranches(branches);
  if (!branches.length && !nextCursor) results.append(paragraph('No matching branches for this search and fulfillment method.'));
  const more = container('row');
  function loadMore(cursor) {
    if (!cursor) return more.replaceChildren();
    more.replaceChildren(button('Show more restaurants', async () => {
      query.set('after', cursor);
      const next = await api('/food/restaurants?' + query);
      if (version !== roleVersion) return;
      appendBranches(next.branches);
      loadMore(next.next_cursor);
    }));
  }
  loadMore(nextCursor);
  const controls = [container('row', delivery, pickup)];
  if (mode === 'delivery') controls.push(inputLabel('Test delivery address', address));
  controls.push(form);
  render(
    heading('Find food', 1), container('toolbar stack', ...controls),
    container('toolbar row', button('Order history', history), ...(cart.length ? [button('View cart (' + cart.length + ')', checkout)] : [])),
    results, more,
  );
}

async function openMenu(branchId) {
  const version = roleVersion;
  const result = await api('/food/branches/' + branchId + '/menu?fulfillment_type=' + mode);
  if (version !== roleVersion) return;
  if (cart.length && menu?.branch.id !== branchId) {
    if (!window.confirm('Start a new cart for this branch?')) return;
    cart = [];
    invalidateQuote();
  }
  menu = result;
  drawMenu();
}

function drawMenu() {
  const body = container('stack');
  let category;
  for (const item of menu.items) {
    if (category !== item.category) {
      body.append(heading(item.category));
      category = item.category;
    }
    const controls = [];
    const size = select(item.variants.map(variant => [variant.id, variant.name + ' · +' + formatMoney(variant.price_delta_minor)]), item.variants[0]?.id);
    if (item.variants.length) controls.push(inputLabel('Size', size));
    const boxes = [];
    for (const group of item.groups) {
      const field = element('fieldset', null, {}, [
        element('legend', group.name + ' (' + group.min_choices + '–' + group.max_choices + ')'),
      ]);
      for (const option of group.options) {
        const checkbox = element('input', null, { type: 'checkbox' });
        boxes.push({ checkbox, option });
        field.append(element('label', null, { class: 'check' }, [
          checkbox, element('span', option.name + ' · +' + formatMoney(option.price_delta_minor)),
        ]));
      }
      controls.push(field);
    }
    const quantity = element('input', null, { type: 'number', min: 1, max: 20, value: 1 });
    const add = button('Add to cart', () => {
      if (!quantity.checkValidity() || !quantity.value) throw new Error('Choose a quantity from 1 to 20.');
      const addOns = boxes.filter(box => box.checkbox.checked);
      const variant = item.variants.find(entry => entry.id === Number(size.value));
      cart.push({
        item_id: item.id, name: item.name, quantity: Number(quantity.value),
        variant_id: variant?.id ?? null, modifier_ids: addOns.map(box => box.option.id),
        labels: [variant?.name, ...addOns.map(box => box.option.name)].filter(Boolean),
      });
      invalidateQuote();
      showNotice(item.name + ' added to your cart.');
      drawMenu();
    }, { primary: true });
    body.append(card(
      heading(item.name, 3), paragraph(item.description, 'muted'), paragraph(formatMoney(item.price_minor)),
      ...(item.sold_out ? [pill('Sold out')] : [container('form', ...controls, inputLabel('Quantity', quantity), add)]),
    ));
  }
  render(
    button('Back to search', discovery), heading(menu.branch.restaurant_name, 1),
    paragraph(menu.branch.address + ' · ' + modeName(mode), 'muted'),
    container('toolbar row', button('View cart (' + cart.length + ')', checkout, { primary: true })), body,
  );
}

async function checkout() {
  if (!cart.length) {
    showNotice('Add an item before checkout.');
    return;
  }
  const version = roleVersion;
  const lines = cart.map(({ item_id, quantity, variant_id, modifier_ids }) => ({ item_id, quantity, variant_id, modifier_ids }));
  const priced = await api('/food/quotes', { body: {
    branch_id: menu.branch.id, fulfillment_type: mode, items: lines,
    ...(mode === 'delivery' ? { delivery: fixture.locations[addressKey] } : {}),
  } });
  if (version !== roleVersion) return;
  quote = priced;
  requestKey = crypto.randomUUID();
  const items = quote.items.map((line, index) => container('inline',
    paragraph(line.quantity + ' × ' + line.name + (cart[index].labels.length ? ' · ' + cart[index].labels.join(', ') : '')),
    button('Remove', () => {
      cart.splice(index, 1);
      invalidateQuote();
      if (!cart.length) return drawMenu();
      return checkout();
    }),
  ));
  const total = card(
    heading('Order total'), paragraph('Items ' + formatMoney(quote.subtotal_minor)),
    ...(quote.offer ? [paragraph(quote.offer.name + ' −' + formatMoney(quote.discount_minor))] : []),
    paragraph('Delivery fee ' + formatMoney(quote.delivery_fee_minor)), paragraph(formatMoney(quote.total_minor), 'total'),
    paragraph(mode === 'delivery' ? 'Cash on Delivery · ' + fixture.locations[addressKey].address : 'Pay at Pickup · ' + menu.branch.address),
    button('Place order', async () => {
      const order = await api('/food/orders', { body: { quote_id: quote.quote_id, idempotency_key: requestKey } });
      orderId = order.id;
      cart = [];
      invalidateQuote();
      await orderView();
    }, { primary: true }),
  );
  render(button('Back to menu', drawMenu), heading('Checkout', 1), card(...items), total);
}

async function history() {
  clearPoll();
  const version = roleVersion;
  const orders = await api('/food/orders');
  if (version !== roleVersion) return;
  const body = container('grid', ...orders.map(order => card(
    heading('Order #' + order.id, 3), paragraph(order.branch_name), paragraph(stateNames[order.status], 'muted'),
    button('View order', () => { orderId = order.id; return orderView(); }),
  )));
  render(button('Back to search', discovery), heading('Order history', 1), ...(orders.length ? [body] : [paragraph('You have no food orders yet.')]));
}

function issueForm(reasons, submit) {
  const reason = select(reasons.map(key => [key, issueLabels[key]]), reasons[0]);
  const note = element('textarea', null, { maxlength: 500, rows: 2 });
  return element('details', null, {}, [
    element('summary', 'Report an issue'),
    container('form', inputLabel('Issue type', reason), inputLabel('What happened?', note),
      button('Send to Ops', async () => {
        await submit({ reason: reason.value, note: note.value });
        showNotice('Your order issue was sent to Ops.');
      })),
  ]);
}

function caseStatuses(cases) {
  return (cases || []).map(issue => paragraph(issueLabels[issue.reason] + ' · ' +
    (issue.status === 'open' ? 'Ops review open' : 'Resolved'), 'muted'));
}

async function orderView() {
  clearPoll();
  let previous;
  let finished = false;
  const load = async version => {
    const order = await api('/food/orders/' + orderId);
    if (version !== roleVersion) return;
    const signature = JSON.stringify(order);
    if (previous === signature) return;
    previous = signature;
    finished = terminal.has(order.status);
    if (finished) clearPoll();
    const details = [heading(stateNames[order.status]), paragraph(order.branch.address), paragraph(formatMoney(order.total_minor))];
    if (order.status === 'preparing' && order.ready_at) {
      details.push(paragraph('Estimated ready at ' + new Date(order.ready_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })));
    }
    if (order.fulfillment_type === 'pickup' && order.status === 'ready' && order.ready_at) {
      const pickupUntil = new Date(new Date(order.ready_at).getTime() + 30 * 60 * 1000);
      details.push(paragraph('Pickup window ends at ' + pickupUntil.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })));
    }
    if (order.handoff_code) {
      details.push(paragraph(order.fulfillment_type === 'pickup' ? 'Show this code at the counter.' : 'Give this code to the driver at delivery.'));
      details.push(paragraph(order.handoff_code, 'code'));
    }
    if (order.status === 'awaiting_restaurant') {
      details.push(button('Cancel order', async () => {
        await api('/food/orders/' + orderId + '/cancel', { body: {} });
        return orderView();
      }));
    }
    const accepted = ['preparing', 'ready', 'picked_up'].includes(order.status);
    const reasons = [
      ...(accepted ? ['cancel_request'] : []),
      ...(order.fulfillment_type === 'delivery' ? ['wrong_pin'] : []), 'missing_pin', ...sharedIssues,
    ];
    details.push(...caseStatuses(order.cases), issueForm(reasons, async body => {
      await api('/food/orders/' + order.id + '/issues', { body });
      await orderView();
    }));
    const events = element('ol', null, {}, order.events.map(event => element('li', stateNames[event.event_type] || event.event_type.replaceAll('_', ' '))));
    render(button('Back to search', discovery), heading('Order #' + order.id, 1), card(...details), card(heading('Order updates'), events));
  };
  await load(roleVersion);
  if (!finished) poll(load);
}

async function sound() {
  audioContext ||= new AudioContext();
  await audioContext.resume();
  beep();
}
function beep() {
  if (audioContext?.state !== 'running') return;
  const oscillator = audioContext.createOscillator();
  const gain = audioContext.createGain();
  oscillator.frequency.value = 670;
  gain.gain.value = .08;
  oscillator.connect(gain);
  gain.connect(audioContext.destination);
  oscillator.start();
  oscillator.stop(audioContext.currentTime + .17);
}

async function merchant(branchId) {
  clearPoll();
  const version = roleVersion;
  const branches = await api('/food/merchant/branches');
  if (version !== roleVersion) return;
  const branch = branches.find(entry => entry.id === branchId) || branches[0];
  if (!branch) return render(heading('Restaurant inbox', 1), paragraph('No branch access.'));
  const list = container('stack');
  let previous;
  const reminders = new Set();
  const load = async version => {
    const orders = await api('/food/merchant/branches/' + branch.id + '/inbox');
    if (version !== roleVersion) return;
    for (const order of orders) {
      if (order.status !== 'awaiting_restaurant') continue;
      const age = Date.now() - new Date(order.created_at).getTime();
      if (age >= 45000 && !reminders.has(order.id)) {
        reminders.add(order.id);
        beep();
        showNotice('Order #' + order.id + ' is still awaiting a response.');
      }
    }
    const signature = JSON.stringify(orders);
    if (previous === signature) return;
    previous = signature;
    const pending = new Set(orders.filter(order => order.status === 'awaiting_restaurant').map(order => order.id));
    if ([...pending].some(order => !seenPending.has(order))) beep();
    seenPending = pending;
    const cards = orders.map(order => {
      const controls = [];
      const action = async (type, body = {}) => {
        await api('/food/merchant/branches/' + branch.id + '/orders/' + order.id + '/' + type, { body });
        await load(version);
      };
      if (order.status === 'awaiting_restaurant') {
        const prep = element('input', null, { type: 'number', min: 1, max: 90, value: 20 });
        const reason = element('input', null, { maxlength: 200, placeholder: 'Reason for rejection' });
        controls.push(
          container('inline', inputLabel('Prep time in minutes', prep), button('Accept', () => action('accept', { prep_minutes: Number(prep.value) }), { primary: true })),
          container('inline', inputLabel('Reason for rejection', reason), button('Reject', () => action('reject', { reason: reason.value }))),
        );
      }
      if (order.status === 'preparing') controls.push(button('Mark ready', () => action('ready'), { primary: true }));
      if (order.status === 'ready' && order.fulfillment_type === 'pickup') {
        const code = element('input', null, { inputmode: 'numeric', maxlength: 6 });
        const cash = element('input', null, { type: 'checkbox' });
        controls.push(container('inline', inputLabel('Customer collection code', code),
          element('label', null, { class: 'check' }, [cash, element('span', 'Cash received')]),
          button('Confirm collection', () => action('collect', { code: code.value, cash_received: cash.checked }), { primary: true })));
      }
      if (order.pickup_code) controls.push(paragraph('Verify bike pickup code ' + order.pickup_code + ' at handoff.'));
      controls.push(...caseStatuses(order.cases), issueForm([
        ...(['preparing', 'ready'].includes(order.status) ? ['item_unavailable'] : []), ...sharedIssues,
      ], body => action('issue', body)));
      return card(heading('Order #' + order.id, 3), pill(modeName(order.fulfillment_type)),
        paragraph(stateNames[order.status]),
        ...(order.status === 'awaiting_restaurant' ? [paragraph('Respond by ' + new Date(order.response_by).toLocaleTimeString(), 'muted')] : []),
        element('ul', null, {}, order.items.map(item => element('li',
          item.quantity + ' × ' + item.name + (item.options.length ? ' · ' + item.options.map(option => option.name).join(', ') : '')))),
        ...(order.customer_notes ? [paragraph(order.customer_notes)] : []),
        container('stack', ...controls));
    });
    list.replaceChildren(...(cards.length ? cards : [paragraph('No active kitchen orders.')]));
  };
  const menuPanel = container('stack');
  const showAvailability = async () => {
    const items = await api('/food/merchant/branches/' + branch.id + '/menu');
    menuPanel.replaceChildren(card(heading('Menu availability'), ...items.map(item => container('inline',
      paragraph(item.name + (item.sold_out ? ' · Sold out' : ' · Available')),
      button(item.sold_out ? 'Make available' : 'Mark sold out', async () => {
        await api('/food/merchant/branches/' + branch.id + '/menu/' + item.id + '/availability', { body: { sold_out: !item.sold_out } });
        await showAvailability();
      }),
    ))));
  };
  const switchBranch = select(branches.map(entry => [entry.id, entry.name]), branch.id);
  switchBranch.onchange = () => {
    roleVersion += 1;
    merchant(Number(switchBranch.value)).catch(error => showNotice(error.message));
  };
  const pause = body => async () => {
    await api('/food/merchant/branches/' + branch.id + '/pause', { body });
    await merchant(branch.id);
  };
  const settings = branch.role === 'manager' ? [
    button(branch.pause_delivery ? 'Resume delivery' : 'Pause delivery', pause({ fulfillment_type: 'delivery', paused: !branch.pause_delivery })),
    button(branch.pause_pickup ? 'Resume pickup' : 'Pause pickup', pause({ fulfillment_type: 'pickup', paused: !branch.pause_pickup })),
    ...(branch.missed_order_pause ? [button('Confirm branch ready and resume', pause({ resume_missed_orders: true }), { primary: true })] : []),
  ] : [];
  render(heading('Restaurant inbox', 1), paragraph(branch.name + ' · ' + branch.address),
    container('toolbar row', inputLabel('Branch', switchBranch), button('Enable order sound', sound), button('Menu availability', showAvailability), ...settings),
    container('stack', menuPanel, list));
  await load(roleVersion);
  poll(load);
}

async function driver() {
  let online = false;
  let lastPresence = 0;
  let previous;
  const list = container('stack');
  const availability = button('Go online', async () => {
    await api('/food/driver/presence', { body: { ...fixture.bikePoint, online: !online } });
    online = !online;
    lastPresence = Date.now();
    availability.textContent = online ? 'Go offline' : 'Go online';
    await load(roleVersion);
  }, { primary: true });
  const load = async version => {
    if (online && Date.now() - lastPresence > 25000) {
      await api('/food/driver/presence', { body: { ...fixture.bikePoint, online: true } });
      lastPresence = Date.now();
    }
    const jobs = await api('/food/driver/jobs');
    if (version !== roleVersion) return;
    const signature = JSON.stringify([jobs, online]);
    if (previous === signature) return;
    previous = signature;
    if (jobs.current) {
      const job = jobs.current;
      const controls = [];
      if (job.status === 'ready') {
        controls.push(button('Confirm branch pickup', async () => {
          await api('/food/driver/orders/' + job.id + '/pickup', { body: { code: job.pickup_code } });
          await load(version);
        }, { primary: true }));
      }
      if (job.status === 'picked_up') {
        const code = element('input', null, { inputmode: 'numeric', maxlength: 6 });
        const cash = element('input', null, { type: 'checkbox' });
        controls.push(container('inline',
          inputLabel('Customer delivery PIN', code), element('label', null, { class: 'check' }, [cash, element('span', 'Cash received')]),
          button('Complete delivery', async () => {
            await api('/food/driver/orders/' + job.id + '/deliver', { body: { code: code.value, cash_received: cash.checked } });
            await load(version);
          }, { primary: true }),
        ));
      }
      controls.push(...caseStatuses(job.cases), issueForm(['wrong_pin', 'customer_unreachable', 'missing_pin', ...sharedIssues], async body => {
        await api('/food/driver/orders/' + job.id + '/issue', { body });
        await load(version);
      }));
      list.replaceChildren(card(
        heading('Order #' + job.id), paragraph(stateNames[job.status]), paragraph('Pickup · ' + job.branch_address),
        paragraph('Delivery · ' + job.delivery_address), paragraph('COD · ' + formatMoney(job.total_minor)),
        ...(job.status !== 'picked_up' ? [paragraph('Branch pickup code ' + job.pickup_code)] : []), ...controls,
      ));
    } else {
      list.replaceChildren(...(jobs.offers.length ? jobs.offers.map(offer => card(
        heading('Order #' + offer.id, 3), paragraph(offer.branch_name + ' → ' + offer.delivery_zone),
        paragraph('COD · ' + formatMoney(offer.total_minor)), button('Accept delivery', async () => {
          await api('/food/driver/offers/' + offer.id + '/accept', { body: {} });
          await load(version);
        }, { primary: true }),
      )) : [paragraph(online ? 'Waiting for bike delivery offers.' : 'Go online to receive local test offers.')]));
    }
  };
  render(heading('Bike delivery', 1), container('toolbar row', availability), list);
  await load(roleVersion);
  poll(load);
}

async function ops() {
  const list = container('stack');
  const setup = container('stack');
  const casesPanel = container('stack');
  let caseSignature;
  const load = async version => {
    const { orders, branches, ledger, cases } = await api(opsPath);
    if (version !== roleVersion) return;
    const signature = JSON.stringify(cases);
    if (signature !== caseSignature && !casesPanel.contains(document.activeElement)) {
      caseSignature = signature;
      casesPanel.replaceChildren(heading('Order exceptions'),
        ...(cases.length ? cases.map(renderCase) : [paragraph('No order exceptions.')]));
    }
    list.replaceChildren(
      card(heading('Branches'), ...branches.map(branch => paragraph(
        branch.restaurant + ' · ' + branch.name + ' · ' +
        [branch.delivery_enabled ? 'Delivery ' + branch.max_delivery_metres / 1000 + ' km' : null, branch.pickup_enabled ? 'Self Pickup' : null,
          branch.missed_order_pause ? 'Paused after missed orders' : null].filter(Boolean).join(' / '),
      ))),
      card(heading('Collected cash'),
        paragraph('Driver COD · ' + formatMoney(ledger.driver_cod_collected || 0)),
        paragraph('Counter payments · ' + formatMoney(ledger.merchant_cash_collected || 0))),
      ...orders.map(order => card(
        heading('Order #' + order.id + ' · ' + order.branch, 3),
        paragraph(modeName(order.fulfillment_type) + ' · ' + stateNames[order.status]),
        ...(order.needs_response ? [pill('Restaurant response overdue')] : []),
        paragraph(formatMoney(order.total_minor) + ' · Payment ' + order.payment_state),
      )),
    );
  };
  function renderCase(issue) {
    const summary = [
      heading('Order #' + issue.order_id + ' · ' + issueLabels[issue.reason], 3),
      paragraph(issue.branch + ' · ' + issue.reporter_type + ' · ' + issue.status, 'muted'),
    ];
    if (issue.note) summary.push(paragraph(issue.note));
    if (issue.resolution_note) summary.push(paragraph(issue.resolution_note));
    if (issue.platform_minor !== null) {
      summary.push(paragraph('Prepared-food cost · Merchant ' + formatMoney(issue.merchant_minor) + ' · GoRide ' + formatMoney(issue.platform_minor)));
    }
    if (issue.status !== 'open') return card(...summary);
    const canCancel = ['preparing', 'ready', 'picked_up'].includes(issue.order_status);
    const canRetry = issue.reason === 'no_bike' && issue.order_status === 'ready';
    const choices = canRetry ? [['retry_dispatch', 'Retry bike dispatch']] : [['handled', 'Mark handled']];
    if (canCancel) choices.push(['cancel_order', 'Cancel order']);
    const decision = select(choices, choices[0][0]);
    const note = element('textarea', null, { maxlength: 500, rows: 2 });
    const merchant = element('input', null, { type: 'number', min: 0, step: '.01', placeholder: '0' });
    const platform = element('input', null, { type: 'number', min: 0, step: '.01', placeholder: '0' });
    const custody = element('input', null, { type: 'checkbox' });
    const costs = container('stack', paragraph('Enter zero for a party with no prepared-food cost.'),
      container('inline', inputLabel('Merchant cost (PKR)', merchant), inputLabel('GoRide cost (PKR)', platform)),
      ...(issue.order_status === 'picked_up' ? [element('label', null, { class: 'check' }, [custody, element('span', 'Collected package accounted for')])] : []));
    costs.hidden = true;
    decision.onchange = () => { costs.hidden = decision.value !== 'cancel_order'; };
    const form = container('form', inputLabel('Resolution', decision), inputLabel('Resolution note', note), costs,
      button('Save resolution', async () => {
        if (decision.value === 'cancel_order' && (!merchant.value || !platform.value || !merchant.checkValidity() || !platform.checkValidity())) {
          throw new Error('Enter both cost amounts, using zero where applicable.');
        }
        await api(opsPath + '/cases/' + issue.id + '/resolve', { body: {
          action: decision.value, note: note.value,
          merchant_minor: Math.round(Number(merchant.value) * 100), platform_minor: Math.round(Number(platform.value) * 100),
          custody_confirmed: custody.checked,
        } });
        if (casesPanel.contains(document.activeElement)) document.activeElement.blur();
        await load(roleVersion);
      }, { primary: true }));
    return card(...summary, element('details', null, {}, [element('summary', 'Resolve case'), form]));
  }
  async function showSetup() {
    if (setup.childElementCount) return setup.replaceChildren();
    const restaurant = element('input', null, { required: true, maxlength: 160 });
    const branch = element('input', null, { required: true, maxlength: 160 });
    const address = element('input', null, { required: true, maxlength: 255 });
    const item = element('input', null, { required: true, maxlength: 160 });
    const price = element('input', null, { type: 'number', min: '.01', max: '100000', step: '.01', required: true });
    const distance = element('input', null, { type: 'number', min: 2, max: 5, step: '.1', value: 4 });
    const delivery = element('input', null, { type: 'checkbox', checked: '' });
    const pickup = element('input', null, { type: 'checkbox', checked: '' });
    const form = element('form', null, { class: 'form' }, [
      paragraph('Test branches use the Gulberg route fixture and appear in the shared local restaurant account.', 'muted'),
      container('inline', inputLabel('Restaurant brand', restaurant), inputLabel('Branch name', branch), inputLabel('Branch address', address)),
      container('inline',
        element('label', null, { class: 'check' }, [delivery, element('span', 'Delivery')]),
        element('label', null, { class: 'check' }, [pickup, element('span', 'Self Pickup')]),
        inputLabel('Delivery limit (km)', distance)),
      container('inline', inputLabel('First menu item', item), inputLabel('Item price (PKR)', price)),
      element('button', 'Register branch', { type: 'submit', class: 'primary' }),
    ]);
    form.onsubmit = async event => {
      event.preventDefault();
      const save = form.querySelector('button');
      save.disabled = true;
      try {
        const created = await api(opsPath + '/branches', { body: {
          restaurant: restaurant.value, branch: branch.value, address: address.value, item: item.value,
          price_minor: Math.round(Number(price.value) * 100), delivery_metres: Math.round(Number(distance.value) * 1000),
          delivery: delivery.checked, pickup: pickup.checked, lat: 31.5145, lng: 74.3467,
        } });
        setup.replaceChildren();
        showNotice(created.name + ' registered.');
        await load(roleVersion);
      } catch (error) {
        showNotice(error.message);
      } finally {
        save.disabled = false;
      }
    };
    setup.replaceChildren(card(heading('Register a test branch'), form));
  }
  render(heading('Food operations', 1), container('toolbar row', button('Add restaurant branch', showSetup, { primary: true })),
    container('stack', setup, casesPanel, list));
  await load(roleVersion);
  poll(load);
}

const views = { customer: discovery, merchant, bike: driver, ops };
async function selectRole(next) {
  role = next;
  roleVersion += 1;
  clearPoll();
  showNotice('');
  document.querySelectorAll('nav button').forEach(tab => tab.setAttribute('aria-pressed', String(tab.dataset.role === role)));
  await views[role]();
}
function embeddingToken() {
  return new Promise((resolve, reject) => {
    const mobileEvent = 'goride-food-auth-available';
    function cleanup() {
      clearTimeout(timer);
      window.removeEventListener(mobileEvent, receiveMobile);
      window.removeEventListener('message', receiveStaff);
    }
    function accept(token) {
      if (typeof token !== 'string' || !token) return;
      cleanup();
      resolve(token);
    }
    function receiveMobile() {
      const token = window.__goRideLocalFoodToken;
      delete window.__goRideLocalFoodToken;
      accept(token);
    }
    function receiveStaff(event) {
      if (event.source !== window.parent || event.origin !== window.location.origin) return;
      if (event.data?.type === 'goride-food-auth') accept(event.data.token);
    }
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('No debug session received. Sign in and reopen Food.'));
    }, 10000);
    if (authMode === 'mobile') {
      window.addEventListener(mobileEvent, receiveMobile);
      receiveMobile();
    } else {
      window.addEventListener('message', receiveStaff);
      window.parent.postMessage({ type: 'goride-food-auth-ready' }, window.location.origin);
    }
  });
}

try {
  const embedded = (authMode === 'staff' && surface === 'ops') ||
    (authMode === 'mobile' && ['bike', 'customer'].includes(surface));
  if (embedded) {
    document.querySelector('nav').hidden = true;
    const [token, locationData] = await Promise.all([
      embeddingToken(),
      fetch(new URL('local/fixture-locations', apiRoot)).then(response => response.json()),
    ]);
    fixture = { ...locationData, tokens: { [surface]: token } };
  } else {
    fixture = await fetch(new URL('local/fixtures', apiRoot)).then(response => response.json());
  }
  document.querySelectorAll('nav button').forEach(tab => {
    tab.onclick = () => selectRole(tab.dataset.role).catch(error => showNotice(error.message));
  });
  const initialRole = Object.hasOwn(views, surface) ? surface : 'customer';
  if (surface === initialRole) document.querySelector('nav').hidden = true;
  await selectRole(initialRole);
} catch (error) {
  render(heading('GoRide Food', 1), paragraph('Could not load the local pilot.'));
  showNotice(error.message);
}
