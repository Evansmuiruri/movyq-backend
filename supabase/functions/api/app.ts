const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });

const INSTALL_ID = /^[A-Za-z0-9_-]{8,64}$/;
const PLATFORMS = new Set(["android", "ios", "web"]);

function clean(value: unknown, max = 80): string | null {
  if (value === undefined || value === null) return null;
  return String(value).slice(0, max);
}

function updateDecision(config: Record<string, string>, versionCode: number) {
  const latest = Number.parseInt(config.latest_version_code, 10) || 0;
  const minimum = Number.parseInt(config.min_version_code, 10) || 0;
  let status = "none";
  if (versionCode > 0 && versionCode < minimum) status = "required";
  else if (versionCode > 0 && versionCode < latest) status = "optional";
  return {
    status,
    latest_version_name: config.latest_version_name,
    latest_version_code: latest,
    message: config.update_message,
    url: config.update_url,
  };
}

async function getConfig(serviceClient: any) {
  const { data, error } = await serviceClient.from("app_config").select(
    "key, value",
  );
  if (error) throw error;
  return Object.fromEntries(
    (data || []).map((
      row: { key: string; value: string },
    ) => [row.key, row.value]),
  );
}

export async function handleAppRequest(
  request: Request,
  path: string,
  serviceClient: any,
  profile: { id: number } | null,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (path === "/app/config" && request.method === "GET") {
    try {
      const version = Math.max(
        0,
        Number.parseInt(url.searchParams.get("version_code") || "", 10) || 0,
      );
      return json({
        update: updateDecision(await getConfig(serviceClient), version),
      });
    } catch (error) {
      console.error("Could not load app update configuration:", error);
      return json({ error: "Could not load app configuration." }, 500);
    }
  }

  if (path !== "/app/ping" || request.method !== "POST") return null;

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Request body must be valid JSON." }, 400);
  }
  const installId = String(body.install_id || "");
  if (!INSTALL_ID.test(installId)) {
    return json({ error: "Invalid install id" }, 400);
  }

  const platform = PLATFORMS.has(String(body.platform))
    ? String(body.platform)
    : "unknown";
  const versionCode = Math.max(
    0,
    Number.parseInt(String(body.version_code || ""), 10) || 0,
  );

  try {
    const { error: pingError } = await serviceClient.rpc("record_app_ping", {
      p_install_id: installId,
      p_platform: platform,
      p_app_version: clean(body.app_version, 30),
      p_version_code: versionCode,
      p_device_model: clean(body.device_model),
      p_os_version: clean(body.os_version, 30),
      p_user_id: profile?.id || null,
    });
    if (pingError) throw pingError;
    return json({
      ok: true,
      update: updateDecision(await getConfig(serviceClient), versionCode),
    });
  } catch (error) {
    console.error("App install tracking failed:", error);
    return json({ error: "Could not record app activity." }, 500);
  }
}
