import { createClient } from "npm:@supabase/supabase-js@2";

const supabaseUrl = Deno.env.get("SUPABASE_URL");
const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const grantSecret = Deno.env.get("DIGITAL_PURCHASE_GRANT_SECRET");
const resendApiKey = Deno.env.get("RESEND_API_KEY");
const fromEmail = Deno.env.get("DIGITAL_DOWNLOAD_FROM_EMAIL");
const encoder = new TextEncoder();
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const maxFileSize = 8 * 1024 * 1024;
const grantLifetimeMs = 7 * 24 * 60 * 60 * 1000;

function hex(bytes: ArrayBuffer) {
  return [...new Uint8Array(bytes)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

function json(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function safeFileName(value: unknown) {
  const name = typeof value === "string" ? value : "download";
  return (name.split(/[\\/]/).pop() || "download").replace(/[^\w.-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "").slice(0, 180) || "download";
}

function escapeHtml(value: string) {
  const entities: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;",
  };
  return value.replace(/[&<>"']/g, (char) => entities[char] || char);
}

async function hash(value: string) {
  return hex(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}

async function tokenForSession(sessionId: string, projectId: string, productId: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(grantSecret!),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(await crypto.subtle.sign("HMAC", key, encoder.encode(`${sessionId}:${projectId}:${productId}`)));
}

function matchingGrant(
  row: Record<string, unknown>,
  values: { tokenHash: string; projectId: string; productId: string; emailHash: string },
) {
  return row.token_hash === values.tokenHash
    && row.project_id === values.projectId
    && row.product_id === values.productId
    && row.purchaser_email_hash === values.emailHash;
}

function grantIsUsable(row: Record<string, unknown>) {
  return Date.parse(String(row.expires_at)) > Date.now()
    && Number(row.downloads) < Number(row.max_downloads);
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json(405, { error: "Method not allowed." });
  if (!supabaseUrl || !serviceRoleKey || !grantSecret || grantSecret.length < 32 || !resendApiKey || !fromEmail) {
    console.error("Digital download issuance is missing server configuration.");
    return json(500, { error: "Digital download delivery is not configured." });
  }
  if (!safeEqual(req.headers.get("authorization") ?? "", `Bearer ${grantSecret}`)) {
    return json(401, { error: "Unauthorized." });
  }

  const rawBody = await req.text();
  if (rawBody.length > 12_000) return json(413, { error: "Request is too large." });
  let input: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json(400, { error: "Invalid request." });
    input = parsed as Record<string, unknown>;
  } catch {
    return json(400, { error: "Invalid request." });
  }

  const projectIdValue = input.project_id;
  const productId = input.product_id;
  const sessionId = input.stripe_session_id;
  const purchaserEmail = typeof input.purchaser_email === "string" ? input.purchaser_email.trim().toLowerCase() : "";
  if (typeof projectIdValue !== "string" || !uuidPattern.test(projectIdValue)
    || typeof productId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(productId)
    || typeof sessionId !== "string" || !/^cs_[A-Za-z0-9_]{10,250}$/.test(sessionId)
    || purchaserEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(purchaserEmail)) {
    return json(400, { error: "Purchase details are invalid." });
  }
  const projectId = projectIdValue.toLowerCase();

  const db = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } });
  const token = await tokenForSession(sessionId, projectId, productId);
  const tokenHash = await hash(token);
  const values = { tokenHash, projectId, productId, emailHash: await hash(purchaserEmail) };
  const grantColumns = "token_hash,project_id,product_id,product_name,purchaser_email_hash,storage_path,file_name,content_type,expires_at,downloads,max_downloads";
  const { data: existing, error: existingError } = await db.from("digital_download_grants")
    .select(grantColumns)
    .eq("stripe_session_id", sessionId)
    .eq("project_id", projectId)
    .eq("product_id", productId)
    .maybeSingle();
  if (existingError) {
    console.error("Could not check an existing digital download grant:", existingError);
    return json(500, { error: "Could not create the download link." });
  }

  let productName = "your digital product";
  if (existing) {
    if (!matchingGrant(existing, values)) return json(409, { error: "Purchase already has a different download grant." });
    if (!grantIsUsable(existing)) {
      return json(410, { error: "The download grant has expired or reached its limit." });
    }
    productName = String(existing.product_name);
  } else {
    const { data: project, error: projectError } = await db.from("projects")
      .select("owner,data")
      .eq("id", projectId)
      .maybeSingle();
    if (projectError) {
      console.error("Could not read the project for a digital download:", projectError);
      return json(500, { error: "Could not prepare the digital download." });
    }
    if (!project) return json(404, { error: "Project not found." });

    const projectData = project.data && typeof project.data === "object"
      ? project.data as Record<string, unknown>
      : {};
    const products = Array.isArray(projectData.digitalProducts) ? projectData.digitalProducts : [];
    const product = products.find((candidate) => (
      !!candidate && typeof candidate === "object" && (candidate as Record<string, unknown>).id === productId
    )) as Record<string, unknown> | undefined;
    if (!product || product.free === true || product.st === "draft") {
      return json(404, { error: "Paid digital product not found." });
    }

    const ownerId = String(project.owner);
    const assetPrefix = `${ownerId}/${projectId}/${productId}/`;
    let storagePath = typeof product.storagePath === "string" ? product.storagePath : "";
    let contentType = typeof product.fileType === "string" && product.fileType
      ? product.fileType
      : "application/octet-stream";
    const fileName = safeFileName(product.fileName);
    productName = typeof product.n === "string" && product.n
      ? product.n.replace(/[\r\n]+/g, " ").slice(0, 120)
      : "your digital product";
    if (storagePath) {
      const pathParts = storagePath.split("/");
      if (!storagePath.startsWith(assetPrefix) || pathParts.length !== 4
        || pathParts.some((part) => !part || part === "." || part === "..") || storagePath.length > 1024) {
        return json(400, { error: "Digital product file path is invalid." });
      }
    } else if (typeof product.fileData === "string") {
      const match = /^data:([^;,]+)?;base64,([\s\S]*)$/.exec(product.fileData);
      if (!match) return json(409, { error: "Replace this older file before enabling downloads." });
      contentType = match[1] || contentType;
      let bytes: Uint8Array;
      try {
        const binary = atob(match[2].replace(/\s/g, ""));
        bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
      } catch {
        return json(409, { error: "Replace this older file before enabling downloads." });
      }
      if (!bytes.length || bytes.length > maxFileSize) return json(413, { error: "The digital file exceeds the 8 MB limit." });
      const fileHash = hex(await crypto.subtle.digest("SHA-256", bytes));
      storagePath = `${assetPrefix}legacy-${fileHash}-${fileName}`;
      const { error: uploadError } = await db.storage.from("digital-products").upload(
        storagePath,
        new Blob([bytes], { type: contentType }),
        { contentType, upsert: true },
      );
      if (uploadError) {
        console.error("Could not move an older paid file to private storage:", uploadError);
        return json(500, { error: "Could not prepare the private digital file." });
      }
    } else {
      return json(409, { error: "The paid digital product has no file." });
    }

    const { error: assetError } = await db.storage.from("digital-products").createSignedUrl(storagePath, 60);
    if (assetError) {
      console.error("The private digital product file is unavailable:", assetError);
      return json(409, { error: "The paid digital product file is unavailable." });
    }

    const expiresAt = new Date(Date.now() + grantLifetimeMs).toISOString();
    const { error: insertError } = await db.from("digital_download_grants").insert({
      stripe_session_id: sessionId,
      token_hash: tokenHash,
      owner: ownerId,
      project_id: projectId,
      product_id: productId,
      product_name: productName,
      purchaser_email_hash: values.emailHash,
      storage_path: storagePath,
      file_name: fileName,
      content_type: contentType,
      expires_at: expiresAt,
      max_downloads: 5,
    });
    if (insertError) {
      if (insertError.code !== "23505") {
        console.error("Could not save the digital download grant:", insertError);
        return json(500, { error: "Could not create the download link." });
      }
      const { data: concurrent, error: concurrentError } = await db.from("digital_download_grants")
        .select(grantColumns)
        .eq("stripe_session_id", sessionId)
        .eq("project_id", projectId)
        .eq("product_id", productId)
        .maybeSingle();
      if (concurrentError || !concurrent || !matchingGrant(concurrent, values) || !grantIsUsable(concurrent)) {
        console.error("Could not resolve a concurrent digital download grant:", concurrentError || "Grant mismatch.");
        return json(409, { error: "Could not create the download link." });
      }
      productName = String(concurrent.product_name);
    }
  }

  const downloadUrl = `${supabaseUrl.replace(/\/+$/, "")}/functions/v1/digital-download?token=${token}`;
  let emailResponse: Response;
  try {
    emailResponse = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${resendApiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: fromEmail,
        to: [purchaserEmail],
        subject: `Your download: ${productName}`,
        html: `<p>Thanks for your purchase of <strong>${escapeHtml(productName)}</strong>.</p><p><a href="${downloadUrl}">Download your file</a></p><p>This link expires in 7 days and can be used up to 5 times.</p>`,
        text: `Thanks for your purchase of ${productName}.\n\nDownload your file: ${downloadUrl}\n\nThis link expires in 7 days and can be used up to 5 times.`,
      }),
    });
  } catch (error) {
    console.error("Could not contact the digital download email service:", error);
    return json(502, { error: "Could not send the download email." });
  }
  if (!emailResponse.ok) {
    console.error("The digital download email service rejected the message:", emailResponse.status);
    return json(502, { error: "Could not send the download email." });
  }

  return json(200, { ok: true });
});
