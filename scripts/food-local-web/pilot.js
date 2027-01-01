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
let selectedCategory = '';
let offersOnly = false;
let discoveryRequest = 0;
let knownCategories = new Set();
let menu;
let menuBranch;
let menuBack;
let cart = [];
let orderId;
let quote;
let requestKey;
let roleVersion = 0;
let stopLiveRefresh;
let socketClient;
let audioContext;
let seenPending = new Set();
let fixture;

async function api(route, { body, as = role, signal } = {}) {
  const headers = {};
  if (fixture.tokens[as]) headers.Authorization = 'Bearer ' + fixture.tokens[as];
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(new URL(route.slice(1), apiRoot), {
    method: body === undefined ? 'GET' : 'POST', signal,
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
  stopLiveRefresh?.();
  stopLiveRefresh = undefined;
}

function loadSocketClient() {
  if (window.io) return Promise.resolve(window.io);
  socketClient ||= new Promise((resolve, reject) => {
    const script = element('script', null, { src: new URL('socket.io/socket.io.js', apiRoot).href });
    script.onload = () => window.io ? resolve(window.io) : reject(new Error('Socket client unavailable'));
    script.onerror = () => reject(new Error('Socket client unavailable'));
    document.head.append(script);
  }).catch(error => {
    socketClient = null;
    throw error;
  });
  return socketClient;
}

function poll(task) {
  clearPoll();
  const version = roleVersion;
  const surface = role;
  let socket;
  let stopped = false;
  let pending = false;
  let working = false;
  const refresh = async () => {
    if (stopped || version !== roleVersion) return;
    if (working) { pending = true; return; }
    working = true;
    try {
      await task(version);
    } catch (error) {
      if (!stopped && version === roleVersion) showNotice(error.message);
    } finally {
      working = false;
      if (pending) { pending = false; void refresh(); }
    }
  };
  const timer = setInterval(refresh, surface === 'bike' ? 5000 : 8000);
  loadSocketClient().then(connect => {
    if (stopped) return;
    socket = connect(new URL('/food-live', apiRoot).href, {
      path: new URL('socket.io', apiRoot).pathname,
      auth: { surface, token: fixture.tokens[surface] },
      transports: ['websocket', 'polling'],
    });
    socket.on('food:ready', refresh);
    socket.on('food:changed', refresh);
  }).catch(() => {});
  stopLiveRefresh = () => {
    stopped = true;
    clearInterval(timer);
    socket?.disconnect();
  };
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

function setFulfillment(next) {
  if (next === mode) return false;
  if (cart.length && !window.confirm('Switch fulfillment method and start a new cart?')) return false;
  mode = next;
  knownCategories = new Set();
  selectedCategory = '';
  menu = undefined;
  cart = [];
  invalidateQuote();
  return true;
}

function discoveryQuery(type = mode) {
  const query = new URLSearchParams({ fulfillment_type: type });
  if (type === 'delivery') {
    const { lat, lng } = fixture.locations[addressKey];
    query.set('lat', lat);
    query.set('lng', lng);
  }
  return query;
}

const estimateMinutes = branch => branch.prep_minutes + (mode === 'delivery' ? Math.ceil(branch.route_seconds / 60) : 0);
const fulfillmentPrice = branch => mode === 'pickup' ? 'Pay at pickup'
  : branch.delivery_fee_minor === 0 ? 'Free delivery' : formatMoney(branch.delivery_fee_minor) + ' delivery';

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

function foodVisual(category, className, photo) {
  const { icon, tone } = categoryAppearance(category);
  const fallback = symbol(icon);
  const visual = container(className + ' tone-' + tone, fallback);
  if (!photo) return visual;
  const uploadRoot = new URL('uploads/', apiRoot);
  let url;
  try {
    url = new URL(photo, apiRoot);
  } catch {
    return visual;
  }
  if (url.origin !== uploadRoot.origin || !url.pathname.startsWith(uploadRoot.pathname)) return visual;
  const image = element('img', null, { alt: '', loading: 'lazy' });
  image.addEventListener('load', () => { fallback.hidden = true; }, { once: true });
  image.addEventListener('error', () => image.remove(), { once: true });
  image.src = url.href;
  visual.append(image);
  return visual;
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
  const query = discoveryQuery();
  if (selectedCategory) query.set('category', selectedCategory);
  if (offersOnly) query.set('offers', '1');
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

  const delivery = button('Delivery', () => { if (setFulfillment('delivery')) return discovery(); }, { className: 'market-mode' });
  delivery.setAttribute('aria-pressed', String(mode === 'delivery'));
  const pickup = button('Self Pickup', () => { if (setFulfillment('pickup')) return discovery(); }, { className: 'market-mode' });
  pickup.setAttribute('aria-pressed', String(mode === 'pickup'));

  const searchButton = button('Search restaurants or dishes', () => openFoodSearch(), { className: 'market-search-launch' });
  searchButton.prepend(symbol('⌕'));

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
    results.append(...items.map(branch => restaurantCard(branch)));
  }
  appendBranches(branches);
  if (!branches.length && !nextCursor) {
    results.append(container('market-empty', foodVisual('', 'market-category-icon'),
      heading('No restaurants found', 3),
      paragraph('Try another search, delivery address or fulfillment method.'),
      ...(selectedCategory || offersOnly ? [button('Clear filters', () => {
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
      container('market-modes', delivery, pickup), searchButton),
    hero,
    container('market-section', heading('Browse categories'), categories),
    container('market-section', heading(offersOnly ? 'Restaurant offers' : 'Restaurants near you'), results, more),
    cartBar(),
  );
  window.scrollTo(0, 0);
}

function restaurantCard(branch, { back, dishes = [] } = {}) {
  const names = branch.categories ?? [];
  const visual = foodVisual(names[0], 'market-restaurant-art');
  if (branch.offer) visual.append(element('span', 'Up to ' + branch.offer.percent_off + '% off', { class: 'market-offer-chip' }));
  return container('market-restaurant',
    visual,
    container('market-restaurant-info',
      heading(branch.restaurant_name, 3),
      paragraph([branch.name, ...names.slice(0, 2)].join(' · '), 'muted'),
      container('market-stat-row', pill(estimateMinutes(branch) + ' min est.'), pill(fulfillmentPrice(branch))),
      ...(dishes.length ? [container('search-preview-dishes', ...dishes.slice(0, 3).map(item =>
        button(item.name + ' · ' + formatMoney(item.price_minor),
          () => openMenu(branch, { back, itemId: item.id }))))] : []),
      button('View menu', () => openMenu(branch, { back }), { className: 'market-menu-link' }),
    ),
  );
}

function matchedName(parent, name, query) {
  const position = name.toLocaleLowerCase().indexOf(query.toLocaleLowerCase());
  if (position < 0 || !query) {
    parent.textContent = name;
    return;
  }
  parent.append(name.slice(0, position), element('strong', name.slice(position, position + query.length)),
    name.slice(position + query.length));
}

function openFoodSearch(saved = {}) {
  clearPoll();
  discoveryRequest += 1;
  const state = { query: '', tab: 'restaurants', sort: 'relevant', deals: false, free: false, ...saved };
  let timer;
  let controller;
  let submitted = Boolean(saved.query);
  let pages;
  const input = element('input', null, {
    type: 'search', value: state.query, placeholder: 'Restaurant or dish',
    'aria-label': 'Search restaurants or dishes', maxlength: '100', enterkeyhint: 'search',
  });
  const left = button('←', () => { controller?.abort(); return discovery(); },
    { ariaLabel: 'Back to Food', className: 'search-back' });
  const clear = button('×', () => {
    input.value = '';
    queueSuggestions();
    input.focus();
  }, { ariaLabel: 'Clear search', className: 'search-clear' });
  clear.hidden = !input.value;
  const form = element('form', null, { class: 'food-search-form' }, [
    left, container('food-search-input', symbol('⌕'), input, clear),
    element('button', 'Search', { type: 'submit', class: 'food-search-submit' }),
  ]);
  const results = container('food-search-content');
  results.setAttribute('aria-live', 'polite');
  const controls = container('food-search-controls');
  const closeRequest = () => {
    clearTimeout(timer);
    controller?.abort();
  };
  const back = () => openFoodSearch({ ...state });
  const current = () => screen.contains(input);

  function searchParams() {
    const query = discoveryQuery();
    query.set('q', state.query);
    query.set('include_dishes', '1');
    if (submitted && state.deals) query.set('offers', '1');
    if (submitted && state.free && mode === 'delivery') query.set('free_delivery', '1');
    return query;
  }

  function showSuggestions(payload) {
    const branches = new Map(payload.branches.map(branch => [branch.id, branch]));
    const suggestions = [
      ...payload.branches.slice(0, 4).map(branch => [branch.restaurant_name, branch.name + ' · Restaurant', '▦',
        () => { submitted = true; return openMenu(branch, { back }); }]),
      ...payload.dishes.slice(0, 5).map(item => [item.name, branches.get(item.branch_id).restaurant_name + ' · Dish', '⌕',
        () => { submitted = true; return openMenu(branches.get(item.branch_id), { back, itemId: item.id }); }]),
    ];
    results.replaceChildren(
      ...(suggestions.length ? [heading('Suggestions', 2), ...suggestions.map(([name, meta, glyph, action]) => {
        const suggestion = button('', action, { className: 'food-suggestion' });
        const title = element('span', null, { class: 'suggestion-name' });
        matchedName(title, name, state.query);
        suggestion.append(container('suggestion-icon', symbol(glyph)), container('suggestion-copy', title, paragraph(meta, 'muted')), symbol('↗'));
        return suggestion;
      })] : [paragraph('No matching restaurants or dishes.', 'muted')]),
    );
  }

  function queueSuggestions() {
    closeRequest();
    submitted = false;
    pages = null;
    controls.replaceChildren();
    state.query = input.value.trim();
    clear.hidden = !input.value;
    if (state.query.length < 2) {
      results.replaceChildren(paragraph('Enter a restaurant name or dish.', 'muted'));
      return;
    }
    const query = searchParams();
    const pending = new AbortController();
    controller = pending;
    timer = setTimeout(async () => {
      try {
        const payload = await api('/food/restaurants?' + query, { signal: pending.signal });
        if (current() && !submitted && !pending.signal.aborted) showSuggestions(payload);
      } catch (error) {
        if (error.name !== 'AbortError' && current()) showNotice(error.message);
      }
    }, 220);
  }

  function pressFilter(label, active, action) {
    const control = button(label, action, { className: 'food-search-chip' });
    control.setAttribute('aria-pressed', String(active));
    return control;
  }

  function drawResults() {
    const tabBar = container('food-search-tabs', ...['restaurants', 'dishes'].map(tab =>
      pressFilter(tab === 'restaurants' ? 'Restaurants' : 'Dishes', state.tab === tab, () => {
        state.tab = tab;
        drawResults();
      })));
    const sort = select([
      ['relevant', 'Default order'], ['fastest', 'Shortest estimate'],
      ...(mode === 'delivery' ? [['fee', 'Lowest delivery fee']] : []),
    ], state.sort);
    sort.setAttribute('aria-label', 'Sort results shown');
    sort.onchange = () => { state.sort = sort.value; drawResults(); };
    const filters = container('food-search-filters',
      pressFilter('Delivery', mode === 'delivery', () => {
        if (setFulfillment('delivery')) return submitSearch();
      }),
      pressFilter('Self Pickup', mode === 'pickup', () => {
        if (setFulfillment('pickup')) {
          if (state.sort === 'fee') state.sort = 'relevant';
          return submitSearch();
        }
      }),
      sort,
      pressFilter('Offers', state.deals, () => { state.deals = !state.deals; return submitSearch(); }),
      ...(mode === 'delivery' ? [pressFilter('Free delivery', state.free, () => { state.free = !state.free; return submitSearch(); })] : []),
    );
    controls.replaceChildren(tabBar, filters);
    const sortedBranches = [...pages.branches];
    if (state.sort === 'fastest') sortedBranches.sort((a, b) => estimateMinutes(a) - estimateMinutes(b));
    if (state.sort === 'fee' && mode === 'delivery') sortedBranches.sort((a, b) => a.delivery_fee_minor - b.delivery_fee_minor);
    const byBranch = new Map();
    for (const dish of pages.dishes) {
      if (!byBranch.has(dish.branch_id)) byBranch.set(dish.branch_id, []);
      byBranch.get(dish.branch_id).push(dish);
    }
    const total = state.tab === 'restaurants' ? sortedBranches.length : pages.dishes.length;
    const entries = state.tab === 'restaurants' ? sortedBranches.map(branch =>
      restaurantCard(branch, { back, dishes: byBranch.get(branch.id) })) : sortedBranches.flatMap(branch =>
      (byBranch.get(branch.id) ?? []).map(dish => container('food-dish-result',
        foodVisual(dish.category, 'market-category-icon'),
        container('food-dish-copy', heading(dish.name, 3),
          paragraph(branch.restaurant_name + ' · ' + branch.name, 'muted'), paragraph(formatMoney(dish.price_minor))),
        button('View dish', () => openMenu(branch, { back, itemId: dish.id })))));
    const next = pages.next_cursor ? [button('Load more results', async () => {
      const query = searchParams();
      query.set('after', pages.next_cursor);
      const old = pages;
      const nextPage = await api('/food/restaurants?' + query);
      if (!current() || pages !== old) return;
      pages = { branches: [...old.branches, ...nextPage.branches], dishes: [...old.dishes, ...nextPage.dishes], next_cursor: nextPage.next_cursor };
      drawResults();
    })] : [];
    const resultType = state.tab === 'restaurants'
      ? total === 1 ? 'restaurant' : 'restaurants'
      : total === 1 ? 'dish' : 'dishes';
    results.replaceChildren(heading(state.query ? 'Results for “' + state.query + '”' : 'Explore food', 2),
      paragraph(total + ' ' + resultType + (pages.next_cursor ? ' shown' : ''), 'muted'),
      ...(entries.length ? [container(state.tab === 'restaurants' ? 'food-result-restaurants' : 'food-result-dishes', ...entries)]
        : [container('market-empty', heading('No matches', 3), paragraph('Try another search or change the filters.'))]),
      ...next);
  }

  async function submitSearch() {
    closeRequest();
    submitted = true;
    state.query = input.value.trim();
    input.blur();
    const pending = new AbortController();
    controller = pending;
    try {
      const payload = await api('/food/restaurants?' + searchParams(), { signal: pending.signal });
      if (!current() || pending.signal.aborted) return;
      pages = payload;
      drawResults();
    } catch (error) {
      if (error.name !== 'AbortError' && current()) showNotice(error.message);
    }
  }

  input.oninput = queueSuggestions;
  form.onsubmit = event => { event.preventDefault(); submitSearch(); };
  render(container('food-search-page', form, controls, results), cartBar());
  window.scrollTo(0, 0);
  if (submitted) submitSearch();
  else {
    input.focus();
    queueSuggestions();
  }
}

async function openMenu(branch, { back = discovery, itemId } = {}) {
  const request = ++discoveryRequest;
  const version = roleVersion;
  const selectedMode = mode;
  const result = await api('/food/branches/' + branch.id + '/menu?fulfillment_type=' + mode);
  if (version !== roleVersion || selectedMode !== mode || request !== discoveryRequest) return;
  if (cart.length && menu?.branch.id !== branch.id) {
    if (!window.confirm('Start a new cart for this branch?')) return;
    cart = [];
    invalidateQuote();
  }
  menu = result;
  menuBranch = branch;
  menuBack = back;
  drawMenu(itemId);
}

async function switchMenuMode(next) {
  if (next === mode) return;
  const branchId = menu.branch.id;
  const query = discoveryQuery(next);
  query.set('branch_id', branchId);
  const { branches } = await api('/food/restaurants?' + query);
  if (!menu || menu.branch.id !== branchId) return;
  if (!branches.length) throw new Error('This branch is unavailable for ' + modeName(next).toLowerCase() + '.');
  const back = menuBack;
  if (setFulfillment(next)) await openMenu(branches[0], { back });
}

function pushMenuItem(item, quantity = 1, variant = null, addOns = []) {
  const variantId = variant?.id ?? null;
  const modifiers = addOns.map(box => box.option.id);
  const previous = cart.find(line => line.item_id === item.id && line.variant_id === variantId &&
    line.modifier_ids.length === modifiers.length && modifiers.every(id => line.modifier_ids.includes(id)));
  if (previous) {
    if (previous.quantity + quantity > 20) throw new Error('You can add up to 20 of this selection.');
    previous.quantity += quantity;
  } else {
    if (cart.length >= 30) throw new Error('Your cart can hold up to 30 different selections.');
    cart.push({
      item_id: item.id, name: item.name, quantity, variant_id: variantId, modifier_ids: modifiers,
      labels: [variant?.name, ...addOns.map(box => box.option.name)].filter(Boolean),
    });
  }
  invalidateQuote();
  document.querySelector('.market-cart-bar')?.remove();
  screen.append(cartBar());
  showNotice(item.name + ' added to your cart.');
}

function menuTile(item, featured = false) {
  const options = item.variants.length || item.groups.length;
  const add = item.sold_out ? pill('Sold out') : button('+', () => options ? customizeItem(item) : pushMenuItem(item),
    { className: 'restaurant-quick-add', ariaLabel: (options ? 'Customize ' : 'Add ') + item.name });
  const copy = container('restaurant-tile-copy',
    heading(item.name, 3),
    ...(!featured && item.description ? [paragraph(item.description, 'muted')] : []),
    paragraph(formatMoney(item.price_minor), 'restaurant-item-price'),
  );
  const tile = container(featured ? 'restaurant-featured-tile' : 'restaurant-menu-tile', copy,
    container('restaurant-tile-actions', foodVisual(item.category, 'restaurant-item-symbol', item.photo_url), add));
  if (!featured) tile.dataset.itemId = String(item.id);
  return tile;
}

function drawMenu(selectedItem) {
  const menuSearch = element('input', null, {
    type: 'search', placeholder: 'Search this menu', 'aria-label': 'Search this menu',
  });
  const jump = container('market-menu-categories restaurant-menu-tabs');
  const content = container('restaurant-menu-content');
  const pickup = button('Self Pickup', () => switchMenuMode('pickup'), { className: 'restaurant-mode-chip' });
  pickup.setAttribute('aria-pressed', String(mode === 'pickup'));
  const delivery = button('Delivery', () => switchMenuMode('delivery'), { className: 'restaurant-mode-chip' });
  delivery.setAttribute('aria-pressed', String(mode === 'delivery'));

  function fillMenu() {
    const term = menuSearch.value.trim().toLocaleLowerCase();
    const groups = new Map();
    const itemsById = new Map(menu.items.map(item => [item.id, item]));
    for (const item of menu.items) {
      if (term && ![item.name, item.category, item.description].some(value => value?.toLocaleLowerCase().includes(term))) continue;
      if (!groups.has(item.category)) groups.set(item.category, []);
      groups.get(item.category).push(item);
    }
    jump.replaceChildren();
    content.replaceChildren();

    function appendSection(name, nodes) {
      const section = element('section', null, { class: 'market-menu-section restaurant-menu-section' }, [
        heading(name),
        ...nodes,
      ]);
      const tab = button(name, () => {
        for (const other of jump.children) other.setAttribute('aria-pressed', String(other === tab));
        section.scrollIntoView({ block: 'start', behavior: 'smooth' });
      });
      tab.setAttribute('aria-pressed', String(!jump.children.length));
      jump.append(tab);
      content.append(section);
    }

    if (!term) {
      const sections = [
        ['Order again', menu.highlights?.recent ?? []],
        ['Popular', menu.highlights?.popular ?? []],
      ];
      if (!sections.some(([, ids]) => ids.length)) {
        sections.push(['Featured', menu.items.filter(item => !item.sold_out).slice(0, 3).map(item => item.id)]);
      }
      for (const [title, ids] of sections) {
        const picks = ids.map(id => itemsById.get(id)).filter(Boolean);
        if (picks.length) appendSection(title, [container('restaurant-featured-rail', ...picks.map(item => menuTile(item, true)))]);
      }
    }
    for (const [category, items] of groups) {
      appendSection(category, [container('restaurant-menu-grid', ...items.map(item => menuTile(item)))]);
    }
    if (!content.children.length) content.append(container('market-empty',
      heading(term ? 'No dishes match that search' : 'Menu unavailable', 2)));
  }

  menuSearch.oninput = fillMenu;
  fillMenu();
  const category = menu.items[0]?.category;
  render(
    container('restaurant-profile',
      container('restaurant-profile-top',
        button('Back to results', menuBack || discovery, { className: 'restaurant-profile-back' }),
        foodVisual(category, 'restaurant-profile-symbol'),
        container('restaurant-profile-title', element('span', menu.branch.name, { class: 'profile-branch' }),
          heading(menu.branch.restaurant_name, 1), paragraph(menu.branch.address)))),
    container('restaurant-service-card',
      container('restaurant-mode-switch', delivery, pickup),
      container('restaurant-fulfillment-summary',
        element('strong', estimateMinutes(menuBranch) + ' min estimated'), paragraph(fulfillmentPrice(menuBranch))),
      ...(menuBranch.offer ? [container('restaurant-branch-offer', symbol('%'),
        paragraph('Up to ' + menuBranch.offer.percent_off + '% off · Save up to ' + formatMoney(menuBranch.offer.cap_minor)))] : [])),
    container('restaurant-sticky-menu',
      container('food-search-input restaurant-search-input', symbol('⌕'), menuSearch), jump),
    content, cartBar(),
  );
  window.scrollTo(0, 0);
  if (selectedItem) {
    const target = content.querySelector('[data-item-id="' + Number(selectedItem) + '"]');
    target?.scrollIntoView({ block: 'start' });
  }
}

function customizeItem(item) {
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
    pushMenuItem(item, Number(quantity.value), variant, addOns);
    dialog.close();
  }, { primary: true, className: 'market-add' });
  updatePrice();

  const dialog = element('dialog', null, { class: 'restaurant-customize-sheet', 'aria-label': item.name }, [
    container('customize-heading', heading(item.name, 2),
      button('×', () => dialog.close(), { ariaLabel: 'Close customization', className: 'search-clear' })),
    paragraph(item.description, 'muted'),
    price,
    container('form market-customize', ...controls,
      container('market-item-actions',
        container('market-stepper', button('−', step(-1), { ariaLabel: 'Decrease quantity' }), quantity,
          button('+', step(1), { ariaLabel: 'Increase quantity' })),
        add)),
  ]);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  screen.append(dialog);
  dialog.showModal();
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
    if (authMode === 'mobile' && order.status === 'picked_up' && order.fulfillment_type === 'delivery') {
      details.push(button('Live delivery map', () => window.ReactNativeWebView?.postMessage(
        JSON.stringify({ type: 'food-open-tracking', orderId: order.id })), { primary: true }));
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
    const labels = { placed: 'Order placed', driver_assigned: 'Bike rider assigned',
      driver_arrived: 'Bike rider arrived at restaurant', branch_handoff_confirmed: 'Restaurant verified handoff' };
    const events = element('ol', null, { class: 'market-order-timeline' },
      order.events.map(event => element('li', null, {}, [
        element('strong', labels[event.event_type] || stateNames[event.event_type] || event.event_type.replaceAll('_', ' ')),
        element('time', new Date(event.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), { datetime: event.created_at }),
      ])));
    const receipt = ['delivered', 'collected'].includes(order.status) ? card(
      heading('Receipt'),
      ...order.items.map(item => container('market-summary-row',
        paragraph(item.quantity + ' × ' + item.name), paragraph(formatMoney(item.quantity * item.unit_price_minor)))),
      ...(order.discount_minor ? [container('market-summary-row', paragraph('Discount'), paragraph('−' + formatMoney(order.discount_minor)))] : []),
      container('market-summary-row', paragraph('Delivery fee'), paragraph(formatMoney(order.delivery_fee_minor))),
      container('market-summary-row market-summary-total total', paragraph('Cash paid'), paragraph(formatMoney(order.total_minor))),
      paragraph(order.fulfillment_type === 'delivery' ? 'Cash on Delivery' : 'Pay at Pickup', 'muted'),
    ) : document.createDocumentFragment();
    render(container('market-checkout',
      button('Back to search', discovery, { className: 'market-back' }), heading('Order #' + order.id, 1),
      container('card market-order-status', ...details), receipt, card(heading('Order updates'), events)));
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
      if (order.status === 'ready' && order.fulfillment_type === 'delivery' && order.driver_arrived_at) {
        if (order.handoff_confirmed_at) {
          controls.push(pill('Handoff verified'));
        } else {
          const pickupCode = element('input', null, { inputmode: 'numeric', maxlength: 6 });
          controls.push(container('inline', inputLabel('Bike driver pickup code', pickupCode),
            button('Confirm bike handoff', () => action('handoff', { code: pickupCode.value }), { primary: true })));
        }
      }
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
    online = jobs.online;
    availability.textContent = online ? 'Go offline' : 'Go online';
    availability.disabled = Boolean(jobs.current);
    const signature = JSON.stringify([jobs, online]);
    if (previous === signature) return;
    previous = signature;
    if (jobs.current) {
      const job = jobs.current;
      const controls = [];
      if (job.status !== 'picked_up' && !job.arrived_at) {
        controls.push(button('Arrived at restaurant', async () => {
          await api('/food/driver/orders/' + job.id + '/arrive', { body: {} });
          await load(version);
        }, { primary: true }));
      }
      if (job.status === 'ready' && job.arrived_at && !job.handoff_confirmed_at) {
        controls.push(paragraph('Show the pickup code to the restaurant. Wait for staff to confirm handoff.'));
      }
      if (job.status === 'ready' && job.handoff_confirmed_at) {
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
        paragraph('Delivery · ' + job.delivery_address), paragraph('COD · ' + formatMoney(job.total_minor)), paragraph('Delivery pay · ' + formatMoney(job.driver_payout_minor)),
        ...(job.status !== 'picked_up' ? [paragraph('Branch pickup code ' + job.pickup_code)] : []), ...controls,
      ));
    } else {
      list.replaceChildren(...(jobs.offers.length ? jobs.offers.map(offer => card(
        heading('Order #' + offer.id, 3), paragraph(offer.branch_name + ' → ' + offer.delivery_zone),
        paragraph('COD · ' + formatMoney(offer.total_minor)),
        paragraph('Delivery pay · ' + formatMoney(offer.driver_payout_minor)), button('Accept delivery', async () => {
          await api('/food/driver/offers/' + offer.id + '/accept', { body: {} });
          await load(version);
        }, { primary: true }),
        button('Decline', async () => {
          await api('/food/driver/offers/' + offer.id + '/decline', { body: {} });
          await load(version);
        }),
      )) : [paragraph(online ? 'Waiting for bike delivery offers.' : 'Go online to receive local test offers.')]));
    }
    list.append(card(heading('Completed deliveries'), paragraph(String(jobs.completed_count) + ' completed'),
      paragraph('Delivery pay earned · ' + formatMoney(jobs.payout_minor)),
      ...jobs.history.map(job => paragraph('Order #' + job.id + ' · ' + job.branch_name + ' · ' + formatMoney(job.driver_payout_minor)))));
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
  let orderSignature;
  const load = async version => {
    const { orders, branches, ledger, cases, bikes = [] } = await api(opsPath);
    if (version !== roleVersion) return;
    const signature = JSON.stringify(cases);
    if (signature !== caseSignature && !casesPanel.contains(document.activeElement)) {
      caseSignature = signature;
      casesPanel.replaceChildren(heading('Order exceptions'),
        ...(cases.length ? cases.map(renderCase) : [paragraph('No order exceptions.')]));
    }
    const nextOrders = JSON.stringify([orders, branches, ledger, bikes]);
    if (nextOrders === orderSignature || list.contains(document.activeElement)) return;
    orderSignature = nextOrders;
    list.replaceChildren(
      card(heading('Branches'), ...branches.map(branch => paragraph(
        branch.restaurant + ' · ' + branch.name + ' · ' +
        [branch.delivery_enabled ? 'Delivery ' + branch.max_delivery_metres / 1000 + ' km' : null, branch.pickup_enabled ? 'Self Pickup' : null,
          branch.missed_order_pause ? 'Paused after missed orders' : null].filter(Boolean).join(' / '),
      ))),
      card(heading('Bike approvals'), ...(bikes.length ? bikes.map(bike => container('inline',
        paragraph((bike.full_name || 'Driver #' + bike.id) + ' · ' + (bike.approved ? 'Food approved' : 'Food unavailable')),
        button(bike.approved ? 'Remove approval' : 'Approve for Food', async () => {
          await api(opsPath + '/bike-drivers/' + bike.id + '/approval', { body: { approved: !bike.approved } });
          if (list.contains(document.activeElement)) document.activeElement.blur();
          await load(roleVersion);
        }))) : [paragraph('No active bike drivers.')])),
      card(heading('Collected cash'),
        paragraph('Driver COD · ' + formatMoney(ledger.driver_cod_collected || 0)),
        paragraph('Counter payments · ' + formatMoney(ledger.merchant_cash_collected || 0)),
        paragraph('Bike payout due · ' + formatMoney(ledger.driver_payout_due || 0))),
      ...orders.map(order => card(
        heading('Order #' + order.id + ' · ' + order.branch, 3),
        paragraph(modeName(order.fulfillment_type) + ' · ' + stateNames[order.status]),
        ...(order.needs_response ? [pill('Restaurant response overdue')] : []),
        paragraph(formatMoney(order.total_minor) + ' · ' + (order.payment_method === 'cod' ? 'Driver COD' : 'Counter cash') + ' · ' + order.payment_state),
        ...(order.status === 'delivered' ? [paragraph('Bike payout due · ' + formatMoney(order.driver_payout_minor))] : []),
        ...(order.payment_state === 'collected' ? [reconcileForm(order)] : []),
      )),
    );
  };
  function reconcileForm(order) {
    const status = order.counted_minor == null ? 'Cash count pending' : order.counted_minor === order.expected_minor
      ? 'Cash reconciled' : 'Cash difference · ' + formatMoney(order.counted_minor - order.expected_minor);
    const amount = element('input', null, { type: 'number', min: 0, max: 100000, step: '.01', value: (order.counted_minor ?? order.total_minor) / 100 });
    const note = element('textarea', null, { maxlength: 500, rows: 2 });
    const requestKey = crypto.randomUUID();
    return element('details', null, {}, [
      element('summary', status),
      container('form', inputLabel('Cash counted (PKR)', amount), inputLabel('Reconciliation note', note),
        button('Record cash count', async () => {
          if (!amount.value || !amount.checkValidity()) throw new Error('Enter the counted cash amount.');
          await api(opsPath + '/orders/' + order.id + '/reconcile', {
            body: { counted_minor: Math.round(Number(amount.value) * 100), request_key: requestKey, note: note.value },
          });
          if (list.contains(document.activeElement)) document.activeElement.blur();
          await load(roleVersion);
        }, { primary: true })),
    ]);
  }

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
