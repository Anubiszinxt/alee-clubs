// Alee Clubs — funções de conta (painel do dono, primeiro acesso e link de pagamento)
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const PRECO = Number(Deno.env.get("PRECO_MENSAL") || "89.90");
const DOMINIO = "contas.aleeclubs.app";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const fail = (msg: string, s = 400) => json({ error: msg }, s);

const db = createClient(URL, SERVICE, { auth: { persistSession: false, autoRefreshToken: false } });

const hoje = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10); // America/Sao_Paulo (UTC-3)
const addDias = (d: string, n: number) => {
  const x = new Date(d + "T12:00:00Z");
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
};
const limpaLogin = (l: string) =>
  String(l || "").trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9._-]/g, "");
const emailDe = (login: string) => `${login}@${DOMINIO}`;

async function asaas(path: string, method = "GET", body?: unknown) {
  const chave = Deno.env.get("ASAAS_API_KEY");
  if (!chave) return null;
  const base = Deno.env.get("ASAAS_ENV") === "sandbox" ? "https://api-sandbox.asaas.com/v3" : "https://api.asaas.com/v3";
  const headers: Record<string, string> = { "Content-Type": "application/json", "User-Agent": "alee-clubs" };
  headers["access_" + "token"] = chave;
  const r = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("Asaas: " + (j?.errors?.[0]?.description || r.status));
  return j;
}

async function linkAberto(sub: string | null) {
  if (!sub) return null;
  const r = await asaas(`/payments?subscription=${sub}&limit=20`);
  const list = (r?.data || []).filter((p: any) => ["PENDING", "OVERDUE"].includes(p.status));
  list.sort((a: any, b: any) => String(a.dueDate).localeCompare(String(b.dueDate)));
  return list[0]?.invoiceUrl || null;
}

const formaOk = (f: unknown) => (f === "CREDIT_CARD" ? "CREDIT_CARD" : "PIX");

async function criarCobranca(id: string, nome: string, cpf: string, telefone: string, forma: string, customerId?: string | null) {
  const ligado = !!Deno.env.get("ASAAS_API_KEY");
  if (!ligado || (!cpf && !customerId)) return { pay_url: null, aviso: !ligado ? "Asaas ainda não ligado: cobrança não criada." : "Sem CPF: cobrança no Asaas não criada." };
  let cus = customerId;
  if (!cus) {
    const c = await asaas("/customers", "POST", {
      name: nome, cpfCnpj: cpf.replace(/\D/g, ""), mobilePhone: telefone?.replace(/\D/g, "") || undefined, externalReference: id,
    });
    cus = c.id;
  }
  const sub = await asaas("/subscriptions", "POST", {
    customer: cus, billingType: formaOk(forma), value: PRECO, nextDueDate: hoje(), cycle: "MONTHLY",
    description: "Alee Clubs - assinatura mensal", externalReference: id,
  });
  const pay_url = await linkAberto(sub.id);
  await db.from("clientes").update({ asaas_customer: cus, asaas_sub: sub.id, pay_url, forma: formaOk(forma) }).eq("id", id);
  return { pay_url, aviso: null };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return fail("Método inválido", 405);
  let b: any;
  try { b = await req.json(); } catch { return fail("Corpo inválido"); }
  const acao = b?.acao;

  try {
    // Primeiro acesso: cria a conta de dono, só se ainda não existir nenhuma
    if (acao === "setup_status" || acao === "setup") {
      const { count } = await db.from("clientes").select("id", { count: "exact", head: true }).eq("is_admin", true);
      if (acao === "setup_status") return json({ disponivel: !count });
      if (count) return fail("A conta de dono já foi criada.", 403);
      const { data: cfg } = await db.from("config").select("v").eq("k", "setup_code").maybeSingle();
      if (!cfg || String(b.codigo || "").trim().toUpperCase() !== cfg.v) return fail("Código de ativação incorreto.", 403);
      const login = limpaLogin(b.login), senha = String(b.senha || "");
      if (login.length < 3) return fail("Login precisa ter pelo menos 3 letras ou números.");
      if (senha.length < 6) return fail("Senha precisa ter pelo menos 6 caracteres.");
      const { data, error } = await db.auth.admin.createUser({ email: emailDe(login), password: senha, email_confirm: true });
      if (error) return fail(error.message);
      const { error: e2 } = await db.from("clientes").insert({ id: data.user.id, login, nome: b.nome || "Dono", is_admin: true });
      if (e2) { await db.auth.admin.deleteUser(data.user.id); return fail(e2.message); }
      await db.from("config").delete().eq("k", "setup_code");
      return json({ ok: true, login });
    }

    // Daqui pra baixo precisa estar logado
    const tok = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    if (!tok) return fail("Faça login.", 401);
    const { data: u, error: ue } = await db.auth.getUser(tok);
    if (ue || !u?.user) return fail("Sessão expirada. Faça login de novo.", 401);
    const { data: eu } = await db.from("clientes").select("*").eq("id", u.user.id).maybeSingle();
    if (!eu) return fail("Conta não encontrada.", 403);

    // Qualquer cliente: pegar o link da mensalidade em aberto
    if (acao === "meu_link") {
      let url = eu.pay_url;
      try { url = (await linkAberto(eu.asaas_sub)) || url; } catch (_) { /* mantém o último link */ }
      if (url !== eu.pay_url) await db.from("clientes").update({ pay_url: url }).eq("id", eu.id);
      return json({ pay_url: url });
    }

    if (!eu.is_admin) return fail("Só o dono pode fazer isso.", 403);

    if (acao === "listar") {
      const { data, error } = await db.from("clientes")
        .select("id,login,nome,telefone,cpf,pago_ate,bloqueado,is_admin,asaas_sub,pay_url,forma,criado_em")
        .order("criado_em", { ascending: false });
      if (error) return fail(error.message);
      return json({ clientes: data, hoje: hoje(), asaas: !!Deno.env.get("ASAAS_API_KEY"), preco: PRECO });
    }

    if (acao === "criar") {
      const login = limpaLogin(b.login), senha = String(b.senha || ""), nome = String(b.nome || "").trim();
      if (!nome) return fail("Coloque o nome do cliente.");
      if (login.length < 3) return fail("Login precisa ter pelo menos 3 letras ou números (sem espaço).");
      if (senha.length < 6) return fail("Senha precisa ter pelo menos 6 caracteres.");
      const { data, error } = await db.auth.admin.createUser({ email: emailDe(login), password: senha, email_confirm: true });
      if (error) return fail(/already|exists|registered/i.test(error.message) ? "Esse login já existe." : error.message);
      const id = data.user.id;
      const pago_ate = b.liberar_dias ? addDias(hoje(), Number(b.liberar_dias)) : null;
      const { error: e2 } = await db.from("clientes").insert({
        id, login, nome, telefone: b.telefone || null, cpf: b.cpf ? String(b.cpf).replace(/\D/g, "") : null, pago_ate, forma: formaOk(b.forma),
      });
      if (e2) { await db.auth.admin.deleteUser(id); return fail(e2.message); }
      let cob = { pay_url: null as string | null, aviso: null as string | null };
      try { cob = await criarCobranca(id, nome, b.cpf || "", b.telefone || "", formaOk(b.forma)); } catch (e) { cob.aviso = String((e as Error).message); }
      return json({ ok: true, login, ...cob });
    }

    const alvoId = String(b.id || "");
    const { data: alvo } = await db.from("clientes").select("*").eq("id", alvoId).maybeSingle();
    if (!alvo) return fail("Cliente não encontrado.", 404);

    if (acao === "senha") {
      const senha = String(b.senha || "");
      if (senha.length < 6) return fail("Senha precisa ter pelo menos 6 caracteres.");
      const { error } = await db.auth.admin.updateUserById(alvoId, { password: senha });
      if (error) return fail(error.message);
      return json({ ok: true });
    }
    if (acao === "login") {
      const login = limpaLogin(b.login);
      if (login.length < 3) return fail("Login precisa ter pelo menos 3 letras ou números.");
      const { error } = await db.auth.admin.updateUserById(alvoId, { email: emailDe(login), email_confirm: true });
      if (error) return fail(/already|exists|registered/i.test(error.message) ? "Esse login já existe." : error.message);
      await db.from("clientes").update({ login }).eq("id", alvoId);
      return json({ ok: true, login });
    }
    if (acao === "bloquear") {
      if (alvo.is_admin) return fail("Não dá pra bloquear a conta de dono.");
      await db.from("clientes").update({ bloqueado: !!b.bloqueado }).eq("id", alvoId);
      return json({ ok: true });
    }
    if (acao === "liberar") {
      const base = alvo.pago_ate && alvo.pago_ate > hoje() ? alvo.pago_ate : hoje();
      const novo = b.ate ? String(b.ate) : addDias(base, Number(b.dias || 30));
      await db.from("clientes").update({ pago_ate: novo }).eq("id", alvoId);
      return json({ ok: true, pago_ate: novo });
    }
    if (acao === "cobranca") {
      if (!alvo.asaas_sub) {
        if (!alvo.cpf && b.cpf) await db.from("clientes").update({ cpf: String(b.cpf).replace(/\D/g, "") }).eq("id", alvoId);
        const r = await criarCobranca(alvoId, alvo.nome || alvo.login, b.cpf || alvo.cpf || "", alvo.telefone || "", alvo.forma, alvo.asaas_customer);
        if (r.aviso) return fail(r.aviso);
        return json({ ok: true, pay_url: r.pay_url });
      }
      const url = await linkAberto(alvo.asaas_sub);
      await db.from("clientes").update({ pay_url: url }).eq("id", alvoId);
      return json({ ok: true, pay_url: url });
    }
    if (acao === "forma") {
      const forma = formaOk(b.forma);
      if (alvo.asaas_sub) { try { await asaas(`/subscriptions/${alvo.asaas_sub}`, "DELETE"); } catch (_) { /* segue */ } }
      await db.from("clientes").update({ forma, asaas_sub: null, pay_url: null }).eq("id", alvoId);
      if (!alvo.cpf && !alvo.asaas_customer) return json({ ok: true, forma, pay_url: null });
      const r = await criarCobranca(alvoId, alvo.nome || alvo.login, alvo.cpf || "", alvo.telefone || "", forma, alvo.asaas_customer);
      if (r.aviso) return fail(r.aviso);
      return json({ ok: true, forma, pay_url: r.pay_url });
    }
    if (acao === "apagar") {
      if (alvo.is_admin) return fail("Não dá pra apagar a conta de dono.");
      if (alvo.asaas_sub) { try { await asaas(`/subscriptions/${alvo.asaas_sub}`, "DELETE"); } catch (_) { /* segue */ } }
      const { error } = await db.auth.admin.deleteUser(alvoId);
      if (error) return fail(error.message);
      return json({ ok: true });
    }
    return fail("Ação desconhecida.");
  } catch (e) {
    return fail(String((e as Error)?.message || e), 500);
  }
});
