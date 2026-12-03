import { createClient } from "npm:@supabase/supabase-js@2";

const supabaseUrl = Deno.env.get("SUPABASE_URL");
const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const encoder = new TextEncoder();

function hex(bytes: ArrayBuffer) {
  return [...new Uint8Array(bytes)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

function response(status: number, message: string) {
  return new Response(message, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "text/plain; charset=utf-8",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

Deno.serve(async (req) => {
  if (req.method !== "GET") return response(405, "Method not allowed.");
  if (!supabaseUrl || !serviceRoleKey) {
    console.error("Digital download delivery is missing server configuration.");
    return response(500, "Download service is not configured.");
  }

  const token = new URL(req.url).searchParams.get("token") ?? "";
  if (!/^[0-9a-f]{64}$/i.test(token)) return response(404, "This download link is invalid or expired.");
  const tokenHash = hex(await crypto.subtle.digest("SHA-256", encoder.encode(token.toLowerCase())));
  const db = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } });
  const { data, error } = await db.rpc("redeem_digital_download", { p_token_hash: tokenHash });
  if (error) {
    console.error("Could not redeem the digital download grant:", error);
    return response(500, "Could not prepare this download. Please try the link again.");
  }

  const grant = Array.isArray(data) ? data[0] : data;
  if (!grant) return response(404, "This download link is invalid or expired.");
  const { data: signed, error: signedError } = await db.storage.from("digital-products")
    .createSignedUrl(grant.storage_path, 60, { download: grant.file_name });
  if (signedError || !signed?.signedUrl) {
    console.error("Could not create a temporary digital download URL:", signedError);
    return response(503, "This file is temporarily unavailable. Please try the link again.");
  }

  const destination = new URL(signed.signedUrl, supabaseUrl);
  if (destination.origin !== new URL(supabaseUrl).origin) {
    console.error("The storage service returned an unexpected download URL.");
    return response(500, "Could not prepare this download.");
  }
  return new Response(null, {
    status: 303,
    headers: {
      Location: destination.href,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
});
