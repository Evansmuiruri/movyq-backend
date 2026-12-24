import type { SupabaseClient, User } from "npm:@supabase/supabase-js@2";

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

function text(value: unknown, max = 200): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function unsupported(message: string): Response {
  return json({
    error: message,
    migration_incomplete: true,
  }, 501);
}

async function loadAuthIdentity(
  serviceClient: SupabaseClient,
  userId: number,
): Promise<
  {
    authUserId: string | null;
    email: string | null;
    tokenVersion: number;
    error: unknown;
  }
> {
  const { data, error } = await serviceClient.from("users").select(
    "auth_user_id,email,token_version",
  ).eq("id", userId).maybeSingle();
  return {
    authUserId: data?.auth_user_id ? String(data.auth_user_id) : null,
    email: data?.email ? String(data.email) : null,
    tokenVersion: Number(data?.token_version || 0),
    error,
  };
}

async function verifySupabasePassword(
  authClient: SupabaseClient,
  email: string,
  password: string,
): Promise<boolean> {
  const result = await authClient.auth.signInWithPassword({
    email,
    password,
  });
  return !result.error && !!result.data?.user;
}

async function loadAuthUser(
  serviceClient: SupabaseClient,
  authUserId: string,
): Promise<{ user: User | null; error: unknown }> {
  const result = await serviceClient.auth.admin.getUserById(authUserId);
  return { user: result.data?.user ?? null, error: result.error };
}

async function audit(
  serviceClient: SupabaseClient,
  userId: number,
  action: string,
  status = "success",
) {
  await serviceClient.from("audit_logs").insert({
    user_id: userId,
    action,
    module: "security",
    details: "{}",
    status,
  });
}

export async function handleAccountRequest(
  request: Request,
  path: string,
  serviceClient: SupabaseClient,
  authClient: SupabaseClient,
  profile: { id: number } | null,
): Promise<Response | null> {
  const normalized = path.replace(/\/+$/, "") || "/";
  const settings = normalized === "/settings" || normalized === "/settings/";
  const settingsRoute = normalized === "/settings/profile" ||
    normalized === "/settings/preferences" ||
    normalized === "/settings/password" ||
    normalized === "/settings/devices" ||
    normalized === "/settings/account" ||
    normalized.startsWith("/settings/devices/");
  const securityRoute = normalized === "/security/sign-out-everywhere";
  const driveRoute = normalized === "/google-drive/backups" ||
    normalized === "/google-drive/backup" ||
    normalized === "/google-drive/connect" ||
    normalized === "/google-drive/disconnect";

  if (settings || settingsRoute) {
    if (!profile?.id) return json({ error: "Authentication required." }, 401);
  } else if (securityRoute || driveRoute) {
    if (!profile?.id) return json({ error: "Authentication required." }, 401);
  } else {
    return null;
  }

  const method = request.method.toUpperCase();
  const userId = Number(profile.id);

  if (
    (settings || normalized === "/settings/profile") &&
    normalized === "/settings/profile"
  ) {
    if (method === "GET") {
      const { data, error } = await serviceClient.from("users").select(
        "id,name,email,phone,location,is_admin,created_at",
      ).eq("id", userId).maybeSingle();
      if (error) return json({ error: "Failed to fetch profile" }, 500);
      if (!data) return json({ error: "User not found" }, 404);
      const identity = await loadAuthIdentity(serviceClient, userId);
      if (identity.error) {
        return json({ error: "Failed to fetch profile" }, 500);
      }
      let preferences: Record<string, unknown> = {};
      if (identity.authUserId) {
        const authResult = await loadAuthUser(
          serviceClient,
          identity.authUserId,
        );
        if (authResult.error) {
          return json({ error: "Failed to fetch preferences" }, 500);
        }
        const metadata = authResult.user?.user_metadata;
        if (metadata && typeof metadata === "object") {
          const stored = (metadata as Record<string, unknown>).preferences;
          if (stored && typeof stored === "object" && !Array.isArray(stored)) {
            preferences = stored as Record<string, unknown>;
          }
        }
      }
      return json({ user: data, preferences });
    }
    if (method === "PUT") {
      const body = await readJson(request);
      const update: Record<string, unknown> = {
        updated_at: new Date().toISOString(),
      };
      for (const key of ["name", "phone", "location"]) {
        if (body[key] !== undefined) {
          const value = text(body[key], key === "name" ? 120 : 300);
          if (key === "name" && !value) {
            return json({ error: "Name is required" }, 400);
          }
          update[key] = value;
        }
      }
      const { data, error } = await serviceClient.from("users").update(update)
        .eq("id", userId).select(
          "id,name,email,phone,location,is_admin,created_at",
        ).maybeSingle();
      if (error) return json({ error: "Failed to update profile" }, 500);
      if (!data) return json({ error: "User not found" }, 404);
      return json({ success: true, user: data });
    }
  }

  if (normalized === "/settings/preferences") {
    if (method === "PUT") {
      const body = await readJson(request);
      if (Object.keys(body).length === 0) {
        return json({ error: "Preferences are required" }, 400);
      }
      if (Object.keys(body).length > 50) {
        return json({ error: "Too many preferences" }, 400);
      }
      if (JSON.stringify(body).length > 16000) {
        return json({ error: "Preferences payload is too large" }, 400);
      }
      const identity = await loadAuthIdentity(serviceClient, userId);
      if (identity.error) return json({ error: "Failed to load account" }, 500);
      if (!identity.authUserId) {
        return json({ error: "Supabase Auth identity is not available" }, 404);
      }
      const authResult = await loadAuthUser(serviceClient, identity.authUserId);
      if (authResult.error) {
        return json({ error: "Failed to load preferences" }, 500);
      }
      const existingMetadata = authResult.user?.user_metadata &&
          typeof authResult.user.user_metadata === "object"
        ? authResult.user.user_metadata as Record<string, unknown>
        : {};
      const existingPreferences = existingMetadata.preferences &&
          typeof existingMetadata.preferences === "object" &&
          !Array.isArray(existingMetadata.preferences)
        ? existingMetadata.preferences as Record<string, unknown>
        : {};
      const updated = { ...existingPreferences, ...body };
      if (!serviceClient.auth?.admin?.updateUserById) {
        return unsupported(
          "Supabase Auth user metadata is not available in this handler.",
        );
      }
      const result = await serviceClient.auth.admin.updateUserById(
        identity.authUserId,
        { user_metadata: { ...existingMetadata, preferences: updated } },
      );
      if (result.error) {
        return json({ error: "Failed to update preferences" }, 500);
      }
      await audit(serviceClient, userId, "update_preferences");
      return json({ success: true, preferences: updated });
    }
  }

  if (normalized === "/settings/password") {
    if (method === "PUT") {
      const body = await readJson(request);
      const current = text(body.current_password, 300);
      const next = text(body.new_password, 300);
      if (!current || !next) {
        return json({ error: "Current and new password are required" }, 400);
      }
      if (next.length < 8) {
        return json(
          { error: "New password must be at least 8 characters" },
          400,
        );
      }
      const identity = await loadAuthIdentity(serviceClient, userId);
      if (identity.error) return json({ error: "Failed to load account" }, 500);
      if (!identity.authUserId || !identity.email) {
        return json({ error: "Supabase Auth identity is not available" }, 404);
      }
      const verified = await verifySupabasePassword(
        authClient,
        identity.email,
        current,
      );
      if (!verified) {
        return json({ error: "Current password is incorrect" }, 401);
      }
      if (!serviceClient.auth?.admin?.updateUserById) {
        return unsupported(
          "Supabase Auth password updates are not available in this handler.",
        );
      }
      const result = await serviceClient.auth.admin.updateUserById(
        identity.authUserId,
        { password: next },
      );
      if (result.error) {
        return json({ error: "Failed to update password" }, 500);
      }
      await audit(serviceClient, userId, "password_change");
      return json({ success: true, message: "Password updated successfully" });
    }
  }

  if (normalized === "/settings/devices" && method === "POST") {
    const body = await readJson(request);
    const deviceId = text(body.device_id, 200);
    const deviceName = text(body.device_name, 120);
    const deviceType = text(body.device_type, 30);
    if (!deviceId || !deviceName || !deviceType) {
      return json(
        { error: "Device ID, name, and type are required" },
        400,
      );
    }
    if (!["web", "ios", "android"].includes(deviceType)) {
      return json({ error: "Invalid device type" }, 400);
    }
    const existing = await serviceClient.from("user_devices").select(
      "id,user_id",
    ).eq("device_id", deviceId).maybeSingle();
    if (existing.error) {
      return json({ error: "Failed to register device" }, 500);
    }
    if (existing.data && Number(existing.data.user_id) !== userId) {
      return json(
        { error: "This device is already linked to another account" },
        409,
      );
    }
    const payload = {
      device_name: deviceName,
      device_type: deviceType,
      is_active: 1,
      last_active: new Date().toISOString(),
    };
    const result = existing.data
      ? await serviceClient.from("user_devices").update(payload)
        .eq("id", existing.data.id).eq("user_id", userId)
      : await serviceClient.from("user_devices").insert({
        ...payload,
        user_id: userId,
        device_id: deviceId,
      });
    if (result.error) return json({ error: "Failed to register device" }, 500);
    return json({ success: true });
  }

  if (normalized === "/settings/devices" && method === "GET") {
    const { data, error } = await serviceClient.from("user_devices").select(
      "id,device_id,device_name,device_type,last_active,is_active,created_at",
    ).eq("user_id", userId).order("last_active", { ascending: false });
    if (error) return json({ error: "Failed to fetch devices" }, 500);
    return json({ devices: data ?? [] });
  }

  if (normalized.startsWith("/settings/devices/") && method === "DELETE") {
    const idText = normalized.split("/").pop();
    const id = idText && /^\d+$/.test(idText) ? Number(idText) : null;
    if (!id) return json({ error: "Invalid device ID" }, 400);
    const { error } = await serviceClient.from("user_devices").update({
      is_active: 0,
    }).eq("id", id).eq("user_id", userId);
    if (error) return json({ error: "Failed to revoke device" }, 500);
    return json({ success: true });
  }

  if (normalized === "/settings/account" && method === "DELETE") {
    const body = await readJson(request);
    const password = text(body.password, 300);
    if (!password) {
      return json({ error: "Password confirmation is required" }, 400);
    }
    const identity = await loadAuthIdentity(serviceClient, userId);
    if (identity.error) return json({ error: "Failed to load account" }, 500);
    if (!identity.authUserId || !identity.email) {
      return json({ error: "Supabase Auth identity is not available" }, 404);
    }
    const verified = await verifySupabasePassword(
      authClient,
      identity.email,
      password,
    );
    if (!verified) {
      return json({ error: "Incorrect password" }, 401);
    }
    if (!serviceClient.auth?.admin?.deleteUser) {
      return unsupported(
        "Supabase Auth account deletion is not available in this handler.",
      );
    }
    await audit(serviceClient, userId, "account_delete");
    const result = await serviceClient.auth.admin.deleteUser(
      identity.authUserId,
    );
    if (result.error) return json({ error: "Account deletion failed" }, 500);
    return json({ success: true, message: "Account deleted" });
  }

  if (securityRoute && method === "POST") {
    const identity = await loadAuthIdentity(serviceClient, userId);
    if (identity.error) {
      return json({ error: "Could not sign out of all devices" }, 500);
    }
    if (!identity.authUserId) {
      return json({ error: "Supabase Auth identity is not available" }, 404);
    }
    if (!serviceClient.auth?.admin?.signOut) {
      return unsupported(
        "Supabase Auth global session revocation is not available in this handler.",
      );
    }
    const authorization = request.headers.get("Authorization") || "";
    const jwt = authorization.startsWith("Bearer ")
      ? authorization.slice(7)
      : "";
    const result = jwt
      ? await serviceClient.auth.admin.signOut(jwt, "global")
      : await serviceClient.auth.admin.signOut(
        identity.authUserId,
        "global",
      );
    if (result.error) {
      return json({ error: "Could not sign out of all devices" }, 500);
    }
    await serviceClient.from("user_devices").update({ is_active: 0 })
      .eq("user_id", userId);
    await serviceClient.from("users").update({
      tokens_valid_after: Math.floor(Date.now() / 1000) + 1,
      token_version: identity.tokenVersion + 1,
    }).eq("id", userId);
    await audit(serviceClient, userId, "sign_out_everywhere");
    return json({
      success: true,
      message: "Signed out of all devices. Please sign in again.",
    });
  }

  if (normalized === "/google-drive/backups" && method === "GET") {
    const { data, error } = await serviceClient.from("google_drive_backups")
      .select("id,user_id,backup_name,file_size,created_at")
      .eq("user_id", userId).order("created_at", { ascending: false });
    if (error) return json({ error: "Failed to fetch backup history" }, 500);
    return json({ backups: data ?? [] });
  }
  if (normalized === "/google-drive/connect" && method === "POST") {
    const body = await readJson(request);
    const accessToken = text(body.access_token, 4000);
    const refreshToken = text(body.refresh_token, 4000);
    if (!accessToken) {
      return json({ error: "Access token is required" }, 400);
    }
    const tokenData = JSON.stringify({
      access_token: accessToken,
      ...(refreshToken ? { refresh_token: refreshToken } : {}),
    });
    const { error } = await serviceClient.from("users").update({
      google_drive_token: tokenData,
      updated_at: new Date().toISOString(),
    }).eq("id", userId);
    if (error) return json({ error: "Failed to connect Google Drive" }, 500);
    await audit(serviceClient, userId, "google_drive_connect");
    return json({
      success: true,
      message: "Google Drive connected successfully",
    });
  }
  if (normalized === "/google-drive/disconnect" && method === "POST") {
    const { error } = await serviceClient.from("users").update({
      google_drive_token: null,
      updated_at: new Date().toISOString(),
    }).eq("id", userId);
    if (error) return json({ error: "Failed to disconnect Google Drive" }, 500);
    await audit(serviceClient, userId, "google_drive_disconnect");
    return json({ success: true, message: "Google Drive disconnected" });
  }
  if (normalized === "/google-drive/backup" && method === "POST") {
    return unsupported(
      "Google Drive backup is not implemented. Edge Functions cannot safely export or upload the legacy database file.",
    );
  }

  return null;
}
