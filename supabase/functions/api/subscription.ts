const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Cache-Control": "no-store",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });

async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const value = await request.json();
    return value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function positiveInt(value: unknown): number | null {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function text(value: unknown, max = 300): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function isAdmin(profile: any) {
  return profile?.is_admin === true || profile?.is_admin === 1 ||
    profile?.is_admin === "1";
}

function parseFeatures(value: unknown): unknown {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function generateKey() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const hex = Array.from(
    bytes,
    (b) => b.toString(16).padStart(2, "0").toUpperCase(),
  );
  return `PESA-${hex.slice(0, 4).join("")}-${hex.slice(4, 8).join("")}-${
    hex.slice(8, 12).join("")
  }-${hex.slice(12, 16).join("")}`;
}

async function audit(
  client: any,
  userId: number,
  action: string,
  module: string,
  details: unknown = {},
) {
  await client.from("audit_logs").insert({
    user_id: userId,
    action,
    module,
    details: JSON.stringify(details),
    status: "success",
  });
}

export async function handleSubscriptionRequest(
  request: Request,
  path: string,
  serviceClient: any,
  profile: any,
): Promise<Response | null> {
  const normalized = path.replace(/\/+$/, "") || "/";
  if (
    normalized !== "/subscription" && !normalized.startsWith("/subscription/")
  ) {
    return null;
  }
  if (!profile?.id) return json({ error: "Authentication required." }, 401);

  const method = request.method.toUpperCase();
  const userId = Number(profile.id);
  const route = normalized.slice("/subscription".length) || "/";

  if (route === "/plans" && method === "GET") {
    const { data, error } = await serviceClient.from("subscription_plans")
      .select(
        "id,code,name,price_monthly,price_yearly,max_users,max_businesses,max_farms,max_animals,features,is_active",
      )
      .eq("is_active", 1).order("price_monthly", { ascending: true });
    if (error) return json({ error: "Failed to fetch plans" }, 500);
    return json({ plans: data ?? [] });
  }

  if (route === "/current" && method === "GET") {
    const subResult = await serviceClient.from("user_subscriptions").select("*")
      .eq("user_id", userId).eq("status", "active").order("start_date", {
        ascending: false,
      }).limit(1);
    let subscription = subResult.data?.[0] ?? null;
    if (subResult.error) {
      return json({ error: "Failed to fetch subscription" }, 500);
    }

    if (!subscription) {
      const free = await serviceClient.from("subscription_plans").select("*")
        .eq("code", "free").eq("is_active", 1).maybeSingle();
      if (free.error) {
        return json({ error: "Failed to fetch subscription" }, 500);
      }
      if (free.data) {
        const inserted = await serviceClient.from("user_subscriptions").insert({
          user_id: userId,
          plan_id: free.data.id,
          activation_key: `FREE_${userId}`,
          status: "active",
          start_date: new Date().toISOString(),
        }).select("*").maybeSingle();
        if (inserted.error) {
          return json({ error: "Failed to fetch subscription" }, 500);
        }
        subscription = inserted.data;
      }
    }
    if (!subscription) return json({ subscription: null });
    const plan = await serviceClient.from("subscription_plans").select("*")
      .eq("id", subscription.plan_id).maybeSingle();
    if (plan.error) return json({ error: "Failed to fetch subscription" }, 500);
    if (plan.data) {
      subscription.plan_name = plan.data.name;
      subscription.features = parseFeatures(plan.data.features);
      subscription.max_users = plan.data.max_users;
      subscription.max_businesses = plan.data.max_businesses;
      subscription.max_farms = plan.data.max_farms;
      subscription.max_animals = plan.data.max_animals;
    }
    return json({ subscription });
  }

  if (route === "/activate" && method === "POST") {
    const body = await readJson(request);
    const keyCode = text(body.key_code, 100);
    if (!keyCode) return json({ error: "Activation key is required" }, 400);
    const keyResult = await serviceClient.from("activation_keys").select("*")
      .eq("key_code", keyCode).maybeSingle();
    if (keyResult.error) return json({ error: "Failed to validate key" }, 500);
    const key = keyResult.data;
    if (!key) return json({ error: "Activation key not found" }, 400);
    if (["used", "expired", "revoked"].includes(String(key.status))) {
      return json({ error: "Activation key is not available" }, 400);
    }
    if (
      key.expires_at && new Date(String(key.expires_at)).getTime() < Date.now()
    ) {
      await serviceClient.from("activation_keys").update({ status: "expired" })
        .eq("id", key.id);
      return json({ error: "Activation key has expired" }, 400);
    }
    if (Number(key.activation_count || 0) >= Number(key.max_activations || 1)) {
      return json({ error: "Activation key has reached maximum uses" }, 400);
    }
    const plan = await serviceClient.from("subscription_plans").select("*")
      .eq("id", key.plan_id).maybeSingle();
    if (plan.error || !plan.data) {
      return json({ error: "Activation plan not found" }, 400);
    }
    const endDate = new Date(Date.now() + 365 * 86400000).toISOString();
    const subscription = await serviceClient.from("user_subscriptions").insert({
      user_id: userId,
      plan_id: key.plan_id,
      activation_key: null,
      status: "active",
      start_date: new Date().toISOString(),
      end_date: endDate,
    }).select("*").maybeSingle();
    if (subscription.error) {
      return json({ error: "Failed to activate key" }, 500);
    }
    await serviceClient.from("activation_keys").update({
      status: Number(key.activation_count || 0) + 1 >=
          Number(key.max_activations || 1)
        ? "used"
        : "unused",
      assigned_to: userId,
      activation_count: Number(key.activation_count || 0) + 1,
      device_id: text(body.device_id, 150),
      updated_at: new Date().toISOString(),
    }).eq("id", key.id);
    await audit(serviceClient, userId, "activate_key", "subscription", {
      plan_id: key.plan_id,
    });
    if (text(body.device_id, 150)) {
      const deviceId = text(body.device_id, 150)!;
      const existingDevice = await serviceClient.from("user_devices").select(
        "id,user_id",
      )
        .eq("device_id", deviceId).maybeSingle();
      if (
        existingDevice.data &&
        Number(existingDevice.data.user_id) !== userId
      ) {
        return json({ error: "Device is registered to another account" }, 409);
      }
      await serviceClient.from("user_devices").upsert({
        user_id: userId,
        device_id: deviceId,
        device_name: text(body.device_name, 150),
        device_type: text(body.device_type, 50),
        is_active: 1,
        last_active: new Date().toISOString(),
      }, { onConflict: "device_id" });
    }
    return json({
      success: true,
      message: "Subscription activated",
      plan: {
        id: plan.data.id,
        name: plan.data.name,
        features: parseFeatures(plan.data.features),
      },
    });
  }

  if (route === "/validate" && method === "POST") {
    const body = await readJson(request);
    const keyCode = text(body.key_code, 100);
    if (!keyCode) return json({ error: "Activation key is required" }, 400);
    const keyResult = await serviceClient.from("activation_keys").select("*")
      .eq("key_code", keyCode).maybeSingle();
    const key = keyResult.data;
    if (keyResult.error) return json({ error: "Failed to validate key" }, 500);
    if (!key) {
      return json({ valid: false, error: "Activation key not found" }, 400);
    }
    if (
      ["used", "expired", "revoked"].includes(String(key.status)) ||
      (key.expires_at &&
        new Date(String(key.expires_at)).getTime() < Date.now()) ||
      Number(key.activation_count || 0) >= Number(key.max_activations || 1)
    ) {
      return json(
        { valid: false, error: "Activation key is not available" },
        400,
      );
    }
    const plan = await serviceClient.from("subscription_plans").select(
      "id,name,features",
    )
      .eq("id", key.plan_id).maybeSingle();
    return json({
      valid: true,
      plan: plan.data
        ? {
          id: plan.data.id,
          name: plan.data.name,
          features: parseFeatures(plan.data.features),
        }
        : null,
      key: {
        created_at: key.created_at,
        expires_at: key.expires_at,
        max_activations: key.max_activations,
        activation_count: key.activation_count,
      },
    });
  }

  if (route === "/generate" && method === "POST") {
    if (!isAdmin(profile)) return json({ error: "Admin access required" }, 403);
    const body = await readJson(request);
    const planId = positiveInt(body.plan_id);
    const count = positiveInt(body.count) ?? 1;
    const expiresDays = positiveInt(body.expires_in_days) ?? 365;
    if (!planId) return json({ error: "Plan ID is required" }, 400);
    if (count > 100 || expiresDays > 3650) {
      return json({ error: "Invalid count or expiry" }, 400);
    }
    const plan = await serviceClient.from("subscription_plans").select("id").eq(
      "id",
      planId,
    ).maybeSingle();
    if (plan.error || !plan.data) return json({ error: "Plan not found" }, 400);
    const expires = new Date(Date.now() + expiresDays * 86400000).toISOString();
    const keys: string[] = [];
    for (let i = 0; i < count; i++) {
      const keyCode = generateKey();
      const inserted = await serviceClient.from("activation_keys").insert({
        key_code: keyCode,
        plan_id: planId,
        created_by: userId,
        status: "unused",
        max_activations: 1,
        activation_count: 0,
        expires_at: expires,
      }).select("id").maybeSingle();
      if (inserted.error) {
        return json({ error: "Failed to generate activation keys" }, 500);
      }
      keys.push(keyCode);
    }
    await audit(serviceClient, userId, "generate_keys", "subscription", {
      plan_id: planId,
      count,
    });
    return json({
      success: true,
      keys,
      count: keys.length,
      message: `Generated ${keys.length} activation keys`,
    });
  }

  if (route === "/keys" && method === "GET") {
    if (!isAdmin(profile)) return json({ error: "Admin access required" }, 403);
    const { data, error } = await serviceClient.from("activation_keys")
      .select(
        "id,plan_id,created_by,assigned_to,device_id,status,max_activations,activation_count,expires_at,created_at,updated_at",
      )
      .order("created_at", { ascending: false }).limit(100);
    if (error) return json({ error: "Failed to fetch keys" }, 500);
    return json({ keys: data ?? [] });
  }

  if (/^\/keys\/\d+$/.test(route) && method === "DELETE") {
    if (!isAdmin(profile)) return json({ error: "Admin access required" }, 403);
    const id = Number(route.split("/").pop());
    const { error } = await serviceClient.from("activation_keys").update({
      status: "revoked",
      updated_at: new Date().toISOString(),
    }).eq("id", id);
    if (error) return json({ error: "Failed to revoke key" }, 500);
    return json({ success: true, message: "Activation key revoked" });
  }

  if (route === "/device/register" && method === "POST") {
    const body = await readJson(request);
    const deviceId = text(body.device_id, 150);
    if (!deviceId) return json({ error: "Device ID is required" }, 400);
    const existingDevice = await serviceClient.from("user_devices").select(
      "id,user_id",
    )
      .eq("device_id", deviceId).maybeSingle();
    if (existingDevice.error) {
      return json({ error: "Failed to register device" }, 500);
    }
    if (
      existingDevice.data &&
      Number(existingDevice.data.user_id) !== userId
    ) {
      return json({ error: "Device is registered to another account" }, 409);
    }
    const result = await serviceClient.from("user_devices").upsert({
      user_id: userId,
      device_id: deviceId,
      device_name: text(body.device_name, 150),
      device_type: text(body.device_type, 50),
      is_active: 1,
      last_active: new Date().toISOString(),
    }, { onConflict: "device_id" }).select("id").maybeSingle();
    if (result.error) return json({ error: "Failed to register device" }, 500);
    await audit(serviceClient, userId, "device_register", "security", {
      device_id: deviceId,
    });
    return json({ success: true, message: "Device registered successfully" });
  }

  if (route === "/devices" && method === "GET") {
    const { data, error } = await serviceClient.from("user_devices").select("*")
      .eq("user_id", userId).order("last_active", { ascending: false });
    if (error) return json({ error: "Failed to fetch devices" }, 500);
    return json({ devices: data ?? [] });
  }

  if (/^\/devices\/[^/]+$/.test(route) && method === "DELETE") {
    const deviceId = decodeURIComponent(route.split("/").pop() || "");
    const { error } = await serviceClient.from("user_devices").update({
      is_active: 0,
    })
      .eq("device_id", deviceId).eq("user_id", userId);
    if (error) return json({ error: "Failed to remove device" }, 500);
    return json({ success: true, message: "Device removed" });
  }

  if (route === "/audit" && method === "GET") {
    const url = new URL(request.url);
    const limit = Math.min(
      100,
      Math.max(1, Number(url.searchParams.get("limit") || 50) || 50),
    );
    let query = serviceClient.from("audit_logs").select("*").eq(
      "user_id",
      userId,
    );
    const module = text(url.searchParams.get("module"), 50);
    const action = text(url.searchParams.get("action"), 50);
    if (module) query = query.eq("module", module);
    if (action) query = query.eq("action", action);
    const { data, error } = await query.order("created_at", {
      ascending: false,
    }).limit(limit);
    if (error) return json({ error: "Failed to fetch audit logs" }, 500);
    return json({ logs: data ?? [] });
  }

  if (route === "/share" && method === "POST") {
    const body = await readJson(request);
    const email = text(body.shared_with_email, 254)?.toLowerCase();
    const module = text(body.module, 50)?.toLowerCase() ?? null;
    const entityId = positiveInt(body.entity_id);
    const permission = text(body.permission, 20) === "edit" ? "edit" : "view";
    if (!email || !module || !entityId) {
      return json({ error: "Email, module, and entity ID are required" }, 400);
    }
    if (!["agriculture", "business", "dairy"].includes(module)) {
      return json({ error: "Invalid module" }, 400);
    }
    const sharedUser = await serviceClient.from("users").select("id")
      .ilike("email", email).maybeSingle();
    if (sharedUser.error) return json({ error: "Failed to share" }, 500);
    if (!sharedUser.data) return json({ error: "User not found" }, 404);
    if (Number(sharedUser.data.id) === userId) {
      return json({ error: "Cannot share with yourself" }, 400);
    }
    const table = module === "agriculture"
      ? "farms"
      : module === "business"
      ? "businesses"
      : "animals";
    const owned = await serviceClient.from(table).select("id").eq(
      "id",
      entityId,
    )
      .eq("user_id", userId).maybeSingle();
    if (owned.error) return json({ error: "Failed to share" }, 500);
    if (!owned.data) {
      return json({ error: "Entity not found or access denied" }, 403);
    }
    const inserted = await serviceClient.from("shared_access").insert({
      owner_id: userId,
      shared_with_id: sharedUser.data.id,
      module,
      entity_id: entityId,
      permission,
      status: "active",
    }).select("id").maybeSingle();
    if (inserted.error) return json({ error: "Failed to share" }, 500);
    await audit(serviceClient, userId, "share", "subscription", {
      module,
      entity_id: entityId,
      permission,
    });
    return json({ success: true, message: `Shared ${module} with ${email}` });
  }

  if (route === "/shared" && method === "GET") {
    const [owned, received] = await Promise.all([
      serviceClient.from("shared_access").select("*").eq("owner_id", userId).eq(
        "status",
        "active",
      ),
      serviceClient.from("shared_access").select("*").eq(
        "shared_with_id",
        userId,
      ).eq("status", "active"),
    ]);
    if (owned.error || received.error) {
      return json({ error: "Failed to get shared entities" }, 500);
    }
    return json({
      owned: owned.data ?? [],
      shared_with_me: received.data ?? [],
    });
  }

  if (/^\/share\/\d+$/.test(route) && method === "DELETE") {
    const id = Number(route.split("/").pop());
    const { error } = await serviceClient.from("shared_access").update({
      status: "inactive",
      updated_at: new Date().toISOString(),
    }).eq("id", id).eq("owner_id", userId);
    if (error) return json({ error: "Failed to remove sharing" }, 500);
    return json({ success: true, message: "Sharing removed" });
  }

  return null;
}
