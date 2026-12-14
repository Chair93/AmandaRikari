import type { Response } from 'express';
import type { PendingAuth } from './oauth.js';

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Origem para onde o formulário pode redirecionar depois do POST. O Chrome
 *  aplica `form-action` também ao redirect que segue o envio, então a CSP
 *  desta página precisa liberar exatamente a origem de retorno do Claude. */
function redirectOrigin(redirectUri: string): string {
  try {
    return new URL(redirectUri).origin;
  } catch {
    return '';
  }
}

export function renderAuthorizePage(
  res: Response,
  opts: { pending: PendingAuth; signed: string; error?: string; email?: string; status?: number }
) {
  const { pending, signed, error, email } = opts;
  const origin = redirectOrigin(pending.redirectUri);
  let host = '';
  try {
    host = new URL(pending.redirectUri).host;
  } catch {
    /* validado antes pelo SDK */
  }
  const app = esc(pending.clientName || 'Claude');

  res.setHeader(
    'Content-Security-Policy',
    `default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self' ${origin}; frame-ancestors 'none'; base-uri 'none'`
  );
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.status(opts.status ?? 200).type('html').send(`<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Conectar ${app} ao Rikari</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;font-family:Georgia,'Times New Roman',serif;background:#f7f0ec;color:#2a2220;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:24px}
  .card{width:100%;max-width:420px;background:#fffdfb;border-radius:24px;padding:36px 30px;box-shadow:0 8px 40px rgb(90 60 50/.12)}
  h1{font-size:22px;margin:0 0 8px;text-align:center}
  p{font-size:15px;line-height:1.55;color:#6b5d57;margin:0 0 14px}
  ul{font-size:14px;line-height:1.6;color:#6b5d57;margin:0 0 18px;padding-left:20px}
  label{display:block;font-size:14px;margin:12px 0 6px;color:#2a2220}
  input{width:100%;padding:12px 14px;font-size:16px;border:1px solid #e3d5ce;border-radius:12px;background:#fff;font-family:inherit}
  input:focus{outline:2px solid #c98b8b;border-color:transparent}
  button{width:100%;margin-top:20px;padding:13px;font-size:16px;border:0;border-radius:999px;background:#b5656b;color:#fff;font-family:inherit;cursor:pointer}
  button:hover{background:#9e5359}
  .err{background:#fbe9e9;color:#8a2f35;border-radius:12px;padding:10px 12px;font-size:14px;margin-bottom:8px}
  .small{font-size:12px;color:#9a8b85;text-align:center;margin:16px 0 0}
  .flor{font-size:40px;text-align:center;margin-bottom:6px}
</style></head>
<body><main class="card">
  <div class="flor">🌸</div>
  <h1>Conectar ${app} ao Rikari</h1>
  <p>Entre com sua conta do Rikari para permitir que o <strong>${app}</strong> acesse o cadastro de clientes. Ele poderá:</p>
  <ul>
    <li>buscar e consultar fichas de clientes;</li>
    <li>cadastrar clientes novos e atualizar dados.</li>
  </ul>
  ${error ? `<div class="err" role="alert">${esc(error)}</div>` : ''}
  <form method="post" action="/oauth/login" autocomplete="on">
    <input type="hidden" name="pending" value="${esc(signed)}">
    <label for="email">E-mail</label>
    <input id="email" name="email" type="email" required autocomplete="username" value="${esc(email || '')}">
    <label for="password">Senha</label>
    <input id="password" name="password" type="password" required autocomplete="current-password">
    <button type="submit">Entrar e autorizar</button>
  </form>
  <p class="small">Depois de autorizar você volta para ${esc(host)}. Para cortar o acesso, troque a senha no Rikari ou remova o conector no Claude.</p>
</main></body></html>`);
}

export function renderMessagePage(res: Response, status: number, title: string, body: string) {
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
  res.setHeader('Cache-Control', 'no-store');
  res
    .status(status)
    .type('html')
    .send(
      `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head>` +
        `<body style="margin:0;font-family:Georgia,serif;background:#f7f0ec;color:#2a2220;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:24px">` +
        `<div style="max-width:420px;text-align:center;background:#fffdfb;border-radius:24px;padding:36px 30px;box-shadow:0 8px 40px rgb(90 60 50/.12)">` +
        `<h1 style="font-size:22px;margin:0 0 10px">${esc(title)}</h1><p style="font-size:15px;line-height:1.6;color:#6b5d57;margin:0">${esc(body)}</p></div></body></html>`
    );
}
