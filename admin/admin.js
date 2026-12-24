/* MovyQ admin dashboard. Plain JavaScript, no external libraries. All text is inserted with textContent. */
(function () {
  'use strict';

  var configuredApiBase = document.querySelector('meta[name="movyq-api-base"]');
  var apiBase = configuredApiBase && configuredApiBase.content.trim().replace(/\/+$/, '');
  var API = apiBase ? apiBase + '/admin' : '/api/admin';
  var TOKEN_KEY = 'pesamind_admin_token';
  var root = document.getElementById('app');
  var state = { tab: 'overview', admin: null };

  // ---------- tiny helpers ----------
  function h(tag, attrs) {
    var el = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === 'class') el.className = attrs[k];
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] !== undefined && attrs[k] !== null) el.setAttribute(k, attrs[k]);
    });
    for (var i = 2; i < arguments.length; i++) append(el, arguments[i]);
    return el;
  }
  function append(el, child) {
    if (child === null || child === undefined || child === false) return;
    if (Array.isArray(child)) { child.forEach(function (c) { append(el, c); }); return; }
    el.appendChild(child.nodeType ? child : document.createTextNode(String(child)));
  }
  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); }
  function num(n) { return Number(n || 0).toLocaleString('en-KE'); }
  function when(s) {
    if (!s) return '-';
    var d = new Date(String(s).replace(' ', 'T') + 'Z');
    return isNaN(d) ? s : d.toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short' });
  }

  function token() { return sessionStorage.getItem(TOKEN_KEY); }
  function signOut() { sessionStorage.removeItem(TOKEN_KEY); state.admin = null; renderLogin(); }

  function call(method, path, body) {
    return fetch(API + path, {
      method: method,
      headers: Object.assign({ 'Content-Type': 'application/json' }, token() ? { Authorization: 'Bearer ' + token() } : {}),
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.status === 401 && path !== '/login') { signOut(); throw new Error('Session expired'); }
        if (!res.ok) throw new Error(data.error || 'Request failed');
        return data;
      });
    });
  }

  // ---------- login ----------
  function renderLogin() {
    clear(root);
    var email = h('input', { type: 'email', placeholder: 'Admin email', autocomplete: 'username' });
    var pass = h('input', { type: 'password', placeholder: 'Password', autocomplete: 'current-password' });
    var msg = h('div');
    var go = h('button', { class: 'btn', type: 'button' }, 'Sign in');
    function submit() {
      go.disabled = true; clear(msg);
      call('POST', '/login', { email: email.value.trim(), password: pass.value }).then(function (d) {
        sessionStorage.setItem(TOKEN_KEY, d.token); state.admin = d.admin; renderShell();
      }).catch(function (e) { msg.appendChild(h('div', { class: 'msg err' }, e.message)); go.disabled = false; });
    }
    go.addEventListener('click', submit);
    pass.addEventListener('keydown', function (e) { if (e.key === 'Enter') submit(); });
    root.appendChild(h('div', { class: 'login' }, h('h1', {}, 'MovyQ Admin'), h('div', { class: 'l' }, 'Sign in with an administrator account.'), email, pass, go, msg));
  }

  // ---------- shell ----------
  var TABS = [['overview', 'Overview'], ['installs', 'Installs'], ['users', 'Users'], ['updates', 'App updates'], ['activity', 'Activity']];
  var body;
  function renderShell() {
    clear(root);
    var tabs = h('nav', { class: 'tabs' });
    TABS.forEach(function (t) {
      tabs.appendChild(h('button', { type: 'button', class: state.tab === t[0] ? 'on' : '', onclick: function () { state.tab = t[0]; renderShell(); } }, t[1]));
    });
    root.appendChild(h('header', { class: 'top' }, h('h1', {}, 'MovyQ Admin'),
      h('small', {}, state.admin ? state.admin.email : ''),
      h('button', { class: 'btn ghost', type: 'button', style: 'color:#fff;border-color:#fff', onclick: signOut }, 'Sign out')));
    root.appendChild(tabs);
    body = h('main');
    root.appendChild(body);
    ({ overview: viewOverview, installs: viewInstalls, users: viewUsers, updates: viewUpdates, activity: viewActivity })[state.tab]();
  }
  function fail(e) { clear(body); body.appendChild(h('div', { class: 'msg err' }, e.message)); }
  function loading() { clear(body); body.appendChild(h('p', {}, 'Loading...')); }

  function stat(label, value, warn) { return h('div', { class: 'stat' + (warn ? ' warn' : '') }, h('div', { class: 'n' }, num(value)), h('div', { class: 'l' }, label)); }

  function table(headers, rows) {
    return h('div', { class: 'scroll' }, h('table', {},
      h('thead', {}, h('tr', {}, headers.map(function (x) { return h('th', {}, x); }))),
      h('tbody', {}, rows.length ? rows.map(function (r) { return h('tr', {}, r.map(function (c) { return h('td', {}, c); })); })
        : h('tr', {}, h('td', { colspan: headers.length }, 'Nothing here yet.')))));
  }
  function share(rows) {
    var max = Math.max.apply(null, rows.map(function (r) { return r.n; }).concat([1]));
    return table(['', 'Installs', ''], rows.map(function (r) {
      return [r.label + (r.version_code ? ' (build ' + r.version_code + ')' : ''), num(r.n), h('div', { class: 'bar' }, h('i', { style: 'width:' + Math.round((r.n / max) * 100) + '%' }))];
    }));
  }

  // ---------- SVG bar chart ----------
  function barChart(points, key, color) {
    var W = 520, H = 150, pad = 22, ns = 'http://www.w3.org/2000/svg';
    var max = Math.max.apply(null, points.map(function (p) { return p[key]; }).concat([1]));
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H); svg.setAttribute('class', 'chart'); svg.setAttribute('width', '100%');
    var bw = (W - pad) / points.length;
    points.forEach(function (p, i) {
      var bh = Math.round((p[key] / max) * (H - pad - 8));
      var r = document.createElementNS(ns, 'rect');
      r.setAttribute('x', pad + i * bw + 1); r.setAttribute('y', H - pad - bh); r.setAttribute('width', Math.max(1, bw - 2)); r.setAttribute('height', bh);
      r.setAttribute('fill', color); r.setAttribute('rx', 2);
      var t = document.createElementNS(ns, 'title'); t.textContent = p.day + ': ' + p[key]; r.appendChild(t); svg.appendChild(r);
    });
    [[0, points[0].day.slice(5)], [points.length - 1, points[points.length - 1].day.slice(5)]].forEach(function (a, idx) {
      var tx = document.createElementNS(ns, 'text'); tx.setAttribute('x', idx ? W - 4 : pad); tx.setAttribute('y', H - 6);
      tx.setAttribute('text-anchor', idx ? 'end' : 'start'); tx.textContent = a[1]; svg.appendChild(tx);
    });
    var top = document.createElementNS(ns, 'text'); top.setAttribute('x', 2); top.setAttribute('y', 10); top.textContent = String(max); svg.appendChild(top);
    return svg;
  }

  // ---------- views ----------
  function viewOverview() {
    loading();
    Promise.all([call('GET', '/overview'), call('GET', '/series?days=30')]).then(function (r) {
      var o = r[0], s = r[1].series, i = o.installs, u = o.users, rec = o.records;
      clear(body);
      body.appendChild(h('div', { class: 'note' }, 'Uninstalls cannot be reported by the app itself. "Inactive" means an install has not opened the app for ' + i.inactive_days +
        ' days, which is the closest signal available here. After launch, Google Play Console shows exact uninstall numbers.'));
      body.appendChild(h('div', { class: 'grid' },
        stat('Installs (all time)', i.total), stat('New installs today', i.new_today), stat('New installs, 7 days', i.new_7d), stat('New installs, 30 days', i.new_30d),
        stat('Active, last 24 hours', i.active_1d), stat('Active, last 7 days', i.active_7d), stat('Active, last 30 days', i.active_30d),
        stat('Inactive ' + i.inactive_days + '+ days (possible uninstalls)', i.inactive, true)));
      body.appendChild(h('div', { class: 'grid' },
        stat('Registered users', u.total), stat('New users, 7 days', u.new_7d), stat('New users, 30 days', u.new_30d),
        stat('Users signed in, 7 days', u.logged_in_7d), stat('Employee accounts', u.staff_accounts)));
      body.appendChild(h('div', { class: 'two' },
        h('div', { class: 'panel' }, h('h2', {}, 'Active installs per day (30 days)'), barChart(s, 'active_installs', '#14573a')),
        h('div', { class: 'panel' }, h('h2', {}, 'New installs per day (30 days)'), barChart(s, 'new_installs', '#b9692e'))));
      body.appendChild(h('div', { class: 'two' },
        h('div', { class: 'panel' }, h('h2', {}, 'App versions in use'), share(o.by_version)),
        h('div', { class: 'panel' }, h('h2', {}, 'Platforms'), share(o.by_platform), h('h2', { style: 'margin-top:16px' }, 'Android devices'), share(o.by_device))));
      var sec = o.security || {};
      body.appendChild(h('div', { class: 'grid' },
        stat('Failed sign-ins, 24 hours', sec.failed_logins_24h, sec.failed_logins_24h > 20),
        stat('Failed admin sign-ins, 24 hours', sec.failed_admin_logins_24h, sec.failed_admin_logins_24h > 0),
        stat('Accounts locked, 24 hours', sec.lockouts_24h, sec.lockouts_24h > 0)));
      body.appendChild(h('div', { class: 'panel' }, h('h2', {}, 'Records captured in the app (counts only)'),
        table(['Item', 'Total'], [
          ['Personal transactions', num(rec.personal_transactions)], ['Businesses', num(rec.businesses)], ['POS sales', num(rec.pos_sales)],
          ['Business transactions', num(rec.business_transactions)], ['Farms', num(rec.farms)], ['Farm seasons', num(rec.farm_seasons)],
          ['Livestock records', num(rec.livestock)], ['Milk records', num(rec.milk_records)], ['Reports generated', num(rec.reports_generated)],
        ])));
    }).catch(fail);
  }

  function pager(data, go) {
    return h('div', { class: 'pager' }, h('span', {}, num(data.total) + ' total'),
      h('button', { class: 'btn ghost', type: 'button', disabled: data.page <= 1 ? 'disabled' : null, onclick: function () { go(data.page - 1); } }, 'Previous'),
      h('span', {}, 'Page ' + data.page + ' of ' + data.pages),
      h('button', { class: 'btn ghost', type: 'button', disabled: data.page >= data.pages ? 'disabled' : null, onclick: function () { go(data.page + 1); } }, 'Next'));
  }

  function viewInstalls() {
    var f = { status: '', platform: '', q: '', page: 1 };
    var status = h('select', {}, h('option', { value: '' }, 'All installs'), h('option', { value: 'active' }, 'Active'), h('option', { value: 'inactive' }, 'Inactive (possible uninstalls)'));
    var platform = h('select', {}, h('option', { value: '' }, 'All platforms'), h('option', { value: 'android' }, 'Android'), h('option', { value: 'web' }, 'Web'), h('option', { value: 'ios' }, 'iOS'));
    var q = h('input', { type: 'search', placeholder: 'Search device, version, user' });
    var out = h('div');
    function load() {
      call('GET', '/installs?page=' + f.page + '&status=' + encodeURIComponent(f.status) + '&platform=' + encodeURIComponent(f.platform) + '&q=' + encodeURIComponent(f.q)).then(function (d) {
        clear(out);
        out.appendChild(table(['Install', 'Platform', 'Version', 'Device', 'User', 'First seen', 'Last seen', 'Opens', 'Status'], d.installs.map(function (r) {
          return [r.short_id, r.platform, (r.app_version || '-') + (r.version_code ? ' (' + r.version_code + ')' : ''), [r.device_model || '-', r.os_version ? ' / ' + r.os_version : ''].join(''),
            r.user_email || '-', when(r.first_seen), when(r.last_seen), num(r.open_count), h('span', { class: 'pill' + (r.status === 'inactive' ? ' off' : '') }, r.status)];
        })));
        out.appendChild(pager(d, function (p) { f.page = p; load(); }));
      }).catch(function (e) { clear(out); out.appendChild(h('div', { class: 'msg err' }, e.message)); });
    }
    status.addEventListener('change', function () { f.status = status.value; f.page = 1; load(); });
    platform.addEventListener('change', function () { f.platform = platform.value; f.page = 1; load(); });
    q.addEventListener('change', function () { f.q = q.value.trim(); f.page = 1; load(); });
    clear(body); body.appendChild(h('div', { class: 'panel' }, h('h2', {}, 'Installs'), h('div', { class: 'tools' }, status, platform, q), out));
    load();
  }

  function viewUsers() {
    var f = { q: '', page: 1 };
    var q = h('input', { type: 'search', placeholder: 'Search name or email' });
    var out = h('div');
    function load() {
      call('GET', '/users?page=' + f.page + '&q=' + encodeURIComponent(f.q)).then(function (d) {
        clear(out);
        out.appendChild(table(['Name', 'Email', 'Joined', 'Last sign-in', 'Personal', 'Businesses', 'Farms', 'Livestock', 'Installs', ''], d.users.map(function (u) {
          return [u.name, u.email, when(u.created_at), when(u.last_login), num(u.personal_records), num(u.businesses), num(u.farms), num(u.livestock), num(u.installs), u.is_admin ? h('span', { class: 'pill' }, 'admin') : ''];
        })));
        out.appendChild(pager(d, function (p) { f.page = p; load(); }));
      }).catch(function (e) { clear(out); out.appendChild(h('div', { class: 'msg err' }, e.message)); });
    }
    q.addEventListener('change', function () { f.q = q.value.trim(); f.page = 1; load(); });
    clear(body); body.appendChild(h('div', { class: 'panel' }, h('h2', {}, 'Users'), h('p', { class: 'l' }, 'Account details and record counts only. Passwords and money amounts are not shown here.'), h('div', { class: 'tools' }, q), out));
    load();
  }

  function viewUpdates() {
    loading();
    call('GET', '/config').then(function (d) {
      var c = d.config, fields = {}, msg = h('div');
      function field(key, label, area) {
        var el = area ? h('textarea', {}) : h('input', { type: 'text' });
        el.value = c[key]; fields[key] = el;
        return h('label', {}, label, el);
      }
      var save = h('button', { class: 'btn', type: 'button' }, 'Save');
      save.addEventListener('click', function () {
        var payload = {}; Object.keys(fields).forEach(function (k) { payload[k] = fields[k].value; });
        save.disabled = true; clear(msg);
        call('PUT', '/config', payload).then(function () { msg.appendChild(h('div', { class: 'msg ok' }, 'Saved. Apps pick this up the next time they open.')); })
          .catch(function (e) { msg.appendChild(h('div', { class: 'msg err' }, e.message)); }).then(function () { save.disabled = false; });
      });
      clear(body);
      body.appendChild(h('div', { class: 'panel' }, h('h2', {}, 'App updates'),
        h('p', { class: 'l' }, 'Builds numbered below the "latest" build see a gentle update prompt. Builds below the "minimum" build are blocked until they update.'),
        h('div', { class: 'form' },
          field('latest_version_code', 'Latest build number (versionCode in the Android build)'),
          field('latest_version_name', 'Latest version name (shown to people, e.g. 1.2.0)'),
          field('min_version_code', 'Minimum build number allowed (older builds must update)'),
          field('update_url', 'Where "Update" sends people (https link)'),
          field('update_message', 'Message shown with the update prompt', true),
          field('inactive_days', 'Days without opening before an install counts as inactive'),
          save, msg)));
    }).catch(fail);
  }

  function viewActivity() {
    loading();
    call('GET', '/activity').then(function (d) {
      clear(body);
      body.appendChild(h('div', { class: 'two' },
        h('div', { class: 'panel' }, h('h2', {}, 'Install events'), table(['When', 'Install', 'Event', 'Version'], d.install_events.map(function (e) { return [when(e.created_at), e.short_id, e.event, e.app_version || '-']; }))),
        h('div', { class: 'panel' }, h('h2', {}, 'Recent account activity'), table(['When', 'User', 'Action', 'Result'], d.audit.map(function (a) {
          return [when(a.created_at), a.user_email || '-', a.action, h('span', { class: 'pill' + (a.status === 'failure' ? ' bad' : '') }, a.status)];
        })))));
    }).catch(fail);
  }

  // ---------- start ----------
  if (token()) {
    call('GET', '/me').then(function (d) { state.admin = d.admin; renderShell(); }).catch(function () { renderLogin(); });
  } else { renderLogin(); }
})();
