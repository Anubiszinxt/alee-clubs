// Alee Clubs — recebe os avisos do Asaas e libera o acesso quando a mensalidade é paga
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const addMes = (d: string) => {
  const [y, m, dd] = d.split("-").map(Number);
  const x = new Date(Date.UTC(y, m, 1, 12)); // primeiro dia do mês seguinte
  const ult = new Date(Date.UTC(y, m + 1, 0, 12)).getUTCDate();
  x.setUTCDate(Math.min(dd, ult));
  return x.toISOString().slice(0, 10);
};

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("ok");
  const esperado = Deno.env.get("ASAAS_WEBHOOK_TOKEN");
  if (!esperado || req.headers.get("asaas-access-token") !== esperado) return new Response("unauthorized", { status: 401 });

  let ev: any;
  try { ev = await req.json(); } catch { return new Response("bad request", { status: 400 }); }
  const p = ev?.payment;
  if (!p) return new Response("ok");

  try {
    let { data: cli } = await db.from("clientes").select("id,pago_ate").eq("asaas_sub", p.subscription || "-").maybeSingle();
    if (!cli && p.customer) ({ data: cli } = await db.from("clientes").select("id,pago_ate").eq("asaas_customer", p.customer).maybeSingle());
    if (!cli && p.externalReference) ({ data: cli } = await db.from("clientes").select("id,pago_ate").eq("id", p.externalReference).maybeSingle());

    await db.from("pagamentos").upsert({
      cliente_id: cli?.id ?? null, asaas_payment: p.id, valor: p.value, status: p.status, vencimento: p.dueDate,
      pago_em: ["PAYMENT_RECEIVED", "PAYMENT_CONFIRMED"].includes(ev.event) ? new Date().toISOString() : null, evento: ev.event,
    }, { onConflict: "asaas_payment" });

    if (!cli) return new Response("ok");

    if (["PAYMENT_CREATED", "PAYMENT_UPDATED", "PAYMENT_OVERDUE"].includes(ev.event) && p.invoiceUrl) {
      await db.from("clientes").update({ pay_url: p.invoiceUrl }).eq("id", cli.id);
    }
    if (["PAYMENT_RECEIVED", "PAYMENT_CONFIRMED"].includes(ev.event) && p.dueDate) {
      const ate = addMes(p.dueDate);
      if (!cli.pago_ate || ate > cli.pago_ate) await db.from("clientes").update({ pago_ate: ate }).eq("id", cli.id);
    }
  } catch (e) {
    console.error("webhook", e);
  }
  return new Response("ok");
});
