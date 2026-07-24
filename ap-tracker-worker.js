/**
 * Swisset AP Invoice Pipeline Tracker — shared API
 *
 * Backed by a single Workers KV namespace (binding: AP_TRACKER_KV).
 * Two keys hold everything:
 *   ap_invoices   -> JSON array of invoice records
 *   ap_audit_log  -> JSON array of audit log entries (newest first)
 *
 * This is a proof-of-concept trial, not a production system, so a couple
 * of deliberate simplifications:
 *   - No real authentication. Anyone with the Worker URL can read/write.
 *     Fine for a low-stakes internal trial with fake data; not fine for
 *     anything sensitive later.
 *   - Naive read-modify-write on each KV key. If two people save at the
 *     literal same instant, one write could clobber the other. With three
 *     people making occasional manual edits, that's a rare and low-cost
 *     failure mode (re-do the change), not one worth real conflict
 *     resolution for a trial.
 *
 * Routes:
 *   GET    /api/state                    -> { invoices, auditLog }
 *   POST   /api/invoices                 -> create a new invoice
 *   POST   /api/invoices/:id/transition  -> move an invoice to a new stage
 *   DELETE /api/invoices/:id             -> remove an invoice (cleanup during testing)
 */

const INVOICES_KEY = "ap_invoices";
const AUDIT_KEY = "ap_audit_log";

function corsHeaders(env) {
  return {
    "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

function json(data, status, env) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(env) },
  });
}

function nowISO() {
  return new Date().toISOString();
}

async function loadState(env) {
  const [invoicesRaw, auditRaw] = await Promise.all([
    env.AP_TRACKER_KV.get(INVOICES_KEY),
    env.AP_TRACKER_KV.get(AUDIT_KEY),
  ]);
  return {
    invoices: invoicesRaw ? JSON.parse(invoicesRaw) : [],
    auditLog: auditRaw ? JSON.parse(auditRaw) : [],
  };
}

async function saveState(env, state) {
  await Promise.all([
    env.AP_TRACKER_KV.put(INVOICES_KEY, JSON.stringify(state.invoices)),
    env.AP_TRACKER_KV.put(AUDIT_KEY, JSON.stringify(state.auditLog)),
  ]);
}

function logEntry({ invoiceId, vendor, actor, action, fromStage, toStage, note }) {
  return {
    id: crypto.randomUUID(),
    invoiceId,
    vendor: vendor || "",
    actor: actor || "(unspecified)",
    action,
    fromStage: fromStage || null,
    toStage: toStage || null,
    note: note || "",
    timestamp: nowISO(),
  };
}

const VALID_STAGES = new Set([
  "parts_received",
  "invoice_received",
  "ready_to_post",
  "pending_review",
  "approved",
  "denied",
  "paid",
]);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const headers = corsHeaders(env);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers });
    }

    try {
      // GET /api/state
      if (request.method === "GET" && url.pathname === "/api/state") {
        return json(await loadState(env), 200, env);
      }

      // POST /api/invoices — create
      if (request.method === "POST" && url.pathname === "/api/invoices") {
        const body = await request.json();
        const state = await loadState(env);

        const startStage = body.stage === "invoice_received" ? "invoice_received" : "parts_received";
        const record = {
          id: crypto.randomUUID(),
          vendor: (body.vendor || "").trim(),
          poNumber: (body.poNumber || "").trim(),
          invoiceNumber: (body.invoiceNumber || "").trim(),
          description: (body.description || "").trim(),
          amount: Number(body.amount) || 0,
          currency: body.currency || "USD",
          stage: startStage,
          dueDate: body.dueDate || null,
          deniedReason: null,
          createdAt: nowISO(),
          updatedAt: nowISO(),
        };

        state.invoices.push(record);
        state.auditLog.unshift(logEntry({
          invoiceId: record.id,
          vendor: record.vendor,
          actor: body.actor,
          action: "created",
          toStage: record.stage,
          note: body.note || "",
        }));

        await saveState(env, state);
        return json(state, 201, env);
      }

      // POST /api/invoices/:id/transition — move to a new stage
      const transitionMatch = url.pathname.match(/^\/api\/invoices\/([^/]+)\/transition$/);
      if (request.method === "POST" && transitionMatch) {
        const id = transitionMatch[1];
        const body = await request.json();

        if (!VALID_STAGES.has(body.toStage)) {
          return json({ error: `Invalid stage: ${body.toStage}` }, 400, env);
        }

        const state = await loadState(env);
        const record = state.invoices.find((inv) => inv.id === id);
        if (!record) return json({ error: "Invoice not found" }, 404, env);

        const fromStage = record.stage;
        record.stage = body.toStage;
        record.updatedAt = nowISO();
        record.deniedReason = body.toStage === "denied" ? (body.note || "") : null;

        state.auditLog.unshift(logEntry({
          invoiceId: id,
          vendor: record.vendor,
          actor: body.actor,
          action: "stage_change",
          fromStage,
          toStage: body.toStage,
          note: body.note || "",
        }));

        await saveState(env, state);
        return json(state, 200, env);
      }

      // DELETE /api/invoices/:id — remove (cleanup during testing)
      const deleteMatch = url.pathname.match(/^\/api\/invoices\/([^/]+)$/);
      if (request.method === "DELETE" && deleteMatch) {
        const id = deleteMatch[1];
        let body = {};
        try { body = await request.json(); } catch (_) { /* no body sent, that's fine */ }

        const state = await loadState(env);
        const record = state.invoices.find((inv) => inv.id === id);
        state.invoices = state.invoices.filter((inv) => inv.id !== id);

        if (record) {
          state.auditLog.unshift(logEntry({
            invoiceId: id,
            vendor: record.vendor,
            actor: body.actor,
            action: "removed",
            fromStage: record.stage,
          }));
        }

        await saveState(env, state);
        return json(state, 200, env);
      }

      return json({ error: "Not found" }, 404, env);
    } catch (err) {
      return json({ error: String(err?.message || err) }, 500, env);
    }
  },
};
