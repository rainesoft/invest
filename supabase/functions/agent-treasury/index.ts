import { createClient } from "npm:@supabase/supabase-js@2.108.2";
import { insertAuditLog } from "../../../packages/core/audit.ts";
import { isCronRequest, isServiceRoleRequest, safeEqual, unauthorized } from "../_shared/auth.ts";

/**
 * ╔══════════════════════════════════════════════════════════════════════════╗
 * ║                      AGENT TREASURY & SOLVENCY DESK                      ║
 * ║  Unified hub for Solvency Snapshots, Broker Equity Sync, PAMM Transfers  ║
 * ║  and Deposit Clearance Operations.                                       ║
 * ╚══════════════════════════════════════════════════════════════════════════╝
 */

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

Deno.serve(async (req) => {
  try {
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      return new Response(JSON.stringify({ error: "Missing Supabase credentials" }), { status: 500 });
    }

    // No default admin secret: an unset ADMIN_SECRET_KEY never matches.
    const isAuthorized =
      isServiceRoleRequest(req) ||
      isCronRequest(req) ||
      safeEqual(req.headers.get("x-admin-secret"), Deno.env.get("ADMIN_SECRET_KEY"));

    if (!isAuthorized) {
      return unauthorized();
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

    let body: any = {};
    if (req.method === "POST") {
      try {
        const text = await req.text();
        if (text && text.trim().length > 0) {
          body = JSON.parse(text);
        }
      } catch (_) {}
    }

    const action = body?.action || "SNAPSHOT";

    // ─────────────────────────────────────────────────────────────
    // ACTION 1: CLEAR_DEPOSIT (Admin Clearance & Wallet Credit)
    // ─────────────────────────────────────────────────────────────
    if (action === "CLEAR_DEPOSIT") {
      const depositId = body?.deposit_id;
      if (!depositId) {
        return new Response(JSON.stringify({ error: "Missing deposit_id" }), { status: 400 });
      }

      // Status check, wallet credit and ledger entry happen atomically in SQL.
      const { data: cleared, error: clearError } = await supabase.rpc("clear_deposit", {
        p_request_id: depositId,
        p_actor_id: typeof body?.actor_id === "string" ? body.actor_id : null,
      });

      if (clearError || !cleared) {
        return new Response(
          JSON.stringify({ error: "Deposit not found or not in PENDING_CLEARANCE status" }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }

      const request = cleared as { user_id: string; amount: number; currency: string };
      const amount = Number(request.amount);

      // Broker-side PAMM transfer is not automated yet: record it as pending manual action
      // instead of logging a fabricated SUCCESS transfer id.
      await insertAuditLog(supabase, {
        action: "EXNESS_INTERNAL_TRANSFER_PENDING",
        actor_type: "SYSTEM",
        entity_type: "users",
        entity_id: request.user_id,
        payload_json: {
          amount,
          currency: request.currency,
          deposit_id: depositId,
          status: "MANUAL_ACTION_REQUIRED",
        },
      });

      // Record Admin Deposit Clearance in Audit Log
      await insertAuditLog(supabase, {
        action: "MANUAL_DEPOSIT_CLEARANCE",
        actor_type: "ADMIN",
        entity_type: "deposit_requests",
        entity_id: depositId,
        payload_json: {
          amount,
          old_status: "PENDING_CLEARANCE",
          new_status: "CLEARED",
        },
      });

      return new Response(
        JSON.stringify({
          success: true,
          message: "Deposit cleared; broker transfer pending manual action",
          deposit_id: depositId,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // ─────────────────────────────────────────────────────────────
    // ACTION 2: INTERNAL_TRANSFER (PAMM Sub-Account Transfer)
    // ─────────────────────────────────────────────────────────────
    if (action === "INTERNAL_TRANSFER") {
      const { amount, user_id, reference } = body;
      if (!amount || !user_id || !reference) {
        return new Response(
          JSON.stringify({ error: "Missing required fields: amount, user_id, or reference" }),
          { status: 400 }
        );
      }

      // No broker API integration exists yet: record the request for manual execution
      // rather than reporting a fabricated successful transfer.
      console.log(`[Agent Treasury] Internal transfer of $${amount} for user ${user_id} queued for manual execution`);

      await insertAuditLog(supabase, {
        action: "EXNESS_INTERNAL_TRANSFER_PENDING",
        actor_type: "SYSTEM",
        entity_type: "users",
        entity_id: user_id,
        payload_json: {
          amount,
          reference,
          status: "MANUAL_ACTION_REQUIRED",
        },
      });

      return new Response(
        JSON.stringify({
          status: "pending",
          message: "Internal transfer recorded; broker execution is manual",
        }),
        { status: 202, headers: { "Content-Type": "application/json" } }
      );
    }

    // ─────────────────────────────────────────────────────────────
    // ACTION 3: SYNC_BALANCE (Broker Equity Update in Treasury)
    // ─────────────────────────────────────────────────────────────
    if (action === "SYNC_BALANCE") {
      const currentEquity = Number(body?.equity);
      if (!Number.isFinite(currentEquity) || currentEquity < 0) {
        return new Response(JSON.stringify({ error: "equity must be a non-negative number" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }

      const { error: updateError } = await supabase
        .from("treasury_accounts")
        .update({ balance: currentEquity, last_synced_at: new Date().toISOString() })
        .eq("account_name", "Exness Master Trading");

      if (updateError) {
        throw new Error(`Failed to update Exness balance in treasury: ${updateError.message}`);
      }

      return new Response(
        JSON.stringify({
          status: "success",
          message: "Exness treasury synced",
          equity: currentEquity,
        }),
        { headers: { "Content-Type": "application/json" } }
      );
    }

    // ─────────────────────────────────────────────────────────────
    // ACTION 4: SNAPSHOT (Solvency Calculation & Metric Persistence)
    // ─────────────────────────────────────────────────────────────
    // 1. Fetch Liability & Assets via RPC
    const { data: liabilityData, error: liabilityError } = await supabase.rpc("get_total_customer_liability");
    const { data: bankData, error: bankError } = await supabase.rpc("get_total_assets", { asset_type: "BANK" });
    const { data: brokerData, error: brokerError } = await supabase.rpc("get_total_assets", { asset_type: "BROKER" });

    if (liabilityError || bankError || brokerError) {
      throw new Error("Failed to fetch treasury aggregates from RPC");
    }

    const liability = Number(liabilityData || 0);
    const bankTotal = Number(bankData || 0);
    const exnessTotal = Number(brokerData || 0);

    const totalAssets = bankTotal + exnessTotal;
    const solvencyRatio = liability > 0 ? totalAssets / liability : 1.0;

    // 2. Insert Snapshot
    const { error: insertError } = await supabase.from("treasury_snapshots").insert({
      total_customer_liability: liability,
      bank_total: bankTotal,
      exness_master_total: exnessTotal,
      total_assets: totalAssets,
      solvency_ratio: solvencyRatio,
      notes: body?.notes || "Automated Periodic Treasury Snapshot",
    });

    if (insertError) {
      throw new Error(`Failed to insert snapshot: ${insertError.message}`);
    }

    // 3. Update Treasury Health Flag for Execution Engine
    const isSolvent = solvencyRatio >= 1.0;
    const { error: settingsError } = await supabase.from("system_settings").upsert(
      {
        key: "treasury_status",
        value: {
          is_solvent: isSolvent,
          solvency_ratio: solvencyRatio,
          free_margin: exnessTotal,
          updated_at: new Date().toISOString(),
        },
      },
      { onConflict: "key" }
    );

    if (settingsError) {
      throw new Error(`Failed to update treasury health flag: ${settingsError.message}`);
    }

    return new Response(
      JSON.stringify({
        status: "success",
        action: "SNAPSHOT",
        solvency_ratio: solvencyRatio,
        is_solvent: isSolvent,
        assets: totalAssets,
        liability: liability,
      }),
      { headers: { "Content-Type": "application/json" } }
    );
  } catch (error: any) {
    console.error("[Agent Treasury] Exception:", error);
    return new Response(JSON.stringify({ error: "Treasury operation failed" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});
