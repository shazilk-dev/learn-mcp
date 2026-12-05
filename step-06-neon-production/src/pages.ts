// The two small web pages a person sees while connecting from Claude or ChatGPT:
// sign in, and "do you allow this app?". Better Auth runs the logic; these pages
// only collect input and call its endpoints. Plain HTML, no framework.

const page = (title: string, body: string, script: string) =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>body{font:16px system-ui;max-width:380px;margin:12vh auto;padding:0 16px}input,button{display:block;width:100%;box-sizing:border-box;padding:10px;margin:8px 0;font:inherit}
button{cursor:pointer}.err{color:#b00020}.muted{color:#666;font-size:14px}</style></head>
<body>${body}<p id="msg" class="err" role="alert"></p><script>${script}</script></body></html>`,
    {
      headers: {
        "content-type": "text/html; charset=utf-8",
        // The scripts above are inline and ours; nothing else may run or load.
        "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'",
        "cache-control": "no-store",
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
    `<h1>Allow this app to read your company's sales data and create orders?</h1>
<p class="muted">It will be able to read your company's sales data and, when you ask, create new orders on your behalf. It cannot edit or delete existing records. You can remove it at any time.</p>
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
