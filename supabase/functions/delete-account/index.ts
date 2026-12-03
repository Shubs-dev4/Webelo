import { createClient } from "npm:@supabase/supabase-js@2";
import { createGatewayZip } from "../_shared/storefront-gateway.ts";

const supabaseUrl = Deno.env.get("SUPABASE_URL");
const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const stripeSecretKey = Deno.env.get("STRIPE_SECRET_KEY");
const netlifyToken = Deno.env.get("NETLIFY_ACCESS_TOKEN");
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

class DeletionError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function respond(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function issuedAt(token: string) {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const claims = JSON.parse(atob(payload.padEnd(Math.ceil(payload.length / 4) * 4, "=")));
    return typeof claims.iat === "number" ? claims.iat : null;
  } catch {
    return null;
  }
}

async function stripeDelete(path: string) {
  const response = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${stripeSecretKey}` },
  });
  const result = await response.json().catch(() => null);
  if (response.ok || response.status === 404 || result?.error?.code === "resource_missing") return;
  console.error("Stripe account cleanup failed:", response.status, result?.error?.code);
  throw new DeletionError(502, "Could not cancel billing. Your account is still active; please retry or contact support.");
}

async function netlifyRequest(path: string, init: RequestInit) {
  const response = await fetch(`https://api.netlify.com/api/v1${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${netlifyToken}`, ...init.headers },
  });
  const body = await response.text();
  if (response.ok || (init.method === "DELETE" && response.status === 404)) return body ? JSON.parse(body) : null;
  console.error("Netlify account cleanup failed:", response.status);
  throw new DeletionError(502, "Could not remove all published sites. Your account is still active; please retry or contact support.");
}

async function readAllRoutes(db: ReturnType<typeof createClient>, ownerId: string) {
  const routes: { store_slug: string; netlify_url: string }[] = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await db
      .from("project_deployments")
      .select("store_slug,netlify_url")
      .neq("owner", ownerId)
      .neq("deploy_state", "failed")
      .order("store_slug")
      .range(offset, offset + 999);
    if (error) {
      console.error("Could not load remaining storefront routes:", error);
      throw new DeletionError(500, "Could not finish removing published sites. Your account is still active; please retry.");
    }
    routes.push(...(data ?? []));
    if ((data ?? []).length < 1000) break;
  }
  return routes;
}

async function listStorageFiles(
  db: ReturnType<typeof createClient>,
  prefix: string,
): Promise<string[]> {
  const files: string[] = [];
  const folders: string[] = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await db.storage.from("digital-products").list(prefix, { limit: 1000, offset });
    if (error) {
      console.error("Could not list account-owned digital files:", error);
      throw new DeletionError(500, "Could not erase all account files. Your account is still active; please retry.");
    }
    for (const entry of data ?? []) {
      if (!entry.name || entry.name === "." || entry.name === ".." || entry.name.includes("/")) {
        throw new DeletionError(500, "Could not safely erase account files. Your account is still active.");
      }
      const path = `${prefix}/${entry.name}`;
      if (entry.id === null) folders.push(path);
      else files.push(path);
    }
    if ((data ?? []).length < 1000) break;
  }
  for (const folder of folders) {
    const nestedFiles = await listStorageFiles(db, folder);
    for (const file of nestedFiles) files.push(file);
  }
  return files;
}

async function removeAccountFiles(db: ReturnType<typeof createClient>, files: string[]) {
  for (let offset = 0; offset < files.length; offset += 100) {
    const { error } = await db.storage.from("digital-products").remove(files.slice(offset, offset + 100));
    if (error) {
      console.error("Could not remove account-owned digital files:", error);
      throw new DeletionError(500, "Could not erase all account files. Your account is still active; please retry.");
    }
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") return respond(405, { error: "Method not allowed." });
  if (!supabaseUrl || !anonKey || !serviceRoleKey) {
    console.error("Account deletion is missing Supabase server configuration.");
    return respond(503, { error: "Account deletion is not configured yet." });
  }

  const token = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  if (!token || token.length > 8192) return respond(401, { error: "Please sign in again before deleting your account." });
  const issued = issuedAt(token);
  const now = Math.floor(Date.now() / 1000);
  if (issued === null || issued > now + 30 || now - issued > 10 * 60) {
    return respond(401, { error: "Please confirm your password again before deleting your account." });
  }

  const auth = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false },
  });
  const { data: authData, error: authError } = await auth.auth.getUser(token);
  if (authError || !authData.user) return respond(401, { error: "Your session expired. Please sign in again." });

  let input: { confirmation?: unknown };
  try {
    const raw = await req.text();
    if (raw.length > 2000) return respond(413, { error: "Request is too large." });
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return respond(400, { error: "Invalid request." });
    input = parsed as { confirmation?: unknown };
  } catch {
    return respond(400, { error: "Invalid request." });
  }
  if (input.confirmation !== "DELETE") return respond(400, { error: "Account deletion was not confirmed." });

  const db = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } });
  const ownerId = authData.user.id;
  let gatewayClaimed = false;
  try {
    const { data: subscription, error: subscriptionError } = await db
      .from("subscriptions")
      .select("stripe_customer_id,stripe_subscription_id")
      .eq("owner", ownerId)
      .maybeSingle();
    if (subscriptionError) {
      console.error("Could not read the account subscription:", subscriptionError);
      throw new DeletionError(500, "Could not check billing. Your account is still active; please retry.");
    }

    const deployments: { netlify_site_id: string }[] = [];
    for (let offset = 0; ; offset += 1000) {
      const { data, error } = await db
        .from("project_deployments")
        .select("netlify_site_id")
        .eq("owner", ownerId)
        .range(offset, offset + 999);
      if (error) {
        console.error("Could not read account publishing records:", error);
        throw new DeletionError(500, "Could not check published sites. Your account is still active; please retry.");
      }
      deployments.push(...(data ?? []));
      if ((data ?? []).length < 1000) break;
    }
    const siteIds = new Set<string>();
    for (const deployment of deployments) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(deployment.netlify_site_id)) {
        throw new DeletionError(500, "A published-site record is invalid. Your account is still active; please contact support.");
      }
      siteIds.add(deployment.netlify_site_id);
    }
    if (subscription?.stripe_subscription_id && !/^sub_[A-Za-z0-9_]+$/.test(subscription.stripe_subscription_id)) {
      throw new DeletionError(500, "The billing record is invalid. Your account is still active; please contact support.");
    }
    if (subscription?.stripe_customer_id && !/^cus_[A-Za-z0-9_]+$/.test(subscription.stripe_customer_id)) {
      throw new DeletionError(500, "The billing record is invalid. Your account is still active; please contact support.");
    }

    if ((subscription?.stripe_customer_id || subscription?.stripe_subscription_id) && !stripeSecretKey) {
      throw new DeletionError(503, "Billing cleanup is not configured. Your account is still active; please contact support.");
    }
    if (deployments.length && !netlifyToken) {
      throw new DeletionError(503, "Published-site cleanup is not configured. Your account is still active; please contact support.");
    }

    let gateway: { netlify_site_id: string | null; status: string } | null = null;
    let gatewayZip: Uint8Array | null = null;
    if (deployments.length) {
      const { data, error } = await db
        .from("storefront_gateway")
        .select("netlify_site_id,status")
        .eq("id", true)
        .maybeSingle();
      if (error) {
        console.error("Could not read the shared storefront gateway:", error);
        throw new DeletionError(500, "Could not check published sites. Your account is still active; please retry.");
      }
      gateway = data;
      if (gateway?.netlify_site_id) {
        if (gateway.status !== "ready") {
          throw new DeletionError(409, "The shared storefront is being updated. Please retry account deletion in a minute.");
        }
        const { data: claimed, error: claimError } = await db.rpc("claim_storefront_gateway_update");
        if (claimError) {
          console.error("Could not reserve the storefront gateway:", claimError);
          throw new DeletionError(500, "Could not safely remove published sites. Your account is still active; please retry.");
        }
        if (claimed !== true) {
          throw new DeletionError(409, "The shared storefront is being updated. Please retry account deletion in a minute.");
        }
        gatewayClaimed = true;
        const { data: quota, error: quotaError } = await db.rpc("consume_netlify_publish_slot", { p_count: 1 });
        if (quotaError || quota !== "allowed") {
          if (quotaError) console.error("Could not reserve Netlify route-update capacity:", quotaError);
          const { error: releaseError } = await db.from("storefront_gateway").update({
            status: "ready",
            updated_at: new Date().toISOString(),
          }).eq("id", true).eq("status", "updating");
          if (releaseError) console.error("Could not release the reserved storefront gateway:", releaseError);
          if (!releaseError) gatewayClaimed = false;
          if (quota === "minute_limit" || quota === "daily_limit") {
            throw new DeletionError(429, "Netlify is at its publishing limit. Please retry account deletion later.");
          }
          throw new DeletionError(500, "Could not safely remove published sites. Your account is still active; please retry.");
        }
        gatewayZip = createGatewayZip(await readAllRoutes(db, ownerId));
      }
    }
    const accountFiles = await listStorageFiles(db, ownerId);

    if (subscription?.stripe_subscription_id) {
      await stripeDelete(`subscriptions/${encodeURIComponent(subscription.stripe_subscription_id)}`);
    }
    if (subscription?.stripe_customer_id) {
      await stripeDelete(`customers/${encodeURIComponent(subscription.stripe_customer_id)}`);
    }

    for (const siteId of siteIds) {
      await netlifyRequest(`/sites/${encodeURIComponent(siteId)}`, { method: "DELETE" });
    }

    if (gatewayClaimed && gateway?.netlify_site_id) {
      if (!gatewayZip) throw new DeletionError(500, "Could not safely remove published sites. Your account is still active; please retry.");
      const deployment = await netlifyRequest(`/sites/${encodeURIComponent(gateway.netlify_site_id)}/deploys`, {
        method: "POST",
        headers: { "Content-Type": "application/zip" },
        body: gatewayZip,
      });
      if (!deployment || typeof deployment.id !== "string") {
        throw new DeletionError(502, "Could not remove the published-site routes. Your account is still active; please retry.");
      }
      const { error: releaseError } = await db.from("storefront_gateway").update({
        status: "ready",
        updated_at: new Date().toISOString(),
      }).eq("id", true).eq("status", "updating");
      if (releaseError) {
        console.error("Could not release the storefront gateway after cleanup:", releaseError);
        throw new DeletionError(500, "Published sites were removed, but the shared storefront is still locked. Please contact support.");
      }
      gatewayClaimed = false;
    }

    const { error: grantsError } = await db.from("digital_download_grants").delete().eq("owner", ownerId);
    if (grantsError) {
      console.error("Could not remove account download grants:", grantsError);
      throw new DeletionError(500, "Could not erase all account data. Your account is still active; please retry.");
    }
    const { error: legacyGrantsError } = await db.from("digital_download_grants").delete().like("storage_path", `${ownerId}/%`);
    if (legacyGrantsError) {
      console.error("Could not remove legacy account download grants:", legacyGrantsError);
      throw new DeletionError(500, "Could not erase all account data. Your account is still active; please retry.");
    }
    await removeAccountFiles(db, accountFiles);

    const { error: deletionError } = await db.auth.admin.deleteUser(ownerId);
    if (deletionError) {
      console.error("Supabase could not delete the account:", deletionError);
      throw new DeletionError(500, "External cleanup finished, but the account record could not be deleted. Please retry or contact support.");
    }
    return respond(200, { ok: true });
  } catch (error) {
    if (gatewayClaimed) {
      const { error: releaseError } = await db.from("storefront_gateway").update({
        status: "ready",
        updated_at: new Date().toISOString(),
      }).eq("id", true).eq("status", "updating");
      if (releaseError) console.error("Could not release the storefront gateway after account cleanup failed:", releaseError);
    }
    if (error instanceof DeletionError) return respond(error.status, { error: error.message });
    console.error("Account deletion failed:", error);
    return respond(500, { error: "Could not finish deleting your account. Your account is still active; please retry or contact support." });
  }
});
