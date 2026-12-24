const DEFAULT_CONFIG: Record<string, string> = {
  latest_version_code: "1",
  latest_version_name: "1.0.0",
  min_version_code: "1",
  update_url: "https://play.google.com/store/apps/details?id=com.movyq.app",
  update_message:
    "A new version of MovyQ is available with fixes and improvements.",
  inactive_days: "30",
};

const CONFIG_RULES: Record<string, (value: string) => boolean> = {
  latest_version_code: (value) => /^\d{1,9}$/.test(value),
  latest_version_name: (value) => /^[0-9A-Za-z.\-+]{1,30}$/.test(value),
  min_version_code: (value) => /^\d{1,9}$/.test(value),
  update_url: (value) => /^https:\/\/[^\s]{4,300}$/.test(value),
  update_message: (value) => value.length >= 1 && value.length <= 300,
  inactive_days: (value) => /^\d{1,3}$/.test(value) && Number(value) >= 1,
};

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Cache-Control": "no-store",
};

type Client = {
  from: (table: string) => any;
  auth?: {
    signInWithPassword: (credentials: {
      email: string;
      password: string;
    }) => Promise<any>;
  };
};

type AdminProfile = {
  id: number | string;
  name: string;
  email: string;
  is_admin: boolean | number | string;
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });

const isAdmin = (profile: AdminProfile | null) =>
  profile?.is_admin === true || profile?.is_admin === 1 ||
  profile?.is_admin === "1";

const dbFailure = (message: string, error: { message?: string }) =>
  json(
    { error: `${message}${error.message ? `: ${error.message}` : ""}` },
    500,
  );

async function countRows(
  client: Client,
  table: string,
  apply?: (query: any) => any,
): Promise<{ count: number; error: any }> {
  let query = client.from(table).select("id", { count: "exact", head: true });
  if (apply) query = apply(query);
  const { count, error } = await query;
  return { count: count || 0, error };
}

async function fetchAll(
  client: Client,
  table: string,
  columns: string,
  apply?: (query: any) => any,
): Promise<{ rows: any[]; error: any }> {
  const rows: any[] = [];
  const batchSize = 1000;
  for (let offset = 0;; offset += batchSize) {
    let query = client.from(table).select(columns);
    if (apply) query = apply(query);
    const { data, error } = await query.range(offset, offset + batchSize - 1);
    if (error) return { rows: [], error };
    const batch = data || [];
    rows.push(...batch);
    if (batch.length < batchSize) break;
  }
  return { rows, error: null };
}

function daysAgo(days: number) {
  return new Date(Date.now() - days * 86400000).toISOString();
}

function dateKey(value: string | null | undefined) {
  return value ? String(value).slice(0, 10) : "";
}

function parsePage(value: string | null) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? Math.min(parsed, 10000)
    : 1;
}

function safeSearch(value: string | null) {
  return (value || "")
    .slice(0, 60)
    .replace(/[^\p{L}\p{N}@.+\-\s]/gu, "")
    .trim();
}

async function readConfig(client: Client) {
  const { data, error } = await client.from("app_config").select("key,value");
  if (error) return { config: null, error };
  const config = { ...DEFAULT_CONFIG };
  for (const row of data || []) {
    if (typeof row.key === "string" && typeof row.value === "string") {
      config[row.key] = row.value;
    }
  }
  return { config, error: null };
}

async function writeAudit(
  client: Client,
  userId: number | string | null,
  action: string,
  details: Record<string, unknown> = {},
  status = "success",
) {
  try {
    await client.from("audit_logs").insert({
      user_id: userId,
      action,
      module: "admin",
      details: JSON.stringify(details),
      status,
    });
  } catch {
    // Audit failures must not change the request result.
  }
}

async function handleLogin(
  request: Request,
  anonClient: Client,
  serviceClient: Client,
) {
  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    body = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    body = {};
  }

  const email = typeof body.email === "string" ? body.email.trim() : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (!email || !password) {
    return json({ error: "Email and password are required" }, 400);
  }
  if (!anonClient.auth) return json({ error: "Sign-in failed" }, 500);

  try {
    const { data, error } = await anonClient.auth.signInWithPassword({
      email,
      password,
    });
    if (error || !data?.user || !data?.session?.access_token) {
      await writeAudit(
        serviceClient,
        null,
        "admin_login_failed",
        { email: email.slice(0, 120) },
        "failure",
      );
      return json(
        { error: "Invalid credentials or no admin access." },
        401,
      );
    }

    const { data: profile, error: profileError } = await serviceClient
      .from("users")
      .select("id,name,email,is_admin")
      .eq("auth_user_id", data.user.id)
      .maybeSingle();
    if (profileError) return json({ error: "Sign-in failed" }, 500);
    if (!profile || !isAdmin(profile)) {
      await writeAudit(
        serviceClient,
        profile?.id ?? null,
        "admin_login_failed",
        { email: email.slice(0, 120) },
        "failure",
      );
      return json(
        { error: "Invalid credentials or no admin access." },
        401,
      );
    }

    await writeAudit(serviceClient, profile.id, "admin_login");
    return json({
      token: data.session.access_token,
      admin: {
        id: profile.id,
        name: profile.name,
        email: profile.email,
      },
    });
  } catch {
    return json({ error: "Sign-in failed" }, 500);
  }
}

async function overview(serviceClient: Client) {
  const now = new Date();
  const configResult = await readConfig(serviceClient);
  if (configResult.error) {
    return dbFailure("Could not load admin overview", configResult.error);
  }
  const inactiveDays = Math.max(
    1,
    Number.parseInt(configResult.config?.inactive_days || "30", 10) || 30,
  );
  const cutoff = (days: number) => daysAgo(days);
  const countRequests: Array<Promise<{ count: number; error: any }>> = [
    countRows(serviceClient, "app_installs"),
    countRows(
      serviceClient,
      "app_installs",
      (q) => q.gte("first_seen", cutoff(1)),
    ),
    countRows(
      serviceClient,
      "app_installs",
      (q) => q.gte("first_seen", cutoff(7)),
    ),
    countRows(
      serviceClient,
      "app_installs",
      (q) => q.gte("first_seen", cutoff(30)),
    ),
    countRows(
      serviceClient,
      "app_installs",
      (q) => q.gte("last_seen", cutoff(1)),
    ),
    countRows(
      serviceClient,
      "app_installs",
      (q) => q.gte("last_seen", cutoff(7)),
    ),
    countRows(
      serviceClient,
      "app_installs",
      (q) => q.gte("last_seen", cutoff(30)),
    ),
    countRows(
      serviceClient,
      "app_installs",
      (q) => q.lt("last_seen", cutoff(inactiveDays)),
    ),
    countRows(serviceClient, "users"),
    countRows(serviceClient, "users", (q) => q.gte("created_at", cutoff(7))),
    countRows(serviceClient, "users", (q) => q.gte("created_at", cutoff(30))),
    countRows(
      serviceClient,
      "audit_logs",
      (q) => q.eq("action", "login").gte("created_at", cutoff(7)),
    ),
    countRows(serviceClient, "staff_accounts"),
    countRows(serviceClient, "transactions"),
    countRows(serviceClient, "businesses"),
    countRows(serviceClient, "sales"),
    countRows(serviceClient, "business_transactions"),
    countRows(serviceClient, "farms"),
    countRows(serviceClient, "farm_seasons"),
    countRows(serviceClient, "animals"),
    countRows(serviceClient, "milk_production"),
    countRows(serviceClient, "generated_reports"),
    countRows(
      serviceClient,
      "audit_logs",
      (q) => q.in("action", ["login_failed"]).gte("created_at", cutoff(1)),
    ),
    countRows(
      serviceClient,
      "audit_logs",
      (q) => q.eq("action", "admin_login_failed").gte("created_at", cutoff(1)),
    ),
    countRows(
      serviceClient,
      "audit_logs",
      (q) => q.eq("action", "login_locked").gte("created_at", cutoff(1)),
    ),
  ];
  const results = await Promise.all(countRequests);
  const failed = results.find((result) => result.error);
  if (failed?.error) {
    return dbFailure("Could not load admin overview", failed.error);
  }

  const installs = results.slice(0, 8).map((result) => result.count);
  const users = results.slice(8, 13).map((result) => result.count);
  const records = results.slice(13, 22).map((result) => result.count);
  const installRows = await fetchAll(
    serviceClient,
    "app_installs",
    "app_version,version_code,platform,device_model",
  );
  if (installRows.error) {
    return dbFailure("Could not load admin overview", installRows.error);
  }

  const byVersion = new Map<
    string,
    { label: string; version_code: number; n: number }
  >();
  const byPlatform = new Map<string, { label: string; n: number }>();
  const byDevice = new Map<string, { label: string; n: number }>();
  for (const row of installRows.rows) {
    const version = row.app_version || "unknown";
    const versionCode = Number(row.version_code) || 0;
    const versionKey = `${version}\u0000${versionCode}`;
    const versionGroup = byVersion.get(versionKey) || {
      label: version,
      version_code: versionCode,
      n: 0,
    };
    versionGroup.n += 1;
    byVersion.set(versionKey, versionGroup);

    const platform = row.platform || "unknown";
    const platformGroup = byPlatform.get(platform) || { label: platform, n: 0 };
    platformGroup.n += 1;
    byPlatform.set(platform, platformGroup);

    if (row.platform === "android") {
      const device = row.device_model || "unknown";
      const deviceGroup = byDevice.get(device) || { label: device, n: 0 };
      deviceGroup.n += 1;
      byDevice.set(device, deviceGroup);
    }
  }
  const byVersionRows = [...byVersion.values()]
    .sort((a, b) => b.version_code - a.version_code || b.n - a.n)
    .slice(0, 12);
  const byPlatformRows = [...byPlatform.values()].sort((a, b) => b.n - a.n);
  const byDeviceRows = [...byDevice.values()]
    .sort((a, b) => b.n - a.n)
    .slice(0, 8);

  return json({
    generated_at: now.toISOString(),
    installs: {
      total: installs[0],
      new_today: installs[1],
      new_7d: installs[2],
      new_30d: installs[3],
      active_1d: installs[4],
      active_7d: installs[5],
      active_30d: installs[6],
      inactive: installs[7],
      inactive_days: inactiveDays,
    },
    by_version: byVersionRows,
    by_platform: byPlatformRows,
    by_device: byDeviceRows,
    users: {
      total: users[0],
      new_7d: users[1],
      new_30d: users[2],
      logged_in_7d: users[3],
      staff_accounts: users[4],
    },
    records: {
      personal_transactions: records[0],
      businesses: records[1],
      pos_sales: records[2],
      business_transactions: records[3],
      farms: records[4],
      farm_seasons: records[5],
      livestock: records[6],
      milk_records: records[7],
      reports_generated: records[8],
    },
    security: {
      failed_logins_24h: results[22].count,
      failed_admin_logins_24h: results[23].count,
      lockouts_24h: results[24].count,
    },
  });
}

async function series(serviceClient: Client, request: Request) {
  const query = new URL(request.url).searchParams;
  const rawDays = Number.parseInt(query.get("days") || "30", 10);
  const days = Math.min(
    180,
    Math.max(7, Number.isFinite(rawDays) ? rawDays : 30),
  );
  const startDate = new Date(Date.now() - (days - 1) * 86400000)
    .toISOString()
    .slice(0, 10);
  const startAt = `${startDate}T00:00:00.000Z`;

  const [installs, active, users] = await Promise.all([
    fetchAll(
      serviceClient,
      "app_installs",
      "first_seen",
      (q) => q.gte("first_seen", startAt),
    ),
    fetchAll(
      serviceClient,
      "app_daily_active",
      "day",
      (q) => q.gte("day", startDate),
    ),
    fetchAll(
      serviceClient,
      "users",
      "created_at",
      (q) => q.gte("created_at", startAt),
    ),
  ]);
  const failed = [installs, active, users].find((result) => result.error);
  if (failed?.error) {
    return dbFailure("Could not load admin series", failed.error);
  }

  const countByDay = (rows: any[], field: string) => {
    const counts: Record<string, number> = {};
    for (const row of rows) {
      const day = dateKey(row[field]);
      counts[day] = (counts[day] || 0) + 1;
    }
    return counts;
  };
  const newInstalls = countByDay(installs.rows, "first_seen");
  const activeInstalls = countByDay(active.rows, "day");
  const newUsers = countByDay(users.rows, "created_at");
  const data = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const day = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
    data.push({
      day,
      new_installs: newInstalls[day] || 0,
      active_installs: activeInstalls[day] || 0,
      new_users: newUsers[day] || 0,
    });
  }
  return json({ days, series: data });
}

async function installs(
  serviceClient: Client,
  request: Request,
) {
  const query = new URL(request.url).searchParams;
  const page = parsePage(query.get("page"));
  const offset = (page - 1) * 25;
  const configResult = await readConfig(serviceClient);
  if (configResult.error) {
    return dbFailure("Could not load installs", configResult.error);
  }
  const inactiveDays = Math.max(
    1,
    Number.parseInt(configResult.config?.inactive_days || "30", 10) || 30,
  );
  const search = safeSearch(query.get("q"));
  const status = query.get("status");
  const platform = query.get("platform");
  const inactiveCutoff = daysAgo(inactiveDays);
  const columns =
    "id,install_id,platform,app_version,version_code,device_model,os_version,user_id,first_seen,last_seen,open_count,users(name,email)";
  const addBaseFilters = (source: any) => {
    let filtered = source;
    if (status === "inactive") {
      filtered = filtered.lt("last_seen", inactiveCutoff);
    } else if (status === "active") {
      filtered = filtered.gte("last_seen", inactiveCutoff);
    }
    if (platform && ["android", "ios", "web"].includes(platform)) {
      filtered = filtered.eq("platform", platform);
    }
    return filtered;
  };
  let data: any[] = [];
  let total = 0;
  if (!search) {
    const result = await addBaseFilters(
      serviceClient.from("app_installs").select(columns, { count: "exact" }),
    )
      .order("last_seen", { ascending: false })
      .range(offset, offset + 24);
    if (result.error) return dbFailure("Could not load installs", result.error);
    data = result.data || [];
    total = result.count || 0;
  } else {
    const rootFilter =
      `device_model.ilike.%${search}%,app_version.ilike.%${search}%`;
    const result = await addBaseFilters(
      serviceClient.from("app_installs").select(columns, { count: "exact" }),
    )
      .or(rootFilter)
      .order("last_seen", { ascending: false })
      .range(0, offset + 24);
    if (result.error) {
      return dbFailure("Could not search installs", result.error);
    }

    const matchingUsers = await fetchAll(
      serviceClient,
      "users",
      "id",
      (q) => q.or(`name.ilike.%${search}%,email.ilike.%${search}%`),
    );
    if (matchingUsers.error) {
      return dbFailure("Could not search installs", matchingUsers.error);
    }
    const userIds = matchingUsers.rows.map((row) => row.id);
    const userChunks: any[][] = [];
    for (let index = 0; index < userIds.length; index += 100) {
      userChunks.push(userIds.slice(index, index + 100));
    }
    const userResults = await Promise.all(userChunks.map(async (ids) => {
      const [matches, overlap] = await Promise.all([
        addBaseFilters(
          serviceClient.from("app_installs").select(columns, {
            count: "exact",
          }),
        )
          .in("user_id", ids)
          .order("last_seen", { ascending: false })
          .range(0, offset + 24),
        addBaseFilters(
          serviceClient.from("app_installs").select("id", {
            count: "exact",
            head: true,
          }),
        )
          .in("user_id", ids)
          .or(rootFilter),
      ]);
      return { matches, overlap };
    }));
    const userError = userResults.find((entry) =>
      entry.matches.error || entry.overlap.error
    );
    if (userError?.matches.error) {
      return dbFailure("Could not search installs", userError.matches.error);
    }
    if (userError?.overlap.error) {
      return dbFailure("Could not search installs", userError.overlap.error);
    }
    const uniqueRows = new Map<string, any>();
    for (const row of result.data || []) uniqueRows.set(String(row.id), row);
    let userCount = 0;
    let overlapCount = 0;
    for (const entry of userResults) {
      userCount += entry.matches.count || 0;
      overlapCount += entry.overlap.count || 0;
      for (const row of entry.matches.data || []) {
        uniqueRows.set(String(row.id), row);
      }
    }
    total = (result.count || 0) + userCount - overlapCount;
    data = [...uniqueRows.values()]
      .sort((left, right) =>
        new Date(right.last_seen).getTime() - new Date(left.last_seen).getTime()
      )
      .slice(offset, offset + 25);
  }

  const installsRows = (data || []).map((row: any) => {
    const inactive = new Date(row.last_seen).getTime() <
      new Date(inactiveCutoff).getTime();
    const user = row.users || {};
    return {
      id: row.id,
      short_id: String(row.install_id || "").slice(0, 8),
      platform: row.platform,
      app_version: row.app_version,
      version_code: row.version_code,
      device_model: row.device_model,
      os_version: row.os_version,
      first_seen: row.first_seen,
      last_seen: row.last_seen,
      open_count: row.open_count,
      user_name: user.name || null,
      user_email: user.email || null,
      status: inactive ? "inactive" : "active",
    };
  });
  return json({
    page,
    pages: Math.max(1, Math.ceil(total / 25)),
    total,
    inactive_days: inactiveDays,
    installs: installsRows,
  });
}

async function users(serviceClient: Client, request: Request) {
  const query = new URL(request.url).searchParams;
  const page = parsePage(query.get("page"));
  const offset = (page - 1) * 25;
  const search = safeSearch(query.get("q"));
  let userQuery = serviceClient
    .from("users")
    .select("id,name,email,created_at,is_admin", { count: "exact" });
  if (search) {
    userQuery = userQuery.or(
      `name.ilike.%${search}%,email.ilike.%${search}%`,
    );
  }
  const { data, count, error } = await userQuery
    .order("created_at", { ascending: false })
    .range(offset, offset + 24);
  if (error) return dbFailure("Could not load admin users", error);

  const rows = data || [];
  const ids = rows.map((row: any) => row.id);
  const [logins, transactions, businesses, farms, animals, installRows] =
    ids.length
      ? await Promise.all([
        fetchAll(serviceClient, "audit_logs", "user_id,created_at", (q) =>
          q.in("user_id", ids).eq("action", "login")),
        fetchAll(serviceClient, "transactions", "user_id", (q) =>
          q.in("user_id", ids)),
        fetchAll(serviceClient, "businesses", "user_id", (q) =>
          q.in("user_id", ids)),
        fetchAll(serviceClient, "farms", "user_id", (q) =>
          q.in("user_id", ids)),
        fetchAll(serviceClient, "animals", "user_id", (q) =>
          q.in("user_id", ids)),
        fetchAll(serviceClient, "app_installs", "user_id", (q) =>
          q.in("user_id", ids)),
      ])
      : Array.from({ length: 6 }, () => ({ rows: [], error: null }));
  const failure = [
    logins,
    transactions,
    businesses,
    farms,
    animals,
    installRows,
  ]
    .find((result) => result.error);
  if (failure?.error) {
    return dbFailure("Could not load admin users", failure.error);
  }

  const lastLogin = new Map<string, string>();
  for (const row of logins.rows) {
    if (!row.user_id || !row.created_at) continue;
    const key = String(row.user_id);
    if (!lastLogin.has(key) || row.created_at > lastLogin.get(key)!) {
      lastLogin.set(key, row.created_at);
    }
  }
  const countByUser = (rows: any[]) => {
    const counts = new Map<string, number>();
    for (const row of rows) {
      if (row.user_id != null) {
        const key = String(row.user_id);
        counts.set(key, (counts.get(key) || 0) + 1);
      }
    }
    return counts;
  };
  const transactionCounts = countByUser(transactions.rows);
  const businessCounts = countByUser(businesses.rows);
  const farmCounts = countByUser(farms.rows);
  const animalCounts = countByUser(animals.rows);
  const installCounts = countByUser(installRows.rows);
  return json({
    page,
    pages: Math.max(1, Math.ceil((count || 0) / 25)),
    total: count || 0,
    users: rows.map((row: any) => {
      const id = String(row.id);
      return {
        id: row.id,
        name: row.name,
        email: row.email,
        created_at: row.created_at,
        is_admin: row.is_admin,
        last_login: lastLogin.get(id) || null,
        personal_records: transactionCounts.get(id) || 0,
        businesses: businessCounts.get(id) || 0,
        farms: farmCounts.get(id) || 0,
        livestock: animalCounts.get(id) || 0,
        installs: installCounts.get(id) || 0,
      };
    }),
  });
}

async function activity(serviceClient: Client) {
  const [auditResult, eventResult] = await Promise.all([
    serviceClient
      .from("audit_logs")
      .select("id,user_id,action,module,status,created_at")
      .order("id", { ascending: false })
      .limit(60),
    serviceClient
      .from("app_install_events")
      .select("id,install_id,event,app_version,created_at")
      .order("id", { ascending: false })
      .limit(30),
  ]);
  if (auditResult.error) {
    return dbFailure("Could not load admin activity", auditResult.error);
  }
  if (eventResult.error) {
    return dbFailure("Could not load admin activity", eventResult.error);
  }

  const auditRows = auditResult.data || [];
  const userIds = [
    ...new Set(
      auditRows.map((row: any) => row.user_id).filter((id: unknown) =>
        id != null
      ),
    ),
  ];
  let emailById = new Map<string, string>();
  if (userIds.length) {
    const { data, error } = await serviceClient
      .from("users")
      .select("id,email")
      .in("id", userIds);
    if (error) return dbFailure("Could not load admin activity", error);
    emailById = new Map(
      (data || []).map((row: any) => [String(row.id), row.email]),
    );
  }
  return json({
    audit: auditRows.map((row: any) => ({
      id: row.id,
      action: row.action,
      module: row.module,
      status: row.status,
      created_at: row.created_at,
      user_email: row.user_id == null
        ? null
        : emailById.get(String(row.user_id)) || null,
    })),
    install_events: (eventResult.data || []).map((row: any) => ({
      id: row.id,
      short_id: String(row.install_id || "").slice(0, 8),
      event: row.event,
      app_version: row.app_version,
      created_at: row.created_at,
    })),
  });
}

async function updateConfig(
  serviceClient: Client,
  request: Request,
  profile: AdminProfile,
) {
  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return json({ error: "A JSON object is required." }, 400);
    }
    body = parsed;
  } catch {
    return json({ error: "A valid JSON body is required." }, 400);
  }
  const updates: Record<string, string> = {};
  const errors: string[] = [];
  for (const key of Object.keys(CONFIG_RULES)) {
    if (body[key] === undefined) continue;
    const candidate = body[key];
    if (typeof candidate !== "string" && typeof candidate !== "number") {
      errors.push(key);
      continue;
    }
    const value = String(candidate).trim();
    if (!CONFIG_RULES[key](value)) errors.push(key);
    else updates[key] = value;
  }
  if (errors.length) {
    return json({ error: `Invalid value for: ${errors.join(", ")}` }, 400);
  }

  const current = await readConfig(serviceClient);
  if (current.error) {
    return dbFailure("Could not load app config", current.error);
  }
  const merged = { ...current.config, ...updates };
  if (Number(merged.min_version_code) > Number(merged.latest_version_code)) {
    return json({
      error: "The minimum version cannot be higher than the latest version.",
    }, 400);
  }

  const entries = Object.entries(updates).map(([key, value]) => ({
    key,
    value,
    updated_at: new Date().toISOString(),
  }));
  if (entries.length) {
    const { error } = await serviceClient
      .from("app_config")
      .upsert(entries, { onConflict: "key" });
    if (error) return dbFailure("Could not update app config", error);
  }
  await writeAudit(serviceClient, profile.id, "admin_config_update", updates);
  const result = await readConfig(serviceClient);
  if (result.error) return dbFailure("Could not load app config", result.error);
  return json({ config: result.config });
}

export async function handleAdminRequest(
  request: Request,
  path: string,
  serviceClient: Client,
  anonClient: Client,
  authUser: { id: string } | null,
  profile: AdminProfile | null,
): Promise<Response | null> {
  if (path !== "/admin" && !path.startsWith("/admin/")) return null;

  if (path === "/admin/login" && request.method === "POST") {
    return await handleLogin(request, anonClient, serviceClient);
  }

  if (!authUser) return json({ error: "Admin sign-in required." }, 401);
  if (!profile || !isAdmin(profile)) {
    return json({ error: "Admin access has been removed." }, 403);
  }

  if (path === "/admin/me" && request.method === "GET") {
    return json({
      admin: {
        id: profile.id,
        name: profile.name,
        email: profile.email,
        is_admin: profile.is_admin,
      },
    });
  }
  if (path === "/admin/overview" && request.method === "GET") {
    return await overview(serviceClient);
  }
  if (path === "/admin/series" && request.method === "GET") {
    return await series(serviceClient, request);
  }
  if (path === "/admin/installs" && request.method === "GET") {
    return await installs(serviceClient, request);
  }
  if (path === "/admin/users" && request.method === "GET") {
    return await users(serviceClient, request);
  }
  if (path === "/admin/activity" && request.method === "GET") {
    return await activity(serviceClient);
  }
  if (path === "/admin/config" && request.method === "GET") {
    const result = await readConfig(serviceClient);
    return result.error
      ? dbFailure("Could not load app config", result.error)
      : json({ config: result.config });
  }
  if (path === "/admin/config" && request.method === "PUT") {
    return await updateConfig(serviceClient, request, profile);
  }
  return null;
}
