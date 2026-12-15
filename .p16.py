p = 'src/worker.js'
s = open(p, encoding='utf-8', newline='').read().replace('\r\n', '\n')

def rep(a, b):
    global s
    assert s.count(a) == 1, (s.count(a), a[:70])
    s = s.replace(a, b, 1)

rep("  if (p === '/api/access-requests' && m === 'GET') {", """  if (p === '/api/admin/matrix' && m === 'GET') {          // v0.16 admins only: every trip, every member
    if (!me) return bad('login', 401); if (!admins(env).includes(me)) return bad('forbidden', 403);
    const [tr, mem] = await Promise.all([
      env.DB.prepare('SELECT id, name, start_date FROM trips ORDER BY start_date DESC').all(),
      env.DB.prepare('SELECT trip_id, email, role FROM trip_members').all()]);
    return json({ ok: true, trips: tr.results, members: mem.results });
  }
  if (p === '/api/admin/access' && m === 'POST') {          // v0.16 admins only: {email, trip_id, role: owner|editor|viewer|none}
    if (!me) return bad('login', 401); if (!admins(env).includes(me)) return bad('forbidden', 403);
    const b = await req.json().catch(() => ({})), email = String(b.email || '').trim().toLowerCase(), tid = String(b.trip_id || '');
    if (!okEmail(email)) return bad('請輸入正確的 email');
    const tr = await env.DB.prepare('SELECT id FROM trips WHERE id = ?').bind(tid).first(); if (!tr) return bad('找不到旅程', 404);
    const cur = await env.DB.prepare('SELECT role FROM trip_members WHERE trip_id = ? AND email = ?').bind(tid, email).first();
    if (cur && cur.role === 'owner' && b.role !== 'owner') {            // a trip must keep at least one owner
      const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM trip_members WHERE trip_id = ? AND role = 'owner'").bind(tid).first();
      if (n.n <= 1) return bad('這個旅程只剩一位擁有者，不能降級或移除');
    }
    if (b.role === 'none') await env.DB.prepare('DELETE FROM trip_members WHERE trip_id = ? AND email = ?').bind(tid, email).run();
    else {
      const role = ['owner', 'editor', 'viewer'].includes(b.role) ? b.role : 'viewer';
      await env.DB.prepare('INSERT INTO trip_members (trip_id, email, role, added_at) VALUES (?,?,?,?) ON CONFLICT(trip_id, email) DO UPDATE SET role = excluded.role').bind(tid, email, role, Date.now()).run();
      await env.DB.prepare("UPDATE access_requests SET status = 'approved' WHERE email = ?").bind(email).run();
    }
    return json({ ok: true });
  }
  if (p === '/api/access-requests' && m === 'GET') {""")
open(p, 'w', encoding='utf-8', newline='').write(s)

p = 'src/app.html'
s = open(p, encoding='utf-8', newline='').read().replace('\r\n', '\n')
rep("""'<h1>我的旅程<small>' + esc(S.me) + '</small></h1>' + fsBtn() + '""", """'<h1>我的旅程<small>' + esc(S.me) + '</small></h1>' + fsBtn() + (S.admin ? '<button class="ib" id="adm" title="權限管理" aria-label="權限管理">' + ic('users') + '</button>' : '') + '""")
rep("  Array.prototype.forEach.call(app.querySelectorAll('[data-cal]'), function (b) {", """  if ($('#adm')) $('#adm').onclick = adminDialog;
  Array.prototype.forEach.call(app.querySelectorAll('[data-cal]'), function (b) {""")
rep("/* ---------- v0.15: 旅程行事曆訂閱連結", """/* ---------- v0.16: 後台權限管理（只有管理者）：每位使用者可看哪些旅程、各是什麼權限 ---------- */
function adminDialog() {
  var o = overlay('權限管理');
  function draw() {
    api('GET', '/api/admin/matrix').then(function (r) {
      var emails = [], by = {};
      r.members.forEach(function (m) { if (emails.indexOf(m.email) < 0) emails.push(m.email); by[m.trip_id + '|' + m.email] = m.role; });
      emails.sort();
      var opt = function (v, cur, t) { return '<option value="' + v + '"' + (v === cur ? ' selected' : '') + '>' + t + '</option>'; };
      o.body.innerHTML = '<div class="card"><div class="sub">選每位使用者能看到哪些旅程：「看不到」＝不在該旅程成員內。新增使用者請在下方輸入 email 並指定一個旅程。</div></div>' +
        emails.map(function (e) {
          return '<div class="card"><b style="word-break:break-all">' + esc(e) + '</b>' + r.trips.map(function (t) {
            var cur = by[t.id + '|' + e] || 'none';
            return '<div class="row" style="justify-content:space-between;align-items:center;margin-top:8px;gap:8px"><span style="min-width:0">' + esc(t.name) + '</span><select data-e="' + esc(e) + '" data-t="' + t.id + '" aria-label="權限">' + opt('none', cur, '看不到') + opt('viewer', cur, '唯讀') + opt('editor', cur, '可編輯') + opt('owner', cur, '擁有者') + '</select></div>';
          }).join('') + '</div>';
        }).join('') +
        '<div class="card"><b>新增使用者</b><div class="row" style="margin-top:8px;gap:8px;flex-wrap:wrap"><input id="nm-e" type="email" placeholder="email" style="flex:1;min-width:180px"><select id="nm-t">' + r.trips.map(function (t) { return '<option value="' + t.id + '">' + esc(t.name) + '</option>'; }).join('') + '</select><select id="nm-r"><option value="viewer">唯讀</option><option value="editor" selected>可編輯</option></select><button class="btn primary" id="nm-go">加入</button></div></div>';
      Array.prototype.forEach.call(o.body.querySelectorAll('select[data-e]'), function (sel) {
        sel.onchange = function () { api('POST', '/api/admin/access', { email: sel.getAttribute('data-e'), trip_id: sel.getAttribute('data-t'), role: sel.value }).then(function () { toast('已更新'); }).catch(function (e) { toast(e.message); draw(); }); };
      });
      o.body.querySelector('#nm-go').onclick = function () {
        api('POST', '/api/admin/access', { email: o.body.querySelector('#nm-e').value, trip_id: o.body.querySelector('#nm-t').value, role: o.body.querySelector('#nm-r').value }).then(function () { toast('已加入'); draw(); }).catch(function (e) { toast(e.message); });
      };
    }).catch(function (e) { toast(e.message); });
  }
  draw();
}

/* ---------- v0.15: 旅程行事曆訂閱連結""")
rep("/* trip-app v0.15 2026-12-15 (", "/* trip-app v0.16 2026-12-15 (v0.16 admin 權限管理: who can see which trip; ")
if "users:" not in s:
    rep("  back: '<path d=\"m15 18-6-6 6-6\"/>',", "  users: '<path d=\"M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2\"/><circle cx=\"9\" cy=\"7\" r=\"4\"/><path d=\"M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75\"/>', back: '<path d=\"m15 18-6-6 6-6\"/>',")
open(p, 'w', encoding='utf-8', newline='').write(s)
print('ok')
