import { createClient } from "npm:@supabase/supabase-js@2";
import { handleAgricultureRequest } from "./agriculture.ts";
import { handleAccountRequest } from "./account.ts";
import { handleAppRequest } from "./app.ts";
import { handleAnalyticsRequest } from "./analytics.ts";
import { handleAdminRequest } from "./admin.ts";
import { handleBusinessRequest } from "./business.ts";
import { handleCategoriesRequest } from "./categories.ts";
import { handleCaptureRequest } from "./capture.ts";
import { handleInsightsRequest } from "./insights.ts";
import { handleLivestockRequest } from "./livestock.ts";
import { handlePosRequest } from "./pos.ts";
import { handleReportsRequest } from "./reports.ts";
import { handleStaffRequest } from "./staff.ts";
import { handleSubscriptionRequest } from "./subscription.ts";
import { handleTransactionsRequest } from "./transactions.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Cache-Control": "no-store",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const supabaseUrl = Deno.env.get("SUPABASE_URL");
const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const path =
    new URL(request.url).pathname.replace(/^\/functions\/v1\/api/, "") || "/";
  if (request.method === "GET" && path === "/health") {
    const configured = !!(supabaseUrl && anonKey && serviceRoleKey);
    return json(
      { status: configured ? "ok" : "misconfigured" },
      configured ? 200 : 503,
    );
  }

  if (!supabaseUrl || !anonKey || !serviceRoleKey) {
    return json({ error: "The Supabase API function is not configured." }, 503);
  }

  const anonClient = createClient(supabaseUrl, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const serviceClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const authorization = request.headers.get("Authorization") || "";
  const token = authorization.startsWith("Bearer ")
    ? authorization.slice(7)
    : "";
  let authUser = null;
  let profile = null;

  if (token) {
    const { data, error } = await anonClient.auth.getUser(token);
    if (!error && data.user) {
      authUser = data.user;
      const { data: profileData, error: profileError } = await serviceClient
        .from("users")
        .select("id, name, email, is_admin")
        .eq("auth_user_id", data.user.id)
        .maybeSingle();
      if (profileError) {
        console.error(
          "Could not load the authenticated profile:",
          profileError.message,
        );
        return json({ error: "Could not load your account." }, 500);
      }
      profile = profileData;
    }
  }

  const staffResponse = await handleStaffRequest(
    request,
    path,
    serviceClient,
    anonClient,
    profile,
  );
  if (staffResponse) return staffResponse;

  const adminResponse = await handleAdminRequest(
    request,
    path,
    serviceClient,
    anonClient,
    authUser,
    profile,
  );
  if (adminResponse) return adminResponse;

  const appResponse = await handleAppRequest(
    request,
    path,
    serviceClient,
    profile,
  );
  if (appResponse) return appResponse;

  const accountResponse = await handleAccountRequest(
    request,
    path,
    serviceClient,
    anonClient,
    profile,
  );
  if (accountResponse) return accountResponse;

  const subscriptionResponse = await handleSubscriptionRequest(
    request,
    path,
    serviceClient,
    profile,
  );
  if (subscriptionResponse) return subscriptionResponse;

  const reportsResponse = await handleReportsRequest(
    request,
    path,
    serviceClient,
    profile,
  );
  if (reportsResponse) return reportsResponse;

  const analyticsResponse = await handleAnalyticsRequest(
    request,
    path,
    serviceClient,
    profile,
  );
  if (analyticsResponse) return analyticsResponse;

  const insightsResponse = await handleInsightsRequest(
    request,
    path,
    serviceClient,
    profile,
  );
  if (insightsResponse) return insightsResponse;

  const captureResponse = await handleCaptureRequest(request, path, profile);
  if (captureResponse) return captureResponse;

  const transactionsResponse = await handleTransactionsRequest(
    request,
    path,
    serviceClient,
    profile,
  );
  if (transactionsResponse) return transactionsResponse;

  const categoriesResponse = await handleCategoriesRequest(
    request,
    path,
    serviceClient,
    profile,
  );
  if (categoriesResponse) return categoriesResponse;

  const posResponse = await handlePosRequest(
    request,
    path,
    serviceClient,
    profile,
  );
  if (posResponse) return posResponse;

  const businessResponse = await handleBusinessRequest(
    request,
    path,
    serviceClient,
    profile,
  );
  if (businessResponse) return businessResponse;

  if (profile) {
    const agricultureResponse = await handleAgricultureRequest(
      request,
      path,
      serviceClient,
      profile,
    );
    if (agricultureResponse) return agricultureResponse;

    const livestockResponse = await handleLivestockRequest(
      request,
      path,
      serviceClient,
      profile,
    );
    if (livestockResponse) return livestockResponse;
  }

  if (request.method === "GET" && path === "/auth/me") {
    if (!token) return json({ error: "Authentication required." }, 401);
    if (!authUser) {
      return json(
        { error: "Your session is invalid. Please sign in again." },
        401,
      );
    }
    if (!profile) {
      return json({ error: "Your account profile is not available." }, 404);
    }

    return json({
      user: {
        id: profile.id,
        name: profile.name,
        email: profile.email,
        is_admin: !!profile.is_admin,
      },
    });
  }

  return json({
    error: "This API route has not been migrated to Supabase yet.",
    migration_incomplete: true,
  }, 501);
});
