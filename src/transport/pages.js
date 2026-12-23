// Self-contained sign-in and access-management pages (no external assets), so they
// work before the dashboard shell has loaded and stay out of the app's files.
const BASE_CSS = `
:root{color-scheme:light dark;--bg:#f6f5f2;--fg:#1d1d1b;--muted:#6b6a65;--line:#dedbd3;--card:#fff;--accent:#2f5d50;--danger:#a3322b}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--fg:#ecebe6;--muted:#9c9a92;--line:#2e2d2a;--card:#1c1c1a;--accent:#7fb8a4;--danger:#e0736a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:760px;margin:0 auto;padding:40px 16px}h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:28px 0 8px}
p{margin:6px 0}.muted{color:var(--muted)}label{display:block;font-weight:600;margin:16px 0 6px}
input,select{font:inherit;padding:9px 10px;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--fg);width:100%}
button{font:inherit;padding:8px 14px;border-radius:6px;border:1px solid var(--accent);background:var(--accent);color:var(--bg);cursor:pointer}
button.ghost{background:transparent;color:var(--fg);border-color:var(--line)}button.danger{background:transparent;color:var(--danger);border-color:var(--danger)}
.row{display:flex;gap:8px;align-items:end;flex-wrap:wrap}.row>*{flex:1 1 160px}.row>button{flex:0 0 auto}
table{width:100%;border-collapse:collapse;margin-top:8px}td,th{text-align:left;padding:8px 6px;border-bottom:1px solid var(--line);vertical-align:top}
th{font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);font-weight:600}
code,.secret{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;word-break:break-all}
.secret{display:block;padding:10px;border:1px dashed var(--accent);border-radius:6px;margin:8px 0;background:var(--card)}
.err{color:var(--danger)}.ok{color:var(--accent)}.hidden{display:none}
`;

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function page(title, body, script) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${esc(title)}</title><link rel="icon" href="/icon.svg"><style>${BASE_CSS}</style></head>
<body><main>${body}</main><script>${script}</script></body></html>`;
}

export function loginPage({ secure }) {
  return page('Sign in · Agent PC Monitor', `
<h1>Agent PC Monitor</h1>
<p class="muted">Sign in with a dashboard key. An admin creates keys with <code>node src/transport/cli.js keys add</code> on the host.</p>
${secure ? '' : '<p class="err">This connection is not private. Sign-in only works over HTTPS or on this machine.</p>'}
<form id="f"><label for="k">Dashboard key</label><input id="k" name="key" type="password" autocomplete="current-password" required placeholder="apm_…">
<p><button type="submit" style="margin-top:14px">Sign in</button></p><p id="msg" class="err" role="alert"></p></form>`, `
const f=document.getElementById('f'),msg=document.getElementById('msg');
f.addEventListener('submit',async e=>{e.preventDefault();msg.textContent='';
try{const r=await fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({key:f.key.value.trim()})});
const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(d.error||'Sign-in failed');
const next=new URLSearchParams(location.search).get('next');location.replace(next&&next.startsWith('/')&&!next.startsWith('//')?next:'/');}
catch(err){msg.textContent=err.message;}});`);
}

export function accessPage() {
  return page('Access · Agent PC Monitor', `
<h1>Access</h1><p class="muted" id="who"></p>
<p><a href="/">Back to dashboard</a> · <button class="ghost" id="logout" type="button">Sign out</button></p>
<div id="admin" class="hidden">
<h2>Dashboard keys</h2><p class="muted">Admins can change things; viewers can only look. Revoking a key signs out every browser that used it.</p>
<form id="newkey" class="row"><div><label for="kl">Label</label><input id="kl" name="label" required maxlength="60" placeholder="Phone"></div>
<div><label for="kr">Role</label><select id="kr" name="role"><option value="viewer">viewer</option><option value="admin">admin</option></select></div><button>Create key</button></form>
<div id="keyout"></div><table><thead><tr><th>Label</th><th>Role</th><th>Created</th><th></th></tr></thead><tbody id="keys"></tbody></table>
<h2>Companion PCs</h2><p class="muted">A companion connects out to this host, so it keeps reporting after sleep or a network change. Pairing codes work once and expire.</p>
<form id="pair" class="row"><div><label for="pl">Label (optional)</label><input id="pl" name="label" maxlength="60" placeholder="Windows laptop"></div><button>Create pairing code</button></form>
<div id="pairout"></div><table><thead><tr><th>PC</th><th>Status</th><th>Last report</th><th>Commands</th><th></th></tr></thead><tbody id="comps"></tbody></table>
<h2>Recovery</h2><p class="muted">Sign out every browser everywhere. Keys stay valid; everyone signs in again.</p><p><button class="danger" id="rotate" type="button">Sign out all sessions</button></p>
</div><p id="msg" role="alert"></p>`, `
const $=id=>document.getElementById(id),msg=$('msg');const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const when=t=>t?new Date(t).toLocaleString():'never';
async function api(p,body){const r=await fetch(p,body===undefined?{cache:'no-store'}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
const d=await r.json().catch(()=>({}));if(r.status===401){location.replace('/login?next=/access');throw new Error('Signed out');}if(!r.ok)throw new Error(d.error||r.statusText);return d;}
function say(t,bad){msg.textContent=t;msg.className=bad?'err':'ok';}
async function load(){const s=await api('/api/auth/session');$('who').textContent=s.mode==='off'?'Authentication is off (loopback only).':'Signed in as '+(s.label||'key')+' ('+s.role+').';
$('logout').classList.toggle('hidden',s.mode==='off'||s.via==='access');if(s.role!=='admin'||s.mode==='off'){if(s.mode==='off')$('who').textContent+=' Create the first admin key with the CLI to manage access here.';return;}
$('admin').classList.remove('hidden');const [k,c]=await Promise.all([api('/api/auth/keys'),api('/api/auth/companions')]);
$('keys').innerHTML=k.keys.map(x=>'<tr><td>'+esc(x.label)+'</td><td>'+esc(x.role)+'</td><td>'+esc(when(x.createdAt))+'</td><td><button class="danger" data-key="'+esc(x.id)+'">Revoke</button></td></tr>').join('')||'<tr><td colspan=4 class=muted>No keys</td></tr>';
$('comps').innerHTML=c.companions.map(x=>'<tr><td>'+esc(x.label)+'<br><span class=muted>'+esc(x.hostname)+'</span></td><td>'+esc(x.status)+'</td><td>'+esc(when(x.seen))+'</td><td>'+esc(x.commands.join(', ')||'none')+'</td><td><button class="danger" data-comp="'+esc(x.id)+'">Revoke</button></td></tr>').join('')||'<tr><td colspan=5 class=muted>No companions paired</td></tr>';}
document.addEventListener('click',async e=>{const b=e.target.closest('button');if(!b)return;
try{if(b.dataset.key&&confirm('Revoke this key? Browsers using it are signed out.')){await api('/api/auth/keys/revoke',{id:b.dataset.key});say('Key revoked');load();}
if(b.dataset.comp&&confirm('Revoke this companion? It stops reporting until paired again.')){await api('/api/auth/companions/revoke',{id:b.dataset.comp});say('Companion revoked');load();}
if(b.id==='rotate'&&confirm('Sign out every browser, including this one?')){await api('/api/auth/sessions/rotate',{});location.replace('/login');}
if(b.id==='logout'){await api('/api/auth/logout',{});location.replace('/login');}}catch(err){say(err.message,true);}});
$('newkey').addEventListener('submit',async e=>{e.preventDefault();try{const d=await api('/api/auth/keys',{label:e.target.label.value,role:e.target.role.value});
$('keyout').innerHTML='<p>Copy this key now. It is not shown again.</p><span class="secret">'+esc(d.key)+'</span>';e.target.reset();load();}catch(err){say(err.message,true);}});
$('pair').addEventListener('submit',async e=>{e.preventDefault();try{const d=await api('/api/auth/pair',{label:e.target.label.value});
$('pairout').innerHTML='<p>On the companion PC run (expires '+esc(new Date(d.expiresAt).toLocaleTimeString())+'):</p><span class="secret">node src/transport/companion.js pair --host '+esc(location.origin)+' --code '+esc(d.code)+'</span>';e.target.reset();}catch(err){say(err.message,true);}});
load().catch(err=>say(err.message,true));setInterval(()=>{if(!document.hidden)load().catch(()=>{});},15000);`);
}
