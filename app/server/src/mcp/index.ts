/**
 * Monta o conector MCP no app Express:
 *   /.well-known/oauth-authorization-server      metadados OAuth
 *   /.well-known/oauth-protected-resource/mcp    metadados do recurso
 *   /oauth/register | /oauth/authorize | /oauth/login | /oauth/token | /oauth/revoke
 *   /mcp                                         o servidor MCP (Bearer)
 *
 * Os endpoints OAuth ficam sob /oauth/ porque /register e /login já são
 * páginas do app.
 */
import express, { type Express } from 'express';
import rateLimit from 'express-rate-limit';
import { authorizationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js';
import { tokenHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/token.js';
import { clientRegistrationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/register.js';
import { revocationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/revoke.js';
import { metadataHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/metadata.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { OAuthMetadata, OAuthProtectedResourceMetadata } from '@modelcontextprotocol/sdk/shared/auth.js';
import { RikariOAuthProvider, allowedEmails, completeLogin, verifyPending } from './oauth.js';
import { renderAuthorizePage, renderMessagePage } from './page.js';
import { buildMcpServer } from './tools.js';
import { log } from '../log.js';

/** URL pública do app. No Fly, FLY_APP_NAME vem pronto. */
function publicUrl(): URL | null {
  const raw = process.env.PUBLIC_URL || (process.env.FLY_APP_NAME ? `https://${process.env.FLY_APP_NAME}.fly.dev` : '');
  if (!raw) return null;
  return new URL(raw.replace(/\/+$/, '') + '/');
}

export function mountMcp(app: Express) {
  const base = publicUrl();
  if (!base) {
    log.warn('mcp: PUBLIC_URL não definida — conector do Claude desativado');
    return;
  }
  if (allowedEmails().size === 0) {
    log.warn('mcp: MCP_ALLOWED_EMAILS vazia — ninguém consegue autorizar o conector');
  }
  const resourceUrl = new URL('mcp', base);
  const provider = new RikariOAuthProvider(resourceUrl);

  const issuer = base.href.replace(/\/$/, '');
  const metadata: OAuthMetadata = {
    issuer,
    authorization_endpoint: new URL('oauth/authorize', base).href,
    token_endpoint: new URL('oauth/token', base).href,
    registration_endpoint: new URL('oauth/register', base).href,
    revocation_endpoint: new URL('oauth/revoke', base).href,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['client_secret_post', 'none'],
    revocation_endpoint_auth_methods_supported: ['client_secret_post'],
  };
  const resourceMetadata: OAuthProtectedResourceMetadata = {
    resource: resourceUrl.href,
    authorization_servers: [issuer],
    resource_name: 'Rikari — clientes',
  };

  app.use('/.well-known/oauth-authorization-server', metadataHandler(metadata));
  app.use('/.well-known/oauth-protected-resource/mcp', metadataHandler(resourceMetadata));
  app.use('/.well-known/oauth-protected-resource', metadataHandler(resourceMetadata));

  app.use('/oauth/register', clientRegistrationHandler({ clientsStore: provider.clientsStore }));
  app.use('/oauth/authorize', authorizationHandler({ provider }));
  app.use('/oauth/token', tokenHandler({ provider }));
  app.use('/oauth/revoke', revocationHandler({ provider }));

  // Senha é o que importa proteger contra força bruta.
  const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false });
  app.post('/oauth/login', loginLimiter, express.urlencoded({ extended: false }), async (req, res) => {
    const pending = verifyPending(String(req.body?.pending || ''));
    if (!pending) {
      return renderMessagePage(res, 400, 'Pedido expirado', 'Volte ao Claude e tente conectar de novo.');
    }
    const email = String(req.body?.email || '');
    const password = String(req.body?.password || '');
    const signed = String(req.body.pending);
    if (!email || !password) return renderAuthorizePage(res, { pending, signed, email, error: 'Preencha e-mail e senha.', status: 400 });
    const r = await completeLogin(pending, email, password);
    if (!r.ok) return renderAuthorizePage(res, { pending, signed, email, error: r.error, status: 401 });
    res.redirect(302, r.redirect);
  });

  const resourceMetadataUrl = new URL('.well-known/oauth-protected-resource/mcp', base).href;
  const bearer = requireBearerAuth({ verifier: provider, resourceMetadataUrl, expectedResource: resourceUrl });

  // Sem estado: um servidor MCP novo por requisição, já preso ao negócio do
  // token. Nada de sessão em memória para vazar entre contas.
  app.post('/mcp', bearer, async (req, res) => {
    const extra = req.auth!.extra as { userId: string; businessId: string; role: string };
    const server = buildMcpServer(extra);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  const notAllowed: express.RequestHandler = (_req, res) => {
    res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
  };
  app.get('/mcp', bearer, notAllowed);
  app.delete('/mcp', bearer, notAllowed);

  log.info({ mcp: resourceUrl.href }, 'mcp: conector do Claude ativo');
}
