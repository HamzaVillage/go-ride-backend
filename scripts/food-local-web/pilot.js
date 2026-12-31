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
let selectedCategory = '';
let offersOnly = false;
let discoveryRequest = 0;
let knownCategories = new Set();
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
  const node = element('button', label, {
    type: 'button',
    class: [options.primary ? 'primary' : '', options.className || ''].filter(Boolean).join(' ') || undefined,
    'aria-label': options.ariaLabel,
  });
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
  knownCategories = new Set();
  selectedCategory = '';
  menu = undefined;
  cart = [];
  invalidateQuote();
  await discovery();
}

function categoryAppearance(category = '') {
  if (/burger|sandwich/i.test(category)) return { icon: '🍔', tone: 'amber' };
  if (/rice|biryani|bowl/i.test(category)) return { icon: '🍛', tone: 'leaf' };
  if (/side|fries/i.test(category)) return { icon: '🍟', tone: 'gold' };
  if (/drink|juice/i.test(category)) return { icon: '🍋', tone: 'aqua' };
  if (/pizza/i.test(category)) return { icon: '🍕', tone: 'amber' };
  if (/dessert|sweet/i.test(category)) return { icon: '🍰', tone: 'gold' };
  return { icon: '🍴', tone: 'leaf' };
}

function symbol(value) {
  return element('span', value, { 'aria-hidden': 'true' });
}

function foodVisual(category, className) {
  const { icon, tone } = categoryAppearance(category);
  return container(className + ' tone-' + tone, symbol(icon));
}

function cartBar() {
  if (!cart.length) return document.createDocumentFragment();
  const units = cart.reduce((sum, item) => sum + item.quantity, 0);
  return container('market-cart-bar', button('View cart (' + units + ')', checkout,
    { primary: true, className: 'market-bag-button' }));
}

async function discovery() {
  clearPoll();
  const version = roleVersion;
  const request = ++discoveryRequest;
  const query = new URLSearchParams({ q: search, fulfillment_type: mode });
  if (selectedCategory) query.set('category', selectedCategory);
  if (offersOnly) query.set('offers', '1');
  if (mode === 'delivery') {
    const { lat, lng } = fixture.locations[addressKey];
    query.set('lat', lat);
    query.set('lng', lng);
  }
  const { branches, next_cursor: nextCursor } = await api('/food/restaurants?' + query);
  const current = () => version === roleVersion && request === discoveryRequest;
  if (!current()) return;
  for (const branch of branches) for (const name of branch.categories ?? []) knownCategories.add(name);

  const address = select([
    ['nearby', 'Gulberg, Lahore'],
    ['tooFar', 'North Gulberg, Lahore'],
  ], addressKey);
  address.setAttribute('aria-label', 'Delivery address');
  address.onchange = () => {
    addressKey = address.value;
    knownCategories = new Set();
    selectedCategory = '';
    invalidateQuote();
    discovery().catch(error => showNotice(error.message));
  };
  const location = mode === 'delivery'
    ? container('market-location', symbol('⌖'), inputLabel('Deliver to', address))
    : container('market-location', symbol('⌖'), container('market-location-copy',
      paragraph('Pick up in'), element('strong', 'Lahore')));
  const historyButton = button('Order history', history, { className: 'market-history' });
  historyButton.prepend(symbol('◷'));

  const delivery = button('Delivery', () => changeFulfillment('delivery'), { className: 'market-mode' });
  delivery.setAttribute('aria-pressed', String(mode === 'delivery'));
  const pickup = button('Self Pickup', () => changeFulfillment('pickup'), { className: 'market-mode' });
  pickup.setAttribute('aria-pressed', String(mode === 'pickup'));

  const queryInput = element('input', null, {
    type: 'search', value: search, placeholder: 'Search restaurants or dishes', maxlength: '100',
    'aria-label': 'Search restaurants or dishes', enterkeyhint: 'search',
  });
  const form = element('form', null, { class: 'market-search' }, [
    symbol('⌕'), queryInput, element('button', 'Search', { type: 'submit' }),
  ]);
  form.onsubmit = event => {
    event.preventDefault();
    search = queryInput.value.trim();
    discovery().catch(error => showNotice(error.message));
  };

  function filterCategory(name) {
    selectedCategory = name;
    return discovery();
  }
  const categories = container('market-categories');
  function drawCategories() {
    categories.replaceChildren(...['', ...knownCategories].map(name => {
      const label = name || 'All food';
      const tile = button(label, () => filterCategory(name), { className: 'market-category' });
      tile.setAttribute('aria-pressed', String(selectedCategory === name));
      tile.prepend(foodVisual(name, 'market-category-icon'));
      return tile;
    }));
  }
  drawCategories();

  const deal = branches.reduce((best, branch) => !branch.offer || (best && best.percent_off >= branch.offer.percent_off) ? best : branch.offer, null);
  const filterOffers = button(offersOnly ? 'Show all restaurants' : 'Explore offers', () => {
    offersOnly = !offersOnly;
    return discovery();
  }, { className: 'market-hero-action' });
  filterOffers.setAttribute('aria-pressed', String(offersOnly));
  const hero = deal || offersOnly ? container('market-hero',
    container('market-hero-copy',
      element('span', 'GO RIDE DEALS', { class: 'market-deal-label' }),
      heading(deal ? 'Up to ' + deal.percent_off + '% off' : 'Restaurant offers'),
      ...(deal ? [paragraph('Save up to ' + formatMoney(deal.cap_minor) + ' on eligible orders.')] : []),
      filterOffers),
    container('market-hero-mark', symbol('%')),
  ) : document.createDocumentFragment();

  const results = container('grid market-restaurant-grid');
  function appendBranches(items) {
    results.append(...items.map(branch => {
      const names = branch.categories ?? [];
      const time = branch.prep_minutes + (mode === 'delivery' ? Math.ceil(branch.route_seconds / 60) : 0);
      const visual = foodVisual(names[0], 'market-restaurant-art');
      if (branch.offer) visual.append(element('span', 'Up to ' + branch.offer.percent_off + '% off', { class: 'market-offer-chip' }));
      return container('market-restaurant',
        visual,
        container('market-restaurant-info',
          heading(branch.restaurant_name, 3),
          paragraph([branch.name, ...names.slice(0, 2)].join(' · '), 'muted'),
          container('market-stat-row',
            pill(time + ' min est.'),
            pill(mode === 'delivery' ? formatMoney(branch.delivery_fee_minor) + ' delivery' : 'Pay at pickup')),
          button('View menu', () => openMenu(branch.id), { className: 'market-menu-link' }),
        ),
      );
    }));
  }
  appendBranches(branches);
  if (!branches.length && !nextCursor) {
    results.append(container('market-empty', foodVisual('', 'market-category-icon'),
      heading('No restaurants found', 3),
      paragraph('Try another search, delivery address or fulfillment method.'),
      ...(search || selectedCategory || offersOnly ? [button('Clear filters', () => {
        search = '';
        selectedCategory = '';
        offersOnly = false;
        return discovery();
      })] : [])));
  }
  const more = container('row market-more');
  function loadMore(cursor) {
    if (!cursor) return more.replaceChildren();
    more.replaceChildren(button('Show more restaurants', async () => {
      query.set('after', cursor);
      const next = await api('/food/restaurants?' + query);
      if (!current()) return;
      for (const branch of next.branches) for (const name of branch.categories ?? []) knownCategories.add(name);
      drawCategories();
      appendBranches(next.branches);
      loadMore(next.next_cursor);
    }));
  }
  loadMore(nextCursor);
  render(
    container('market-top', container('market-topline', location, historyButton),
      heading('Find food', 1),
      container('market-modes', delivery, pickup), form),
    hero,
    container('market-section', heading('Browse categories'), categories),
    container('market-section', heading(search ? 'Search results' : offersOnly ? 'Restaurant offers' : 'Restaurants near you'), results, more),
    cartBar(),
  );
  window.scrollTo(0, 0);
}

async function openMenu(branchId) {
  discoveryRequest += 1;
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
  window.scrollTo(0, 0);
}

function drawMenu() {
  const groups = new Map();
  for (const item of menu.items) {
    if (!groups.has(item.category)) groups.set(item.category, []);
    groups.get(item.category).push(item);
  }
  const body = container('stack market-menu-list');
  const jump = container('market-menu-categories');
  for (const [category, items] of groups) {
    const section = element('section', null, { class: 'market-menu-section' }, [heading(category)]);
    jump.append(button(category, () => section.scrollIntoView({ block: 'start', behavior: 'smooth' })));
    body.append(section);
    for (const item of items) section.append(menuItem(item));
  }
  render(
    container('market-menu-top', button('Back to search', discovery, { className: 'market-back' }),
      container('market-menu-title', foodVisual(groups.keys().next().value, 'market-menu-emblem'),
        container('market-menu-name', heading(menu.branch.restaurant_name, 1),
          paragraph(menu.branch.address, 'muted'), pill(modeName(mode) + ' · ' + menu.branch.prep_minutes + ' min prep')))),
    ...(groups.size ? [jump, body] : [container('market-empty', heading('Menu unavailable', 2))]),
    cartBar(),
  );
}

function menuItem(item) {
  const controls = [];
  const size = select(item.variants.map(variant => [variant.id, variant.name + ' · +' + formatMoney(variant.price_delta_minor)]), item.variants[0]?.id);
  if (item.variants.length) controls.push(inputLabel('Size', size));
  const groups = item.groups.map(group => {
    const field = element('fieldset', null, {}, [
      element('legend', group.name + (group.min_choices ? ' · Choose at least ' + group.min_choices : ' · Optional')),
    ]);
    const boxes = group.options.map(option => {
      const checkbox = element('input', null, { type: 'checkbox' });
      field.append(element('label', null, { class: 'check market-checkbox' }, [
        checkbox, element('span', option.name + ' · +' + formatMoney(option.price_delta_minor)),
      ]));
      return { checkbox, option };
    });
    controls.push(field);
    return { group, boxes };
  });
  const quantity = element('input', null, { type: 'number', min: 1, max: 20, value: 1, 'aria-label': 'Quantity' });
  const calculate = () => {
    const addOns = groups.flatMap(({ boxes }) => boxes.filter(box => box.checkbox.checked));
    const variant = item.variants.find(entry => entry.id === Number(size.value));
    const unit = item.price_minor + (variant?.price_delta_minor || 0) +
      addOns.reduce((sum, box) => sum + box.option.price_delta_minor, 0);
    return { addOns, variant, unit };
  };
  const price = paragraph(formatMoney(item.price_minor), 'market-item-price');
  const updatePrice = () => { price.textContent = formatMoney(calculate().unit * (Number(quantity.value) || 1)); };
  size.onchange = updatePrice;
  quantity.oninput = updatePrice;
  for (const { boxes } of groups) for (const box of boxes) box.checkbox.onchange = updatePrice;
  const step = increment => () => {
    quantity.value = Math.min(20, Math.max(1, (Number(quantity.value) || 1) + increment));
    updatePrice();
  };
  const add = button('Add to cart', () => {
    if (!quantity.checkValidity() || !quantity.value) throw new Error('Choose a quantity from 1 to 20.');
    for (const { group, boxes } of groups) {
      const count = boxes.filter(box => box.checkbox.checked).length;
      if (count < group.min_choices || count > group.max_choices) throw new Error('Check your selections for ' + group.name + '.');
    }
    const { addOns, variant } = calculate();
    cart.push({
      item_id: item.id, name: item.name, quantity: Number(quantity.value),
      variant_id: variant?.id ?? null, modifier_ids: addOns.map(box => box.option.id),
      labels: [variant?.name, ...addOns.map(box => box.option.name)].filter(Boolean),
    });
    invalidateQuote();
    document.querySelector('.market-cart-bar')?.remove();
    screen.append(cartBar());
    showNotice(item.name + ' added to your cart.');
  }, { primary: true, className: 'market-add' });
  updatePrice();

  return container('market-item',
    container('market-item-top', container('market-item-text', heading(item.name, 3), paragraph(item.description, 'muted'), price),
      foodVisual(item.category, 'market-item-art')),
    ...(item.sold_out ? [pill('Sold out')] : [container('form market-customize', ...controls,
      container('market-item-actions',
        container('market-stepper', button('−', step(-1), { ariaLabel: 'Decrease quantity' }), quantity,
          button('+', step(1), { ariaLabel: 'Increase quantity' })),
        add))]),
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
  requestKey = priced.quote_id;
  const items = quote.items.map((line, index) => container('market-summary-row',
    container('market-checkout-line', element('strong', line.quantity + ' × ' + line.name),
      ...(cart[index].labels.length ? [paragraph(cart[index].labels.join(' · '), 'muted')] : []),
      paragraph(formatMoney(line.quantity * line.unit_price_minor))),
    button('Remove', () => {
      cart.splice(index, 1);
      invalidateQuote();
      if (!cart.length) return drawMenu();
      return checkout();
    }, { ariaLabel: 'Remove ' + line.name }),
  ));
  const moneyLine = (label, value, extraClass = '') =>
    container('market-summary-row ' + extraClass, paragraph(label), paragraph(value));
  const total = card(
    heading('Order total'),
    moneyLine('Items', formatMoney(quote.subtotal_minor)),
    ...(quote.offer ? [moneyLine(quote.offer.name, '−' + formatMoney(quote.discount_minor))] : []),
    moneyLine('Delivery fee', formatMoney(quote.delivery_fee_minor)),
    moneyLine('Total payable', formatMoney(quote.total_minor), 'market-summary-total total'),
    button('Place order', async () => {
      const order = await api('/food/orders', { body: { quote_id: quote.quote_id, idempotency_key: requestKey } });
      orderId = order.id;
      cart = [];
      invalidateQuote();
      await orderView();
    }, { primary: true }),
  );
  render(container('market-checkout',
    button('Back to menu', drawMenu, { className: 'market-back' }), heading('Checkout', 1),
    card(heading(mode === 'delivery' ? 'Cash on Delivery' : 'Pay at Pickup', 3),
      paragraph(mode === 'delivery' ? fixture.locations[addressKey].address : menu.branch.address)),
    card(heading(menu.branch.restaurant_name, 3), ...items), total));
  window.scrollTo(0, 0);
}

async function history() {
  clearPoll();
  discoveryRequest += 1;
  const version = roleVersion;
  const orders = await api('/food/orders');
  if (version !== roleVersion) return;
  const body = container('grid', ...orders.map(order => card(
    heading('Order #' + order.id, 3), paragraph(order.branch_name),
    container('market-stat-row', pill(stateNames[order.status]), pill(modeName(order.fulfillment_type))),
    paragraph(formatMoney(order.total_minor), 'market-order-value'),
    button('View order', () => { orderId = order.id; return orderView(); }),
  )));
  render(container('market-checkout', button('Back to search', discovery, { className: 'market-back' }),
    heading('Order history', 1), ...(orders.length ? [body] : [container('market-empty', paragraph('You have no food orders yet.'))])));
  window.scrollTo(0, 0);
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
  window.scrollTo(0, 0);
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
    const details = [pill(modeName(order.fulfillment_type)), heading(stateNames[order.status]), paragraph(order.branch.address), paragraph(formatMoney(order.total_minor), 'market-order-value')];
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
    const labels = { placed: 'Order placed', driver_assigned: 'Bike rider assigned' };
    const events = element('ol', null, { class: 'market-order-timeline' },
      order.events.map(event => element('li', null, {}, [
        element('strong', labels[event.event_type] || stateNames[event.event_type] || event.event_type.replaceAll('_', ' ')),
        element('time', new Date(event.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), { datetime: event.created_at }),
      ])));
    render(container('market-checkout',
      button('Back to search', discovery, { className: 'market-back' }), heading('Order #' + order.id, 1),
      container('card market-order-status', ...details), card(heading('Order updates'), events)));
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
  document.body.dataset.marketplace = String(role === 'customer');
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
    document.body.dataset.embedded = 'true';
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
