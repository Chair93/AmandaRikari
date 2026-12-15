/**
 * Servidor OAuth 2.1 do conector MCP (Claude).
 *
 * Fluxo: o Claude se registra sozinho (Dynamic Client Registration), abre
 * /oauth/authorize no navegador, a pessoa entra com e-mail + senha do Rikari,
 * e o Claude troca o código (com PKCE) por um token que só vale para /mcp.
 *
 * Quem pode autorizar: só e-mails listados em MCP_ALLOWED_EMAILS (secret do
 * Fly). Sem essa variável, ninguém consegue — o padrão é fechado. Além disso
 * vale tudo que o app já garante: cada conta só enxerga o próprio negócio, e
 * trocar a senha derruba os tokens.
 */
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import type { Response } from 'express';
import type { OAuthServerProvider, AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { OAuthClientInformationFull, OAuthTokens, OAuthTokenRevocationRequest } from '@modelcontextprotocol/sdk/shared/auth.js';
import { InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import jwt from 'jsonwebtoken';
import { prisma } from '../db.js';
import { log } from '../log.js';
import { renderAuthorizePage } from './page.js';

const ACCESS_TTL_S = 60 * 60; // 1 h
const REFRESH_TTL_S = 30 * 24 * 60 * 60; // 30 dias
const CODE_TTL_S = 5 * 60;
const PENDING_TTL = '15m';

export const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const randomToken = () => crypto.randomBytes(32).toString('base64url');
/** Hash real (de uma senha aleatória) para comparar quando o e-mail não existe. */
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10);

/** E-mails autorizados a conectar o Claude. Vazio = ninguém. */
export function allowedEmails(): Set<string> {
  return new Set(
    (process.env.MCP_ALLOWED_EMAILS || '')
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean)
  );
}

function jwtSecret(): string {
  const s = process.env.JWT_SECRET;
  if (!s) throw new Error('JWT_SECRET env var is required');
  return s;
}

/** O pedido de autorização viaja assinado no formulário de login, para que o
 *  POST não possa trocar redirect_uri, client ou code_challenge no caminho. */
export interface PendingAuth {
  clientId: string;
  clientName?: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  scopes: string[];
  resource: string;
}

export function signPending(p: PendingAuth): string {
  return jwt.sign({ ...p, aud: 'rikari-mcp-authorize' }, jwtSecret(), { expiresIn: PENDING_TTL });
}

export function verifyPending(token: string): PendingAuth | null {
  try {
    const { aud: _aud, iat: _iat, exp: _exp, ...p } = jwt.verify(token, jwtSecret(), { audience: 'rikari-mcp-authorize' }) as any;
    return p as PendingAuth;
  } catch {
    return null;
  }
}

/** Monta o redirect de volta para o Claude com code/state ou error. */
export function redirectWith(redirectUri: string, params: Record<string, string | undefined>): string {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
  return u.href;
}

export type LoginResult =
  | { ok: true; redirect: string }
  | { ok: false; error: string };

/** Confere e-mail/senha, lista de permitidos e vínculo com o negócio; se tudo
 *  ok, emite o código de autorização e devolve a URL de retorno. */
export async function completeLogin(pending: PendingAuth, emailRaw: string, password: string): Promise<LoginResult> {
  const email = emailRaw.trim().toLowerCase();
  const generic = 'E-mail ou senha incorretos';
  const user = await prisma.user.findUnique({ where: { email } });
  // Compara a senha mesmo sem usuário, para não revelar por tempo de resposta
  // quais e-mails existem.
  const ok = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_HASH);
  if (!user || !ok) return { ok: false, error: generic };

  if (!allowedEmails().has(email)) {
    log.warn({ userId: user.id }, 'mcp: login recusado — e-mail fora de MCP_ALLOWED_EMAILS');
    return { ok: false, error: 'Esta conta não tem permissão para conectar o Claude.' };
  }
  const membership = await prisma.membership.findFirst({ where: { userId: user.id } });
  if (!membership) return { ok: false, error: 'Esta conta não está vinculada a nenhum negócio.' };

  const code = randomToken();
  await prisma.oAuthCode.create({
    data: {
      codeHash: sha256(code),
      clientId: pending.clientId,
      userId: user.id,
      businessId: membership.businessId,
      codeChallenge: pending.codeChallenge,
      redirectUri: pending.redirectUri,
      resource: pending.resource,
      scopes: pending.scopes.join(' '),
      expiresAt: new Date(Date.now() + CODE_TTL_S * 1000),
    },
  });
  log.info({ userId: user.id, clientId: pending.clientId }, 'mcp: autorização concedida');
  return { ok: true, redirect: redirectWith(pending.redirectUri, { code, state: pending.state }) };
}

class ClientsStore implements OAuthRegisteredClientsStore {
  async getClient(clientId: string) {
    const row = await prisma.oAuthClient.findUnique({ where: { id: clientId } });
    return row ? (JSON.parse(row.info) as OAuthClientInformationFull) : undefined;
  }

  async registerClient(client: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>) {
    const full: OAuthClientInformationFull = {
      ...client,
      client_id: crypto.randomUUID(),
      client_id_issued_at: Math.floor(Date.now() / 1000),
    };
    await prisma.oAuthClient.create({ data: { id: full.client_id, info: JSON.stringify(full) } });
    log.info({ clientId: full.client_id, name: full.client_name }, 'mcp: cliente OAuth registrado');
    return full;
  }
}

export class RikariOAuthProvider implements OAuthServerProvider {
  readonly clientsStore = new ClientsStore();

  constructor(private readonly resourceUrl: URL) {}

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const pending: PendingAuth = {
      clientId: client.client_id,
      clientName: client.client_name,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      state: params.state,
      scopes: params.scopes ?? [],
      // Este servidor só protege um recurso: o /mcp. Pedido sem `resource`
      // vira o /mcp; pedido para outro recurso é recusado.
      resource: this.resourceUrl.href,
    };
    if (params.resource && params.resource.href.replace(/\/$/, '') !== this.resourceUrl.href.replace(/\/$/, '')) {
      res.redirect(302, redirectWith(params.redirectUri, { error: 'invalid_target', state: params.state }));
      return;
    }
    renderAuthorizePage(res, { pending, signed: signPending(pending) });
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    const row = await prisma.oAuthCode.findUnique({ where: { codeHash: sha256(code) } });
    if (!row || row.clientId !== client.client_id) throw new InvalidGrantError('Código inválido');
    return row.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _codeVerifier?: string,
    redirectUri?: string
  ): Promise<OAuthTokens> {
    const row = await prisma.oAuthCode.findUnique({ where: { codeHash: sha256(code) } });
    if (!row || row.clientId !== client.client_id) throw new InvalidGrantError('Código inválido');
    if (row.usedAt || row.expiresAt < new Date()) throw new InvalidGrantError('Código expirado ou já usado');
    if (redirectUri && redirectUri !== row.redirectUri) throw new InvalidGrantError('redirect_uri não confere');
    // Marca como usado atomicamente: dois resgates simultâneos → só um ganha.
    const claimed = await prisma.oAuthCode.updateMany({ where: { codeHash: row.codeHash, usedAt: null }, data: { usedAt: new Date() } });
    if (claimed.count !== 1) throw new InvalidGrantError('Código já usado');

    const user = await prisma.user.findUnique({ where: { id: row.userId }, select: { tokenVersion: true } });
    if (!user) throw new InvalidGrantError('Usuário não existe mais');
    return this.issueTokens({
      clientId: client.client_id,
      userId: row.userId,
      businessId: row.businessId,
      tokenVersion: user.tokenVersion,
      resource: row.resource,
      scopes: row.scopes,
    });
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string): Promise<OAuthTokens> {
    const row = await prisma.oAuthToken.findUnique({ where: { tokenHash: sha256(refreshToken) } });
    if (!row || row.kind !== 'refresh' || row.clientId !== client.client_id) throw new InvalidGrantError('Refresh token inválido');
    if (row.revokedAt || row.expiresAt < new Date()) throw new InvalidGrantError('Refresh token expirado');
    await this.assertStillAllowed(row.userId, row.businessId, row.tokenVersion, InvalidGrantError);
    // Rotação: cada refresh token vale uma vez só.
    const claimed = await prisma.oAuthToken.updateMany({ where: { id: row.id, revokedAt: null }, data: { revokedAt: new Date() } });
    if (claimed.count !== 1) throw new InvalidGrantError('Refresh token já usado');
    return this.issueTokens(row);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const row = await prisma.oAuthToken.findUnique({ where: { tokenHash: sha256(token) } });
    if (!row || row.kind !== 'access' || row.revokedAt || row.expiresAt < new Date()) throw new InvalidTokenError('Token inválido ou expirado');
    const membership = await this.assertStillAllowed(row.userId, row.businessId, row.tokenVersion, InvalidTokenError);
    return {
      token,
      clientId: row.clientId,
      scopes: row.scopes ? row.scopes.split(' ') : [],
      expiresAt: Math.floor(row.expiresAt.getTime() / 1000),
      resource: new URL(row.resource),
      extra: { userId: row.userId, businessId: row.businessId, role: membership.role },
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    await prisma.oAuthToken.updateMany({
      where: { tokenHash: sha256(request.token), clientId: client.client_id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  /** Revalidado a cada uso: senha trocada, saída do time ou e-mail removido
   *  da lista cortam o acesso na hora, sem esperar o token expirar. */
  private async assertStillAllowed(
    userId: string,
    businessId: string,
    tokenVersion: number,
    Err: typeof InvalidGrantError | typeof InvalidTokenError
  ) {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, tokenVersion: true } });
    if (!user || user.tokenVersion !== tokenVersion) throw new Err('Sessão encerrada (senha alterada?)');
    if (!allowedEmails().has(user.email.toLowerCase())) throw new Err('Conta sem permissão para o conector');
    const membership = await prisma.membership.findFirst({ where: { userId, businessId } });
    if (!membership) throw new Err('Conta fora do negócio');
    return membership;
  }

  private async issueTokens(g: {
    clientId: string;
    userId: string;
    businessId: string;
    tokenVersion: number;
    resource: string;
    scopes: string;
  }): Promise<OAuthTokens> {
    const access = randomToken();
    const refresh = randomToken();
    const now = Date.now();
    const base = {
      clientId: g.clientId,
      userId: g.userId,
      businessId: g.businessId,
      tokenVersion: g.tokenVersion,
      resource: g.resource,
      scopes: g.scopes,
    };
    await prisma.$transaction([
      prisma.oAuthToken.create({ data: { ...base, kind: 'access', tokenHash: sha256(access), expiresAt: new Date(now + ACCESS_TTL_S * 1000) } }),
      prisma.oAuthToken.create({ data: { ...base, kind: 'refresh', tokenHash: sha256(refresh), expiresAt: new Date(now + REFRESH_TTL_S * 1000) } }),
    ]);
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: ACCESS_TTL_S,
      refresh_token: refresh,
      ...(g.scopes ? { scope: g.scopes } : {}),
    };
  }
}

/** Limpeza diária de códigos e tokens vencidos. */
export async function purgeExpiredOAuth() {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
  await prisma.oAuthCode.deleteMany({ where: { expiresAt: { lt: cutoff } } });
  await prisma.oAuthToken.deleteMany({ where: { expiresAt: { lt: cutoff } } });
}
