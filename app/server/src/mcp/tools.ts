/**
 * Ferramentas que o Claude enxerga no conector. Tudo é escopado ao negócio
 * do token (businessId vem do OAuth, nunca do pedido). Não há ferramenta de
 * excluir de propósito: apagar cliente continua sendo só pelo app.
 */
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { prisma } from '../db.js';
import { log } from '../log.js';

export interface McpCtx {
  userId: string;
  businessId: string;
  role: string;
}

/** Data de hoje no fuso de Brasília (o servidor roda em UTC). */
function hojeBR(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
}

const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
const digits = (s: string | null | undefined) => (s || '').replace(/\D/g, '');

/** Aceita 'AAAA-MM-DD' ou 'DD/MM/AAAA' (também DD/MM/AA). */
export function parseData(v: string): string | null {
  const s = v.trim();
  let y: number, m: number, d: number;
  let r = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (r) [y, m, d] = [+r[1], +r[2], +r[3]];
  else if ((r = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/.exec(s))) {
    [d, m, y] = [+r[1], +r[2], +r[3]];
    if (y < 100) y += y > 30 ? 1900 : 2000;
  } else return null; // inclui DD/MM sem ano: o app guarda a data completa
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

const br = (iso: string | null | undefined) => {
  if (!iso) return null;
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
};

const ok = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] });
const fail = (msg: string) => ({ content: [{ type: 'text' as const, text: msg }], isError: true });

export function buildMcpServer(ctx: McpCtx): McpServer {
  const server = new McpServer(
    { name: 'rikari-clientes', version: '1.0.0' },
    {
      instructions:
        'Cadastro de clientes da clínica de estética da Amanda (sistema Rikari). ' +
        'Antes de cadastrar, procure com buscar_clientes para não duplicar. ' +
        'Datas: a pessoa fala em DD/MM/AAAA; envie assim ou em AAAA-MM-DD. ' +
        'Observações podem conter dados de saúde: mostre só o necessário.',
    }
  );
  const { businessId } = ctx;
  const canWrite = ctx.role === 'owner';

  const audit = (tool: string, extra: Record<string, unknown> = {}) =>
    log.info({ mcpTool: tool, userId: ctx.userId, ...extra }, 'mcp: ferramenta chamada');

  const resolveIndicadora = async (v: string | undefined, selfId?: string) => {
    if (!v) return { id: null as string | null };
    const byId = await prisma.client.findFirst({ where: { id: v, businessId }, select: { id: true, name: true } });
    if (byId && byId.id !== selfId) return { id: byId.id };
    const all = await prisma.client.findMany({ where: { businessId }, select: { id: true, name: true } });
    const q = norm(v);
    const hits = all.filter((c) => c.id !== selfId && norm(c.name).includes(q));
    if (hits.length === 1) return { id: hits[0].id };
    if (hits.length === 0) return { erro: `Não achei nenhuma cliente chamada "${v}" para "indicada por".` };
    return { erro: `Mais de uma cliente combina com "${v}": ${hits.slice(0, 8).map((h) => `${h.name} (id ${h.id})`).join(', ')}. Use o id.` };
  };

  server.registerTool(
    'buscar_clientes',
    {
      title: 'Buscar clientes',
      description:
        'Procura clientes pelo nome (ignora acentos e maiúsculas) ou telefone. Sem termo, lista as clientes em ordem alfabética. ' +
        'Retorna id, nome, telefone, aniversário e data do último atendimento.',
      inputSchema: {
        busca: z.string().optional().describe('Parte do nome ou do telefone. Vazio = listar todas.'),
        limite: z.number().int().min(1).max(200).optional().describe('Máximo de resultados (padrão 20).'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ busca, limite }) => {
      audit('buscar_clientes');
      const rows = await prisma.client.findMany({
        where: { businessId },
        orderBy: { name: 'asc' },
        select: { id: true, name: true, phone: true, birthday: true },
      });
      const q = norm(busca || '');
      const qd = digits(busca);
      const hits = q
        ? rows.filter((c) => norm(c.name).includes(q) || (qd.length >= 4 && digits(c.phone).includes(qd)))
        : rows;
      const top = hits.slice(0, limite ?? 20);
      const last = await prisma.transaction.groupBy({
        by: ['clientId'],
        where: { businessId, type: 'receita', clientId: { in: top.map((c) => c.id) } },
        _max: { date: true },
      });
      const lastMap = new Map(last.map((l) => [l.clientId, l._max.date]));
      return ok({
        total_encontradas: hits.length,
        mostrando: top.length,
        clientes: top.map((c) => ({
          id: c.id,
          nome: c.name,
          telefone: c.phone,
          aniversario: br(c.birthday),
          ultimo_atendimento: br(lastMap.get(c.id) ?? null),
        })),
      });
    }
  );

  server.registerTool(
    'ver_cliente',
    {
      title: 'Ver ficha da cliente',
      description:
        'Mostra a ficha completa de uma cliente pelo id: dados, observações, quem indicou, próximos agendamentos, últimos atendimentos e pacotes em aberto.',
      inputSchema: { id: z.string().describe('id retornado por buscar_clientes') },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      audit('ver_cliente', { clientId: id });
      const c = await prisma.client.findFirst({
        where: { id, businessId },
        include: { indicadoPor: { select: { id: true, name: true } }, _count: { select: { indicados: true } } },
      });
      if (!c) return fail('Cliente não encontrada.');
      const hoje = hojeBR();
      const [agenda, atend, pacotes] = await Promise.all([
        prisma.appointment.findMany({
          where: { businessId, clientId: c.id, status: 'confirmed', date: { gte: hoje } },
          orderBy: [{ date: 'asc' }, { time: 'asc' }],
          take: 5,
          include: { service: { select: { name: true } } },
        }),
        prisma.transaction.findMany({
          where: { businessId, clientId: c.id, type: 'receita' },
          orderBy: { date: 'desc' },
          take: 5,
          include: { service: { select: { name: true } } },
        }),
        prisma.package.findMany({ where: { businessId, clientId: c.id }, include: { service: { select: { name: true } } } }),
      ]);
      return ok({
        id: c.id,
        nome: c.name,
        telefone: c.phone,
        aniversario: br(c.birthday),
        observacoes: c.notes,
        indicada_por: c.indicadoPor ? { id: c.indicadoPor.id, nome: c.indicadoPor.name } : null,
        indicou_quantas: c._count.indicados,
        proximos_agendamentos: agenda.map((a) => ({ data: br(a.date), hora: a.time, servico: a.service?.name ?? null, confirmou: a.confirmou })),
        ultimos_atendimentos: atend.map((t) => ({ data: br(t.date), servico: t.service?.name ?? null, valor: t.amount })),
        pacotes_em_aberto: pacotes
          .filter((p) => p.used < p.sessions)
          .map((p) => ({ servico: p.service?.name ?? null, sessoes: p.sessions, usadas: p.used, restantes: p.sessions - p.used })),
      });
    }
  );

  const camposCliente = {
    telefone: z.string().optional().describe('Telefone/WhatsApp, ex.: (11) 98765-4321'),
    aniversario: z.string().optional().describe('Data de nascimento: DD/MM/AAAA ou AAAA-MM-DD'),
    indicada_por: z.string().optional().describe('Nome ou id da cliente que indicou'),
  };

  server.registerTool(
    'cadastrar_cliente',
    {
      title: 'Cadastrar cliente',
      description:
        'Cadastra uma cliente nova. Se já existir alguém com o mesmo nome ou telefone, NÃO cadastra e devolve as parecidas — ' +
        'confirme com a pessoa e chame de novo com confirmar_duplicada=true só se for mesmo outra cliente.',
      inputSchema: {
        nome: z.string().min(2).describe('Nome completo'),
        ...camposCliente,
        observacoes: z.string().optional().describe('Anotações livres (alergias, tipo de pele, preferências...)'),
        confirmar_duplicada: z.boolean().optional().describe('true para cadastrar mesmo havendo nome/telefone parecido'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (a) => {
      if (!canWrite) return fail('Sua conta no Rikari é só de leitura; não pode cadastrar.');
      audit('cadastrar_cliente');
      const nome = a.nome.trim().replace(/\s+/g, ' ');
      let birthday: string | null = null;
      if (a.aniversario) {
        birthday = parseData(a.aniversario);
        if (!birthday) return fail(`Não entendi a data "${a.aniversario}". Use DD/MM/AAAA (com o ano).`);
      }
      const ind = await resolveIndicadora(a.indicada_por);
      if ('erro' in ind) return fail(ind.erro!);

      if (!a.confirmar_duplicada) {
        const all = await prisma.client.findMany({ where: { businessId }, select: { id: true, name: true, phone: true } });
        const tel = digits(a.telefone);
        const parecidas = all.filter(
          (c) => norm(c.name) === norm(nome) || (tel.length >= 8 && digits(c.phone).slice(-8) === tel.slice(-8))
        );
        if (parecidas.length) {
          return ok({
            cadastrada: false,
            motivo: 'Já existe cliente com o mesmo nome ou telefone. Confirme com a pessoa antes de duplicar.',
            parecidas: parecidas.map((c) => ({ id: c.id, nome: c.name, telefone: c.phone })),
          });
        }
      }

      const row = await prisma.client.create({
        data: {
          businessId,
          name: nome,
          phone: a.telefone?.trim() || null,
          birthday,
          notes: a.observacoes?.trim() || null,
          indicadoPorId: ind.id,
        },
      });
      return ok({ cadastrada: true, id: row.id, nome: row.name, telefone: row.phone, aniversario: br(row.birthday), observacoes: row.notes });
    }
  );

  server.registerTool(
    'atualizar_cliente',
    {
      title: 'Atualizar cliente',
      description:
        'Altera dados de uma cliente existente (pelo id). Só os campos enviados mudam. ' +
        'Use adicionar_observacao para acrescentar uma nota datada sem apagar as anteriores; observacoes substitui o texto inteiro.',
      inputSchema: {
        id: z.string().describe('id da cliente'),
        nome: z.string().min(2).optional(),
        ...camposCliente,
        observacoes: z.string().optional().describe('Substitui todas as observações'),
        adicionar_observacao: z.string().optional().describe('Acrescenta uma linha datada às observações'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async (a) => {
      if (!canWrite) return fail('Sua conta no Rikari é só de leitura; não pode alterar.');
      audit('atualizar_cliente', { clientId: a.id });
      const c = await prisma.client.findFirst({ where: { id: a.id, businessId } });
      if (!c) return fail('Cliente não encontrada.');
      const data: Record<string, unknown> = {};
      if (a.nome !== undefined) data.name = a.nome.trim().replace(/\s+/g, ' ');
      if (a.telefone !== undefined) data.phone = a.telefone.trim() || null;
      if (a.aniversario !== undefined) {
        if (!a.aniversario.trim()) data.birthday = null;
        else {
          const b = parseData(a.aniversario);
          if (!b) return fail(`Não entendi a data "${a.aniversario}". Use DD/MM/AAAA (com o ano).`);
          data.birthday = b;
        }
      }
      if (a.indicada_por !== undefined) {
        const ind = await resolveIndicadora(a.indicada_por || undefined, c.id);
        if ('erro' in ind) return fail(ind.erro!);
        data.indicadoPorId = ind.id;
      }
      let notes = a.observacoes !== undefined ? a.observacoes.trim() || null : c.notes;
      if (a.adicionar_observacao?.trim()) {
        const linha = `[${br(hojeBR())}] ${a.adicionar_observacao.trim()}`;
        notes = notes ? `${notes}\n${linha}` : linha;
      }
      if (notes !== c.notes) data.notes = notes;
      if (!Object.keys(data).length) return fail('Nada para alterar.');
      const row = await prisma.client.update({ where: { id: c.id }, data });
      return ok({ atualizada: true, id: row.id, nome: row.name, telefone: row.phone, aniversario: br(row.birthday), observacoes: row.notes });
    }
  );

  return server;
}
