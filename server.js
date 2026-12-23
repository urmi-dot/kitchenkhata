import express from "express";
import { randomBytes } from "node:crypto";
import { createClient } from "@libsql/client";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const db = createClient({ url: process.env.TURSO_URL || "file:khata.db", authToken: process.env.TURSO_TOKEN });
await db.execute("CREATE TABLE IF NOT EXISTS kitchens (key TEXT PRIMARY KEY, data TEXT)");
await db.execute("CREATE TABLE IF NOT EXISTS links (token TEXT PRIMARY KEY, key TEXT, supplier TEXT)");

const id = (n = 6) => randomBytes(n).toString("hex");
const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
const inr = n => "₹" + Number(n).toLocaleString("en-IN", { maximumFractionDigits: 2 });
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const round = n => Math.round(n * 100) / 100;
const owed = b => round(b.total - b.paid);

async function load(key) {
  const r = await db.execute({ sql: "SELECT data FROM kitchens WHERE key=?", args: [key] });
  return r.rows[0] ? JSON.parse(r.rows[0].data) : null;
}
// One write at a time, so two requests can't overwrite each other.
let queue = Promise.resolve();
function change(key, fn) {
  const job = queue.then(async () => {
    const k = await load(key);
    if (!k) throw new Error("Kitchen not found");
    const out = await fn(k);
    await db.execute({ sql: "UPDATE kitchens SET data=? WHERE key=?", args: [JSON.stringify(k), key] });
    return out;
  });
  queue = job.catch(() => {});
  return job;
}

async function supplier(k, key, name) {
  let s = k.suppliers.find(s => s.name.toLowerCase() === name.trim().toLowerCase());
  if (!s) {
    s = { id: id(), name: name.trim(), upi: "", token: id(16) };
    k.suppliers.push(s);
    await db.execute({ sql: "INSERT INTO links VALUES (?,?,?)", args: [s.token, key, s.id] });
  }
  return s;
}
function pay(k, sid, amount) {
  let left = amount;
  const open = k.bills.filter(b => b.sid === sid && owed(b) > 0).sort((a, b) => a.due.localeCompare(b.due));
  for (const b of open) {
    const x = Math.min(left, owed(b));
    b.paid = round(b.paid + x);
    left = round(left - x);
  }
  return round(amount - left);
}
const dues = k => k.suppliers.map(s => {
  const open = k.bills.filter(b => b.sid === s.id && owed(b) > 0);
  return { supplier: s.name, s, owed: round(open.reduce((a, b) => a + owed(b), 0)),
    overdue: round(open.filter(b => b.due < today()).reduce((a, b) => a + owed(b), 0)),
    next_due: open.map(b => b.due).sort()[0] || null,
    disputed: open.filter(b => b.status === "disputed").length };
});

// ---------- MCP: Claude does the reading, these actions only store and fetch ----------
function mcp(key, base) {
  const server = new McpServer({ name: "kitchenkhata", version: "1.0.0" });
  const reply = o => ({ content: [{ type: "text", text: JSON.stringify(o) }] });
  const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
  const dashboard = `${base}/k/${key}`;

  server.tool("add_bill",
    "Save a supplier bill. Read any photo yourself first and ask the user about anything unreadable; never guess amounts. All money in INR.",
    { supplier: z.string().min(1), bill_date: date, due_date: date, total: z.number().positive(),
      bill_number: z.string().optional(), supplier_upi_id: z.string().optional(),
      items: z.array(z.object({ name: z.string(), qty: z.number(), unit: z.string(), rate: z.number() })).default([]) },
    async a => reply(await change(key, async k => {
      const s = await supplier(k, key, a.supplier);
      const dup = k.bills.find(b => b.sid === s.id && (a.bill_number ? b.number === a.bill_number : b.date === a.bill_date && b.total === a.total));
      if (dup) return { saved: false, reason: "This bill looks already saved", dashboard };
      const older = k.bills.filter(b => b.sid === s.id).sort((x, y) => y.date.localeCompare(x.date));
      const price_changes = a.items.flatMap(i => {
        const last = older.flatMap(b => b.items).find(o => o.name.toLowerCase() === i.name.toLowerCase() && o.unit.toLowerCase() === i.unit.toLowerCase());
        return last && last.rate > 0 && last.rate !== i.rate
          ? [{ item: i.name, before: last.rate, now: i.rate, percent: round((i.rate - last.rate) / last.rate * 100) }] : [];
      });
      if (a.supplier_upi_id) s.upi = a.supplier_upi_id;
      k.bills.push({ id: id(), sid: s.id, number: a.bill_number || "", date: a.bill_date, due: a.due_date, total: a.total, paid: 0, items: a.items, status: "unconfirmed", note: "" });
      const sum = a.items.reduce((t, i) => t + i.qty * i.rate, 0);
      return { saved: true, price_changes, check: a.items.length && Math.abs(sum - a.total) > 1 ? `Items add up to ${round(sum)}, bill total is ${a.total}. Could be tax or a misread.` : null, dashboard };
    })));

  server.tool("list_dues", "What the kitchen owes each supplier, with overdue and disputed counts.", {},
    async () => { const k = await load(key); return reply({ today: today(), dues: dues(k).map(({ s, ...d }) => d), dashboard }); });

  server.tool("record_payment", "Record a payment the user says they have ALREADY made. Moves no money. Applied to the oldest bills first.",
    { supplier: z.string(), amount: z.number().positive() },
    async a => reply(await change(key, k => {
      const s = k.suppliers.find(s => s.name.toLowerCase() === a.supplier.trim().toLowerCase());
      if (!s) return { error: "No such supplier", suppliers: k.suppliers.map(s => s.name) };
      const applied = pay(k, s.id, a.amount);
      return { applied, not_applied: round(a.amount - applied), dashboard };
    })));

  server.tool("supplier_link", "Private link a supplier opens to see their bills and confirm or dispute them.",
    { supplier: z.string() }, async a => {
      const s = (await load(key)).suppliers.find(s => s.name.toLowerCase() === a.supplier.trim().toLowerCase());
      return reply(s ? { link: `${base}/s/${s.token}` } : { error: "No such supplier" });
    });
  return server;
}

// ---------- Web ----------
const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "1mb" }), express.urlencoded({ extended: false }));
const base = req => `${req.protocol}://${req.get("host")}`;
const h = fn => (req, res) => fn(req, res).catch(e => { console.error(e); res.status(400).send("Could not do that. Go back and try again."); });

const page = (title, body) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<link href="https://fonts.googleapis.com/css2?family=Anek+Latin:wght@400;600;800&display=swap" rel="stylesheet">
<style>
body{margin:0;background:#eef2ee;color:#17251f;font:16px/1.5 'Anek Latin',sans-serif}
main{max-width:720px;margin:auto;padding:20px}
header{background:#a3231f;color:#fff;padding:18px 20px;border-bottom:6px double #f2c14e}
h1{margin:0;font-size:28px;font-weight:800}h2{margin:28px 0 4px}
.row{background:#fff;border-bottom:1px solid #9fb8d0;padding:12px}
.amt{float:right;font-weight:800;font-variant-numeric:tabular-nums}.bad{color:#a3231f;font-weight:600}
form{display:flex;flex-wrap:wrap;gap:8px;margin:8px 0}
input,button,.btn{font:inherit;padding:7px 10px;border:1px solid #6d857a;border-radius:3px;min-width:0}
button,.btn{background:#17251f;color:#fff;cursor:pointer;text-decoration:none}
code{display:block;overflow-wrap:anywhere;background:#fff;padding:10px}
</style><header><h1>${esc(title)}</h1></header><main>${body}</main></html>`;

app.get("/", (req, res) => res.send(page("KitchenKhata",
  `<h2>Know what you owe every supplier</h2><p>Send Claude a photo of a bill. It lands here, ready to check, pay and share with the supplier.</p>
  <form method="post" action="/new"><input name="name" placeholder="Kitchen name" required maxlength="60"><button>Create my khata</button></form>`)));

app.post("/new", h(async (req, res) => {
  const key = id(16);
  await db.execute({ sql: "INSERT INTO kitchens VALUES (?,?)", args: [key, JSON.stringify({ name: String(req.body.name).slice(0, 60), suppliers: [], bills: [] })] });
  res.redirect(`/k/${key}`);
}));

const billLine = b => `${esc(b.date)} ${b.number ? "bill " + esc(b.number) : ""} <span class="amt">${inr(owed(b))} due of ${inr(b.total)}</span><br>
<small>${b.items.map(i => `${esc(i.name)} ${i.qty} ${esc(i.unit)} at ${inr(i.rate)}`).join(", ")}</small>`;

app.get("/k/:key", h(async (req, res) => {
  const { key } = req.params, k = await load(key);
  if (!k) return res.status(404).send("Not found");
  const d = dues(k);
  res.send(page(k.name, `<h2>You owe ${inr(d.reduce((a, x) => a + x.owed, 0))}</h2>
  <p class="bad">${inr(d.reduce((a, x) => a + x.overdue, 0))} is overdue</p>
  ${k.bills.length ? "" : "<p>No bills yet. Connect Claude below, then send it a photo of a bill.</p>"}
  ${d.sort((a, b) => (a.next_due || "9").localeCompare(b.next_due || "9")).map(x => `<h2>${esc(x.supplier)} <span class="amt">${inr(x.owed)}</span></h2>
    <p><a href="/s/${x.s.token}">Supplier’s view (copy this link to share)</a></p>
    <form method="post" action="/k/${key}/supplier/${x.s.id}"><input name="upi" value="${esc(x.s.upi)}" placeholder="Supplier UPI ID"><button>Save UPI ID</button></form>
    ${x.s.upi && x.owed > 0 ? `<a class="btn" href="upi://pay?pa=${encodeURIComponent(x.s.upi)}&pn=${encodeURIComponent(x.supplier)}&am=${x.owed}&cu=INR">Pay in UPI app (phone)</a>` : ""}
    <form method="post" action="/k/${key}/pay/${x.s.id}"><input name="amount" type="number" step="0.01" min="0.01" placeholder="Amount paid" required><button>Record payment</button></form>
    ${k.bills.filter(b => b.sid === x.s.id).map(b => `<div class="row">${billLine(b)}
      <div class="${b.status === "disputed" ? "bad" : ""}">${b.status}${b.note ? ": " + esc(b.note) : ""}${b.due < today() && owed(b) > 0 ? ", overdue" : ""}</div>
      <form method="post" action="/k/${key}/bill/${b.id}"><input name="total" type="number" step="0.01" min="${b.paid || 0.01}" value="${b.total}" aria-label="Total"><input name="due" type="date" value="${esc(b.due)}" aria-label="Due date"><button>Save changes</button><button name="remove" value="1">Delete bill</button></form></div>`).join("")}`).join("")}
  <h2>Connect Claude</h2><p>In Claude, add a custom connector with this address. Keep it private.</p><code>${base(req)}/mcp/${key}</code>`));
}));

app.post("/k/:key/supplier/:sid", h(async (req, res) => {
  await change(req.params.key, k => { k.suppliers.find(s => s.id === req.params.sid).upi = String(req.body.upi).trim().slice(0, 80); });
  res.redirect(`/k/${req.params.key}`);
}));
app.post("/k/:key/pay/:sid", h(async (req, res) => {
  const amount = Number(req.body.amount);
  if (!(amount > 0)) throw new Error("bad amount");
  await change(req.params.key, k => pay(k, req.params.sid, amount));
  res.redirect(`/k/${req.params.key}`);
}));
app.post("/k/:key/bill/:bid", h(async (req, res) => {
  await change(req.params.key, k => {
    const b = k.bills.find(b => b.id === req.params.bid);
    if (req.body.remove) { k.bills = k.bills.filter(x => x !== b); return; }
    const total = Number(req.body.total);
    if (!(total > 0 && total >= b.paid) || !/^\d{4}-\d{2}-\d{2}$/.test(req.body.due)) throw new Error("bad edit");
    if (total !== b.total) { b.status = "unconfirmed"; b.note = ""; }
    b.total = total; b.due = req.body.due;
  });
  res.redirect(`/k/${req.params.key}`);
}));

const byToken = async t => (await db.execute({ sql: "SELECT * FROM links WHERE token=?", args: [t] })).rows[0];
app.get("/s/:token", h(async (req, res) => {
  const l = await byToken(req.params.token);
  if (!l) return res.status(404).send("Not found");
  const k = await load(l.key), bills = k.bills.filter(b => b.sid === l.supplier);
  res.send(page(`Your account with ${k.name}`, `<h2>Balance ${inr(bills.reduce((a, b) => a + owed(b), 0))}</h2>
  ${bills.map(b => `<div class="row">${billLine(b)}<div>${b.status}${b.note ? ": " + esc(b.note) : ""}</div>
  <form method="post" action="/s/${req.params.token}/${b.id}"><button name="status" value="confirmed">Confirm</button><input name="note" placeholder="What is wrong?" maxlength="200"><button name="status" value="disputed">Dispute</button></form></div>`).join("")}`));
}));
app.post("/s/:token/:bid", h(async (req, res) => {
  const l = await byToken(req.params.token);
  await change(l.key, k => {
    const b = k.bills.find(b => b.id === req.params.bid && b.sid === l.supplier);
    b.status = req.body.status === "disputed" ? "disputed" : "confirmed";
    b.note = b.status === "disputed" ? String(req.body.note).slice(0, 200) : "";
  });
  res.redirect(`/s/${req.params.token}`);
}));

app.post("/mcp/:key", h(async (req, res) => {
  if (!(await load(req.params.key))) return res.status(404).end();
  const server = mcp(req.params.key, base(req));
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}));
app.all("/mcp/:key", (req, res) => res.status(405).end());

app.listen(process.env.PORT || 3000, () => console.log("KitchenKhata running"));
