import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "npm:@supabase/supabase-js@2.108.2";
import { insertAuditLog } from "../../../packages/core/audit.ts";
import { withSolvencyVerdict } from "../../../packages/core/treasury.ts";
import { safeEqual } from "../../../packages/core/auth.ts";

/**
 * ╔══════════════════════════════════════════════════════════════════════════╗
 * ║                      AGENT TREASURY & SOLVENCY DESK                      ║
 * ║  Unified hub for Solvency Snapshots, Broker Equity Sync                  ║
 * ║  and Deposit Clearance Operations.                                       ║
 * ╚══════════════════════════════════════════════════════════════════════════╝
 */

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const CRON_SECRET = Deno.env.get("CRON_SECRET") ?? "";
const ADMIN_SECRET = Deno.env.get("ADMIN_SECRET_KEY") ?? "";

serve(async (req) => {
  try {
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      return new Response(JSON.stringify({ error: "Missing Supabase credentials" }), { status: 500 });
    }

    const authHeader = req.headers.get("Authorization");
    const cronSecretHeader = req.headers.get("x-cron-secret");
    const adminSecretHeader = req.headers.get("x-admin-secret");

    const isAuthorized =
      (await safeEqual(authHeader, `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`)) ||
      Boolean(cronSecretHeader && CRON_SECRET && await safeEqual(cronSecretHeader, CRON_SECRET)) ||
      Boolean(adminSecretHeader && ADMIN_SECRET && await safeEqual(adminSecretHeader, ADMIN_SECRET));

    if (!isAuthorized) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { db: { schema: 'invest' } });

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

      // 1. Clear the deposit. The database does it in one transaction: wallet
      //    balance, principal, ledger and deposit status.
      const { data: cleared, error: clearError } = await supabase.rpc("clear_deposit", { p_deposit_id: depositId });

      if (clearError) {
        console.error(`[Agent Treasury] Could not clear deposit ${depositId}: ${clearError.message}`);
        // P0002: no such deposit. P0001: clear_deposit refused it and the message says why.
        const status = clearError.code === "P0002" ? 404 : clearError.code === "P0001" ? 400 : 500;
        return new Response(
          JSON.stringify({ error: status === 500 ? "Failed to clear deposit" : clearError.message }),
          { status, headers: { "Content-Type": "application/json" } }
        );
      }

      const amount = Number(cleared.amount);

      // 2. Record Admin Deposit Clearance in Audit Log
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
          // No money moves here: an admin sends it from Paystack to the broker by hand.
          message: "Deposit cleared",
          deposit_id: depositId,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // ─────────────────────────────────────────────────────────────
    // ACTION 2: SYNC_BALANCE (Broker Equity Update in Treasury)
    // ─────────────────────────────────────────────────────────────
    if (action === "SYNC_BALANCE") {
      // Reject missing or invalid equity: writing 0/NaN would look like insolvency
      // and start forced de-leveraging of open positions.
      const currentEquity = Number(body?.equity);
      if (!Number.isFinite(currentEquity) || currentEquity <= 0) {
        return new Response(JSON.stringify({ error: "equity must be a finite number greater than 0" }), { status: 400, headers: { "Content-Type": "application/json" } });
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
    // ACTION 3: SNAPSHOT (Solvency Calculation & Metric Persistence)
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
    // Only the verdict changes: the broker margin fields come from the heartbeats.
    const isSolvent = solvencyRatio >= 1.0;
    const { data: currentStatus } = await supabase
      .from("system_settings")
      .select("value")
      .eq("key", "treasury_status")
      .maybeSingle();
    const { error: settingsError } = await supabase.from("system_settings").upsert(
      {
        key: "treasury_status",
        value: withSolvencyVerdict(
          currentStatus?.value,
          { is_solvent: isSolvent, solvency_ratio: solvencyRatio },
          new Date().toISOString(),
        ),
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
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});
