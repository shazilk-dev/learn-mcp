// The two small web pages a person sees while connecting from Claude or ChatGPT:
// sign in, and "do you allow this app?". Better Auth runs the logic; these pages
// only collect input and call its endpoints. Plain HTML, no framework.

// Text that people typed (a company's name) is escaped before it becomes HTML.
export const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export const page = (title: string, body: string, script: string, options: { status?: number; wide?: boolean; formAction?: string } = {}) =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>body{font:16px system-ui;max-width:${options.wide ? 680 : 380}px;margin:${options.wide ? "6vh" : "12vh"} auto;padding:0 16px}h2{font-size:18px}input,button{display:block;width:100%;box-sizing:border-box;padding:10px;margin:8px 0;font:inherit}
button{cursor:pointer}.err{color:#b00020}.muted{color:#666;font-size:14px}</style></head>
<body>${body}<p id="msg" class="err" role="alert"></p><script>${script}</script></body></html>`,
    {
      status: options.status ?? 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        // The scripts above are inline and ours; nothing else may run or load.
        "content-security-policy": `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'${options.formAction ? ` ${options.formAction}` : ""}; frame-ancestors 'none'`,
        "cache-control": "no-store",
        // "same-origin": other sites (Stripe) never see the URL, which can hold a
        // signed link. NOT "no-referrer": a browser then sends `Origin: null` on
        // a form post, and the upgrade page's origin check refuses its own form.
        "referrer-policy": "same-origin",
        "x-content-type-options": "nosniff",
      },
    },
  );

// Shared by the script below: show an error from Better Auth in the page.
export function signInPage(): Response {
  return page(
    "Sign in to Stockroom sales",
    `<h1>Stockroom sales</h1>
<p class="muted">Sign in to connect this app to your company's sales data.</p>
<form id="f"><input id="name" placeholder="Your name (only when creating an account)" autocomplete="name">
<input id="email" type="email" placeholder="Email" required autocomplete="email">
<input id="password" type="password" placeholder="Password (10+ characters)" required autocomplete="current-password">
<button type="submit" data-mode="in">Sign in</button><button type="submit" data-mode="up">Create account</button></form>`,
    `
const f=document.getElementById('f'),msg=document.getElementById('msg');
f.addEventListener('submit',async(e)=>{
  e.preventDefault(); msg.textContent='';
  const up=e.submitter.dataset.mode==='up';
  const body={email:email.value,password:password.value};
  if(up) body.name=name.value||email.value;
  const r=await fetch('/api/auth/sign-'+(up?'up':'in')+'/email',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  if(!r.ok){const j=await r.json().catch(()=>({}));msg.textContent=j.message||'Could not sign in.';return;}
  // Continue the connection the app started (the query holds its signed request).
  if(location.search.includes('sig=')) location.href='/api/auth/oauth2/authorize'+location.search;
  else msg.textContent='Signed in. You can close this tab and go back to your app.';
});`,
  );
}

export function consentPage(): Response {
  return page(
    "Allow access",
    `<h1>Allow this app to use your company's sales data?</h1>
<p class="muted">It will be able to read your company's sales data, policy documents and events, and, when you ask, create orders and drafts on your behalf. If you are a company admin it can also change company settings, the playbook and policy documents, import orders, run reports and add or remove people, and each of those asks you to confirm first. Everything it does is recorded in your company's audit log. You can remove it at any time.</p>
<button id="ok">Allow</button><button id="no">Deny</button>`,
    `
const msg=document.getElementById('msg');
async function answer(accept){
  const r=await fetch('/api/auth/oauth2/consent',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({accept,oauth_query:location.search.slice(1)})});
  const j=await r.json().catch(()=>({}));
  const to=j.url||j.redirect_uri||j.redirectUri;
  if(r.ok&&to) location.href=to; else msg.textContent=j.message||'Something went wrong.';
}
document.getElementById('ok').onclick=()=>answer(true);
document.getElementById('no').onclick=()=>answer(false);`,
  );
}

// Shown when someone with several companies connects an app: the token that app
// gets will speak for the company picked here, for its whole life.
export function selectCompanyPage(): Response {
  return page(
    "Choose a company",
    `<h1>Which company is this connection for?</h1>
<p class="muted">The app will only see this company's data. To work in another company, disconnect and connect again.</p>
<div id="list"></div>`,
    `
const msg=document.getElementById('msg'),list=document.getElementById('list');
const post=(url,body)=>fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
async function choose(id){
  msg.textContent='';
  const a=await post('/api/auth/organization/set-active',{organizationId:id});
  if(!a.ok){msg.textContent='You cannot use that company.';return;}
  const r=await post('/api/auth/oauth2/continue',{postLogin:true,oauth_query:location.search.slice(1)});
  const j=await r.json().catch(()=>({}));
  const to=j.url||j.redirect_uri;
  if(r.ok&&to) location.href=to; else msg.textContent=j.error_description||j.message||'Something went wrong. Start the connection again.';
}
(async()=>{
  const r=await fetch('/api/auth/organization/list');
  if(!r.ok){msg.textContent='Please start the connection again from your app.';return;}
  for(const c of await r.json()){
    const b=document.createElement('button');
    // textContent, never innerHTML: a company's name is text someone typed.
    b.textContent=c.name; b.onclick=()=>choose(c.id); list.appendChild(b);
  }
})();`,
  );
}

// The page behind an invitation link. The person signs in (or creates an
// account) with the invited email, then accepts. Better Auth checks that the
// link is open, not expired, and made for that email.
export function invitePage(): Response {
  return page(
    "Join a company",
    `<h1>Join a company on Stockroom sales</h1>
<p class="muted">Use the email address you were invited with. If you have no account yet, add your name and choose Create account.</p>
<form id="f"><input id="name" placeholder="Your name (only when creating an account)" autocomplete="name">
<input id="email" type="email" placeholder="Email" required autocomplete="email">
<input id="password" type="password" placeholder="Password (10+ characters)" required autocomplete="current-password">
<button type="submit" data-mode="in">Sign in and join</button><button type="submit" data-mode="up">Create account and join</button></form>`,
    `
const f=document.getElementById('f'),msg=document.getElementById('msg');
const id=new URLSearchParams(location.search).get('id');
const post=(url,body)=>fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
if(!id) msg.textContent='This link has no invitation in it. Ask your admin for a new one.';
f.addEventListener('submit',async(e)=>{
  e.preventDefault(); msg.textContent='';
  const up=e.submitter.dataset.mode==='up';
  const body={email:email.value,password:password.value};
  if(up) body.name=name.value||email.value;
  const s=await post('/api/auth/sign-'+(up?'up':'in')+'/email',body);
  if(!s.ok){const j=await s.json().catch(()=>({}));msg.textContent=j.message||'Could not sign in.';return;}
  const r=await post('/api/auth/organization/accept-invitation',{invitationId:id});
  const j=await r.json().catch(()=>({}));
  if(!r.ok){msg.textContent=j.message||'This invitation cannot be used.';return;}
  f.remove(); msg.className='muted';
  msg.textContent='You have joined. Now connect (or reconnect) the connector in your app and choose that company.';
});`,
  );
}
