import bcrypt from "npm:bcryptjs@2.4.3";
import { handleAgricultureRequest } from "./agriculture.ts";
import { handleCaptureRequest } from "./capture.ts";
import { handleLivestockRequest } from "./livestock.ts";
import { handlePosRequest } from "./pos.ts";

type Json = Record<string, unknown>;
type Client = any;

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

const fail = (error: string, status: number) => json({ error }, status);
const STAFF_AUTH_PREFIX = "supabase-auth:";
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,29}$/i;
const HIDDEN_KEYS = new Set([
  "cost_price",
  "unit_cost",
  "credit_limit",
  "password_hash",
  "purchase_price",
]);
const STAFF_ENTRY_TABLES = [
  "farm_inputs",
  "farm_outputs",
  "farm_labour",
  "milk_production",
  "egg_production",
  "feed_costs",
  "veterinary_records",
  "acaricide_records",
  "milk_sales",
  "livestock_sales",
];

const timezoneOffset = (() => {
  try {
    const parsed = Number(Deno.env.get("BUSINESS_TZ_OFFSET") || "3");
    return Number.isFinite(parsed) ? parsed : 3;
  } catch {
    return 3;
  }
})();

function localToday() {
  return new Date(Date.now() + timezoneOffset * 3600000)
    .toISOString()
    .slice(0, 10);
}

function localDayBounds() {
  const start = new Date(`${localToday()}T00:00:00.000Z`);
  start.setUTCHours(start.getUTCHours() - timezoneOffset);
  const end = new Date(start.getTime() + 86400000);
  return { start: start.toISOString(), end: end.toISOString() };
}

function parseId(value: string | undefined): number | null {
  if (!value || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

async function readBody(request: Request): Promise<Json> {
  try {
    const value = await request.json();
    return value && typeof value === "object" && !Array.isArray(value)
      ? value as Json
      : {};
  } catch {
    return {};
  }
}

function boolFlag(value: unknown, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return value === true || value === 1 || value === "1";
}

function redact(value: any): any {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    const result: Json = {};
    for (const [key, item] of Object.entries(value)) {
      if (!HIDDEN_KEYS.has(key)) result[key] = redact(item);
    }
    return result;
  }
  return value;
}

function pick(value: Json, keys: string[]): Json {
  const result: Json = {};
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      result[key] = value[key];
    }
  }
  return result;
}

function staffEmail(ownerId: number, username: string) {
  return `staff-${ownerId}-${username.toLowerCase()}@staff.invalid`;
}

function authId(passwordHash: unknown): string | null {
  if (typeof passwordHash !== "string") return null;
  const match = passwordHash.match(
    /^supabase-auth:([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i,
  );
  return match?.[1] || null;
}

function randomCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => alphabet[byte & 31]).join("");
}

async function uniqueCode(client: Client): Promise<string> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = randomCode();
    const [owners, businesses] = await Promise.all([
      client.from("users").select("id").eq("staff_code", code).limit(1),
      client.from("businesses").select("id").eq("staff_code", code).limit(1),
    ]);
    if (owners.error || businesses.error) throw new Error("code lookup failed");
    if (!(owners.data || []).length && !(businesses.data || []).length) {
      return code;
    }
  }
  throw new Error("could not generate a unique team code");
}

async function ensureOwnerCode(client: Client, ownerId: number) {
  const { data, error } = await client.from("users").select("staff_code")
    .eq("id", ownerId).maybeSingle();
  if (error) throw error;
  if (!data) return null;
  if (data.staff_code) return data.staff_code;
  const code = await uniqueCode(client);
  const update = await client.from("users").update({ staff_code: code })
    .eq("id", ownerId).is("staff_code", null).select("staff_code")
    .maybeSingle();
  if (update.error) throw update.error;
  if (update.data?.staff_code) return update.data.staff_code;
  const retry = await client.from("users").select("staff_code").eq(
    "id",
    ownerId,
  )
    .maybeSingle();
  if (retry.error) throw retry.error;
  return retry.data?.staff_code || code;
}

async function rotateOwnerCode(client: Client, ownerId: number) {
  const owner = await client.from("users").select("staff_code").eq(
    "id",
    ownerId,
  )
    .maybeSingle();
  if (owner.error) throw owner.error;
  if (!owner.data) return null;
  const businesses = await client.from("businesses").select("id,staff_code")
    .eq("user_id", ownerId);
  if (businesses.error) throw businesses.error;

  const nextOwnerCode = await uniqueCode(client);
  const nextBusinessCodes: Array<{ id: number; code: string }> = [];
  for (const business of businesses.data || []) {
    nextBusinessCodes.push({ id: business.id, code: await uniqueCode(client) });
  }

  const changedBusinesses: Array<{ id: number; oldCode: string | null }> = [];
  let ownerChanged = false;
  try {
    const changedOwner = await client.from("users").update({
      staff_code: nextOwnerCode,
    }).eq("id", ownerId);
    if (changedOwner.error) throw changedOwner.error;
    ownerChanged = true;
    for (const next of nextBusinessCodes) {
      const previous = (businesses.data || []).find((b: any) =>
        b.id === next.id
      );
      const result = await client.from("businesses").update({
        staff_code: next.code,
      }).eq("id", next.id).eq("user_id", ownerId);
      if (result.error) throw result.error;
      changedBusinesses.push({
        id: next.id,
        oldCode: previous?.staff_code ?? null,
      });
    }
    return nextOwnerCode;
  } catch {
    for (const changed of changedBusinesses.reverse()) {
      await client.from("businesses").update({ staff_code: changed.oldCode })
        .eq("id", changed.id).eq("user_id", ownerId);
    }
    if (ownerChanged) {
      await client.from("users").update({ staff_code: owner.data.staff_code })
        .eq("id", ownerId);
    }
    throw new Error("could not rotate team codes");
  }
}

async function ownedBusiness(
  client: Client,
  ownerId: number,
  businessId: number,
) {
  const result = await client.from("businesses").select(
    "id,user_id,name,type,location,staff_can_discount",
  ).eq("id", businessId).maybeSingle();
  if (result.error) return { status: 500, data: null };
  if (!result.data) return { status: 404, data: null };
  if (Number(result.data.user_id) !== ownerId) {
    return { status: 403, data: null };
  }
  return { status: 200, data: result.data };
}

async function resolveBusiness(
  client: Client,
  ownerId: number,
  requestedId: unknown,
) {
  if (requestedId !== undefined && requestedId !== null && requestedId !== "") {
    const businessId = parseId(String(requestedId));
    if (!businessId) return { status: 404, error: "Business not found" };
    const owned = await ownedBusiness(client, ownerId, businessId);
    if (owned.status !== 200) {
      return {
        status: owned.status,
        error: owned.status === 403 ? "Access denied" : "Business not found",
      };
    }
    return { status: 200, business: owned.data };
  }
  const result = await client.from("businesses")
    .select("id,user_id,name,staff_can_discount").eq("user_id", ownerId)
    .order("id");
  if (result.error) return { status: 500, error: "Failed to fetch businesses" };
  if (!result.data?.length) {
    return {
      status: 400,
      error: "Add a business first, or untick Business for this employee",
    };
  }
  if (result.data.length > 1) {
    return {
      status: 400,
      error: "Choose which business this employee works in",
    };
  }
  return { status: 200, business: result.data[0] };
}

async function accountRows(
  client: Client,
  ownerId: number,
  businessId?: number,
) {
  let query = client.from("staff_accounts").select(
    "id,owner_id,business_id,employee_id,display_name,username,is_active,failed_attempts,locked_until,last_login_at,created_at,can_business,can_farm,can_livestock",
  ).eq("owner_id", ownerId);
  if (businessId) query = query.eq("business_id", businessId);
  query = query.order("is_active", { ascending: false }).order("display_name");
  const result = await query;
  if (result.error) throw result.error;
  const accounts = result.data || [];
  if (!accounts.length) return [];

  const employeesById = new Map<number, any>();
  const branchesById = new Map<number, any>();
  const businessNames = new Map<number, string>();
  const businessIds = [
    ...new Set(accounts.map((a: any) => a.business_id).filter(Boolean)),
  ];
  if (businessIds.length) {
    const businesses = await client.from("businesses").select("id,name")
      .eq("user_id", ownerId).in("id", businessIds);
    if (businesses.error) throw businesses.error;
    for (const business of businesses.data || []) {
      businessNames.set(Number(business.id), business.name);
    }
    const employeeIds = accounts.map((a: any) => a.employee_id).filter(Boolean);
    if (employeeIds.length) {
      const employees = await client.from("employees")
        .select("id,business_id,name,phone,role,branch_id")
        .in("id", employeeIds).in("business_id", businessIds);
      if (employees.error) throw employees.error;
      for (const employee of employees.data || []) {
        employeesById.set(Number(employee.id), employee);
      }
    }
    const branches = await client.from("branches").select(
      "id,business_id,name,is_active,is_main",
    ).in("business_id", businessIds);
    if (branches.error) throw branches.error;
    for (const branch of branches.data || []) {
      branchesById.set(Number(branch.id), branch);
    }
  }

  const byId = new Map<number, any>();
  for (const account of accounts) {
    byId.set(Number(account.id), {
      ...account,
      can_business: !!account.can_business,
      can_farm: !!account.can_farm,
      can_livestock: !!account.can_livestock,
      is_active: !!account.is_active,
      is_locked: !!account.locked_until &&
        new Date(account.locked_until).getTime() > Date.now(),
      sales_count: 0,
      sales_total: 0,
      today_sales_count: 0,
      today_sales_total: 0,
      today_expenses_total: 0,
      today_field_entries: 0,
    });
  }
  const staffIds = [...byId.keys()];
  const { start, end } = localDayBounds();
  const sales = await client.from("sales").select(
    "recorded_by_staff_id,total,status,created_at",
  ).in("recorded_by_staff_id", staffIds);
  if (sales.error) throw sales.error;
  for (const sale of sales.data || []) {
    const account = byId.get(Number(sale.recorded_by_staff_id));
    if (!account || sale.status !== "completed") continue;
    account.sales_count++;
    account.sales_total += Number(sale.total || 0);
    if (sale.created_at >= start && sale.created_at < end) {
      account.today_sales_count++;
      account.today_sales_total += Number(sale.total || 0);
    }
  }
  const expenses = await client.from("business_transactions").select(
    "recorded_by_staff_id,amount,transaction_date",
  ).in("recorded_by_staff_id", staffIds);
  if (expenses.error) throw expenses.error;
  for (const expense of expenses.data || []) {
    if (String(expense.transaction_date || "").slice(0, 10) === localToday()) {
      const account = byId.get(Number(expense.recorded_by_staff_id));
      if (account) account.today_expenses_total += Number(expense.amount || 0);
    }
  }
  for (const table of STAFF_ENTRY_TABLES) {
    const entries = await client.from(table).select(
      "recorded_by_staff_id,created_at",
    ).in("recorded_by_staff_id", staffIds).gte("created_at", start)
      .lt("created_at", end);
    if (entries.error) throw entries.error;
    for (const entry of entries.data || []) {
      const account = byId.get(Number(entry.recorded_by_staff_id));
      if (account) account.today_field_entries++;
    }
  }
  return accounts.map((account: any) => {
    const employee = employeesById.get(Number(account.employee_id));
    const branch = employee?.branch_id
      ? branchesById.get(Number(employee.branch_id))
      : null;
    return {
      ...byId.get(Number(account.id)),
      business_name: businessNames.get(Number(account.business_id)) || null,
      employee_role: employee?.role || null,
      employee_phone: employee?.phone || null,
      branch_name: branch?.name || null,
    };
  });
}

async function createAuthUser(
  client: Client,
  ownerId: number,
  username: string,
  password: string,
  accountId?: number,
  sessionVersion = 1,
) {
  const result = await client.auth.admin.createUser({
    email: staffEmail(ownerId, username),
    password,
    email_confirm: true,
    app_metadata: {
      staff: true,
      staff_owner_id: ownerId,
      staff_account_id: accountId ?? null,
      staff_session_version: sessionVersion,
    },
  });
  if (result.error || !result.data?.user) {
    return { error: result.error || true };
  }
  return { user: result.data.user };
}

async function updateAuthMetadata(
  client: Client,
  user: any,
  ownerId: number,
  accountId: number,
  sessionVersion: number,
) {
  const result = await client.auth.admin.updateUserById(user.id, {
    app_metadata: {
      ...(user.app_metadata || {}),
      staff: true,
      staff_owner_id: ownerId,
      staff_account_id: accountId,
      staff_session_version: sessionVersion,
    },
  });
  if (result.error) throw result.error;
}

async function removeAuthUser(client: Client, userId: string | null) {
  if (!userId) return;
  try {
    await client.auth.admin.deleteUser(userId);
  } catch {
    // The staff row is always removed or revoked before cleanup is attempted.
  }
}

async function createAccount(
  client: Client,
  ownerId: number,
  input: Json,
  defaults: Json = {},
) {
  const displayName = String(input.display_name || "").trim();
  const username = String(input.username || "").trim();
  const password = typeof input.password === "string" ? input.password : "";
  if (!displayName) return { error: "Employee name is required", status: 400 };
  if (!USERNAME_RE.test(username)) {
    return {
      error:
        "Username must be 3-30 letters, numbers, dots, dashes or underscores",
      status: 400,
    };
  }
  if (password.length < 6) {
    return { error: "Password must be at least 6 characters", status: 400 };
  }
  if (password.toLowerCase() === username.toLowerCase()) {
    return {
      error: "Password cannot be the same as the username",
      status: 400,
    };
  }
  const usernames = await client.from("staff_accounts").select("username")
    .eq("owner_id", ownerId);
  if (usernames.error) {
    return { error: "Failed to check usernames", status: 500 };
  }
  if (
    (usernames.data || []).some((a: any) =>
      String(a.username).toLowerCase() === username.toLowerCase()
    )
  ) {
    return { error: "That username is already taken", status: 409 };
  }

  const canBusiness = boolFlag(
    input.can_business,
    boolFlag(defaults.can_business, false),
  );
  const canFarm = boolFlag(input.can_farm, false);
  const canLivestock = boolFlag(input.can_livestock, false);
  if (!canBusiness && !canFarm && !canLivestock) {
    return {
      error: "Choose at least one section this employee can work in",
      status: 400,
    };
  }

  let business: any = null;
  if (canBusiness) {
    const resolved = await resolveBusiness(
      client,
      ownerId,
      input.business_id || defaults.business_id,
    );
    if (resolved.status !== 200) {
      return { error: resolved.error, status: resolved.status };
    }
    business = resolved.business;
  }

  let employeeId: number | null = null;
  if (business && input.employee_id) {
    const employee = await client.from("employees").select("id")
      .eq("id", input.employee_id).eq("business_id", business.id).maybeSingle();
    if (employee.error) {
      return { error: "Failed to load employee record", status: 500 };
    }
    if (!employee.data) {
      return { error: "Employee record not found", status: 404 };
    }
    const linked = await client.from("staff_accounts").select("id")
      .eq("employee_id", employee.data.id).limit(1);
    if (linked.error) {
      return { error: "Failed to check employee login", status: 500 };
    }
    if (linked.data?.length) {
      return { error: "That employee already has a login", status: 409 };
    }
    employeeId = Number(employee.data.id);
  }
  let branchId: number | null = null;
  if (business && input.branch_id) {
    const branch = await client.from("branches").select("id")
      .eq("id", input.branch_id).eq("business_id", business.id).maybeSingle();
    if (branch.error) return { error: "Failed to check branch", status: 500 };
    if (!branch.data) {
      return { error: "Branch not found for this business", status: 400 };
    }
    branchId = Number(branch.data.id);
  }

  const auth = await createAuthUser(
    client,
    ownerId,
    username,
    password,
    undefined,
    1,
  );
  if (!auth.user) {
    return { error: "Could not create employee sign-in", status: 409 };
  }

  let createdEmployeeId: number | null = null;
  let accountId: number | null = null;
  try {
    if (business && !employeeId) {
      const insertedEmployee = await client.from("employees").insert({
        business_id: business.id,
        branch_id: branchId,
        name: displayName,
        phone: input.phone || null,
        role: input.role || "cashier",
      }).select("id").single();
      if (insertedEmployee.error) throw insertedEmployee.error;
      employeeId = Number(insertedEmployee.data.id);
      createdEmployeeId = employeeId;
    }
    const insertedAccount = await client.from("staff_accounts").insert({
      owner_id: ownerId,
      business_id: business?.id ?? null,
      employee_id: employeeId,
      display_name: displayName,
      username,
      password_hash: `${STAFF_AUTH_PREFIX}${auth.user.id}`,
      can_business: canBusiness ? 1 : 0,
      can_farm: canFarm ? 1 : 0,
      can_livestock: canLivestock ? 1 : 0,
    }).select("id").single();
    if (insertedAccount.error) throw insertedAccount.error;
    accountId = Number(insertedAccount.data.id);
    await updateAuthMetadata(client, auth.user, ownerId, accountId, 1);
    return { id: accountId };
  } catch {
    if (accountId) {
      await client.from("staff_accounts").delete().eq("id", accountId)
        .eq("owner_id", ownerId);
    }
    if (createdEmployeeId) {
      await client.from("employees").delete().eq("id", createdEmployeeId)
        .eq("business_id", business.id);
    }
    await removeAuthUser(client, auth.user.id);
    return { error: "Could not create employee account", status: 500 };
  }
}

async function getOwnedAccount(
  client: Client,
  ownerId: number,
  accountId: number,
) {
  const result = await client.from("staff_accounts").select("*")
    .eq("id", accountId).eq("owner_id", ownerId).maybeSingle();
  if (result.error) return { status: 500, account: null };
  if (!result.data) return { status: 404, account: null };
  return { status: 200, account: result.data };
}

async function updateAccount(
  client: Client,
  ownerId: number,
  account: any,
  input: Json,
) {
  const name = input.display_name === undefined
    ? account.display_name
    : String(input.display_name).trim();
  if (!name) return { error: "Employee name is required", status: 400 };
  const canBusiness = boolFlag(input.can_business, !!account.can_business);
  const canFarm = boolFlag(input.can_farm, !!account.can_farm);
  const canLivestock = boolFlag(input.can_livestock, !!account.can_livestock);
  if (!canBusiness && !canFarm && !canLivestock) {
    return {
      error:
        "Choose at least one section this employee can work in. To stop them working, disable the login instead.",
      status: 400,
    };
  }
  let businessId = account.business_id ? Number(account.business_id) : null;
  let employeeId = account.employee_id ? Number(account.employee_id) : null;
  let newEmployeeId: number | null = null;
  if (canBusiness) {
    const resolved = await resolveBusiness(
      client,
      ownerId,
      input.business_id || account.business_id,
    );
    if (resolved.status !== 200) {
      return { error: resolved.error, status: resolved.status };
    }
    const business = resolved.business;
    businessId = Number(business.id);
    if (businessId !== Number(account.business_id)) employeeId = null;
    if (!employeeId) {
      const created = await client.from("employees").insert({
        business_id: businessId,
        name,
        role: "cashier",
      }).select("id").single();
      if (created.error) {
        return { error: "Could not update employee record", status: 500 };
      }
      employeeId = Number(created.data.id);
      newEmployeeId = employeeId;
    }
  }

  const isActive = boolFlag(input.is_active, !!account.is_active);
  const changedAccess = isActive !== !!account.is_active ||
    canBusiness !== !!account.can_business ||
    canFarm !== !!account.can_farm ||
    canLivestock !== !!account.can_livestock ||
    businessId !== (account.business_id ? Number(account.business_id) : null);
  const updates: Json = {
    display_name: name,
    is_active: isActive ? 1 : 0,
    can_business: canBusiness ? 1 : 0,
    can_farm: canFarm ? 1 : 0,
    can_livestock: canLivestock ? 1 : 0,
    business_id: businessId,
    employee_id: employeeId,
  };
  if (input.unlock) {
    updates.failed_attempts = 0;
    updates.locked_until = null;
  }
  if (changedAccess) {
    updates.session_version = Number(account.session_version || 1) + 1;
  }
  const result = await client.from("staff_accounts").update(updates)
    .eq("id", account.id).eq("owner_id", ownerId).select("id").maybeSingle();
  if (result.error || !result.data) {
    if (newEmployeeId) {
      await client.from("employees").delete().eq("id", newEmployeeId);
    }
    return { error: "Could not update employee account", status: 500 };
  }
  if (changedAccess) {
    const userId = authId(account.password_hash);
    if (userId) {
      const authUser = await client.auth.admin.getUserById(userId);
      if (!authUser.error && authUser.data?.user) {
        try {
          await updateAuthMetadata(
            client,
            authUser.data.user,
            ownerId,
            Number(account.id),
            Number(updates.session_version),
          );
        } catch {
          // The database version check already invalidates existing employee tokens.
        }
      }
    }
  }
  return { id: Number(account.id) };
}

async function entryExists(client: Client, staffId: number) {
  const [sales, transactions, ...field] = await Promise.all([
    client.from("sales").select("id").eq("recorded_by_staff_id", staffId).limit(
      1,
    ),
    client.from("business_transactions").select("id")
      .eq("recorded_by_staff_id", staffId).limit(1),
    ...STAFF_ENTRY_TABLES.map((table) =>
      client.from(table).select("id").eq("recorded_by_staff_id", staffId).limit(
        1,
      )
    ),
  ]);
  return [sales, transactions, ...field].some((result: any) =>
    result.error || result.data?.length
  );
}

async function removeAccount(client: Client, ownerId: number, account: any) {
  const hasEntries = await entryExists(client, Number(account.id));
  if (hasEntries) {
    const result = await client.from("staff_accounts").update({
      is_active: 0,
      session_version: Number(account.session_version || 1) + 1,
    }).eq("id", account.id).eq("owner_id", ownerId);
    if (result.error) {
      return { error: "Could not deactivate employee account", status: 500 };
    }
    return { success: true, deactivated: true };
  }
  const result = await client.from("staff_accounts").delete().eq(
    "id",
    account.id,
  )
    .eq("owner_id", ownerId);
  if (result.error) {
    return { error: "Could not remove employee account", status: 500 };
  }
  await removeAuthUser(client, authId(account.password_hash));
  return { success: true };
}

async function activityFeed(
  client: Client,
  ownerId: number,
  params: URLSearchParams,
  businessId?: number,
) {
  const rawLimit = Number.parseInt(params.get("limit") || "50", 10);
  const limit = Math.min(Math.max(rawLimit || 50, 1), 200);
  let query = client.from("staff_activity").select("*").eq("owner_id", ownerId);
  let latestQuery = client.from("staff_activity").select("id")
    .eq("owner_id", ownerId).order("id", { ascending: false }).limit(1);
  if (businessId) {
    query = query.eq("business_id", businessId);
    latestQuery = latestQuery.eq("business_id", businessId);
  }
  const staffId = parseId(params.get("staff_id") || undefined);
  const sinceId = parseId(params.get("since_id") || undefined);
  if (params.has("staff_id")) {
    if (!staffId) return { error: "Invalid staff_id", status: 400 };
    query = query.eq("staff_id", staffId);
  }
  if (sinceId) query = query.gt("id", sinceId);
  const [entries, latest] = await Promise.all([
    query.order("id", { ascending: false }).limit(limit),
    latestQuery,
  ]);
  if (entries.error || latest.error) {
    return { error: "Failed to fetch staff activity", status: 500 };
  }
  return {
    activity: entries.data || [],
    latest_id: latest.data?.[0]?.id || 0,
  };
}

function getBearer(request: Request) {
  const header = request.headers.get("Authorization") || "";
  return header.startsWith("Bearer ") ? header.slice(7) : "";
}

function decodeClaims(token: string): any {
  try {
    const payload = token.split(".")[1];
    if (!payload) return null;
    const padded = payload.replace(/-/g, "+").replace(/_/g, "/");
    const decoded = atob(padded + "=".repeat((4 - padded.length % 4) % 4));
    return JSON.parse(decoded);
  } catch {
    return null;
  }
}

async function employeePrincipal(
  request: Request,
  client: Client,
  authClient: Client,
) {
  const token = getBearer(request);
  if (!token) return { status: 401, error: "Employee sign-in required." };
  const verified = await authClient.auth.getUser(token);
  if (verified.error || !verified.data?.user) {
    return {
      status: 401,
      error: "Your session is invalid. Please sign in again.",
    };
  }
  const claims = decodeClaims(token);
  const metadata = claims?.app_metadata;
  const accountId = parseId(String(metadata?.staff_account_id || ""));
  const ownerId = parseId(String(metadata?.staff_owner_id || ""));
  const sessionVersion = Number(metadata?.staff_session_version);
  if (
    !accountId || !ownerId || !Number.isSafeInteger(sessionVersion) ||
    metadata?.staff !== true
  ) {
    return { status: 403, error: "This is only for employee accounts." };
  }
  const result = await client.from("staff_accounts").select("*").eq(
    "id",
    accountId,
  )
    .eq("owner_id", ownerId).maybeSingle();
  if (result.error) {
    return { status: 500, error: "Could not check employee access." };
  }
  const account = result.data;
  if (
    !account || !account.is_active ||
    Number(account.session_version) !== sessionVersion ||
    authId(account.password_hash) !== verified.data.user.id
  ) {
    return {
      status: 401,
      error:
        "Your account was disabled or its password changed. Please sign in again.",
      code: "staff_revoked",
    };
  }
  const business = account.business_id
    ? await client.from("businesses").select("id,user_id,staff_can_discount")
      .eq("id", account.business_id).eq("user_id", ownerId).maybeSingle()
    : { data: null, error: null };
  if (business.error) {
    return { status: 500, error: "Could not check employee access." };
  }
  const modules = {
    business: !!(account.can_business && business.data),
    farm: !!account.can_farm,
    livestock: !!account.can_livestock,
  };
  if (!modules.business && !modules.farm && !modules.livestock) {
    return {
      status: 401,
      error:
        "This account no longer has access to anything. Please contact the owner.",
      code: "staff_revoked",
    };
  }
  return {
    status: 200,
    account,
    ownerId,
    authUser: verified.data.user,
    business: business.data,
    modules,
  };
}

async function recordActivity(
  client: Client,
  account: any,
  action: string,
  summary: string,
) {
  try {
    await client.from("staff_activity").insert({
      owner_id: account.owner_id,
      business_id: account.business_id,
      staff_id: account.id,
      staff_name: account.display_name,
      action,
      summary,
    });
  } catch {
    // An activity feed outage must not expose credentials or change access decisions.
  }
}

async function subscriptionExpired(client: Client, ownerId: number) {
  const result = await client.from("user_subscriptions").select("end_date")
    .eq("user_id", ownerId).eq("status", "active")
    .order("start_date", { ascending: false }).limit(1);
  if (result.error) return null;
  const subscription = result.data?.[0];
  return !!subscription?.end_date &&
    new Date(subscription.end_date).getTime() < Date.now();
}

async function staffLogin(
  request: Request,
  client: Client,
  authClient: Client,
) {
  const input = await readBody(request);
  const code = String(input.business_code || input.team_code || "")
    .toUpperCase().replace(/[^A-Z0-9]/g, "");
  const username = String(input.username || "").trim();
  const password = typeof input.password === "string" ? input.password : "";
  if (!code || !username || !password) {
    return fail("Team code, username and password are required", 400);
  }

  let ownerId: number | null = null;
  const owner = await client.from("users").select("id").eq("staff_code", code)
    .maybeSingle();
  if (owner.error) return fail("Could not verify team code", 500);
  if (owner.data) ownerId = Number(owner.data.id);
  if (!ownerId) {
    const business = await client.from("businesses").select("user_id")
      .eq("staff_code", code).maybeSingle();
    if (business.error) return fail("Could not verify team code", 500);
    if (business.data) ownerId = Number(business.data.user_id);
  }

  let account: any = null;
  if (ownerId) {
    const accounts = await client.from("staff_accounts").select("*")
      .eq("owner_id", ownerId);
    if (accounts.error) {
      return fail("Could not sign in. Please try again.", 500);
    }
    account = (accounts.data || []).find((row: any) =>
      String(row.username).toLowerCase() === username.toLowerCase()
    ) || null;
  }
  const badLogin = () => fail("Wrong team code, username or password", 401);
  if (
    account?.locked_until &&
    new Date(account.locked_until).getTime() > Date.now()
  ) {
    const minutes = Math.max(
      1,
      Math.ceil(
        (new Date(account.locked_until).getTime() - Date.now()) / 60000,
      ),
    );
    return fail(
      `Too many wrong attempts. Try again in ${minutes} minute${
        minutes === 1 ? "" : "s"
      }.`,
      429,
    );
  }

  let valid = false;
  let verifiedSession: any = null;
  const authUserId = authId(account?.password_hash);
  if (account && authUserId) {
    const signedIn = await authClient.auth.signInWithPassword({
      email: staffEmail(ownerId!, account.username),
      password,
    });
    valid = !signedIn.error && !!signedIn.data?.session &&
      !!signedIn.data?.user &&
      signedIn.data.user.id === authUserId;
    if (valid) verifiedSession = signedIn.data;
    if (valid) {
      const appMetadata = signedIn.data.user.app_metadata || {};
      if (
        Number(appMetadata.staff_account_id) !== Number(account.id) ||
        Number(appMetadata.staff_owner_id) !== Number(account.owner_id) ||
        Number(appMetadata.staff_session_version) !==
          Number(account.session_version)
      ) {
        return fail("Could not establish a secure employee session", 500);
      }
    }
  } else if (
    account && typeof account.password_hash === "string" &&
    /^\$2[aby]\$/.test(account.password_hash)
  ) {
    valid = await bcrypt.compare(password, account.password_hash);
    if (valid) {
      const legacyPasswordHash = account.password_hash;
      const migrated = await createAuthUser(
        client,
        Number(account.owner_id),
        account.username,
        password,
        Number(account.id),
        Number(account.session_version || 1),
      );
      if (!migrated.user) {
        return fail("Could not establish a secure employee session", 500);
      }
      const saved = await client.from("staff_accounts").update({
        password_hash: `${STAFF_AUTH_PREFIX}${migrated.user.id}`,
      }).eq("id", account.id).eq("owner_id", account.owner_id);
      if (saved.error) {
        await removeAuthUser(client, migrated.user.id);
        return fail("Could not establish a secure employee session", 500);
      }
      account.password_hash = `${STAFF_AUTH_PREFIX}${migrated.user.id}`;
      try {
        await updateAuthMetadata(
          client,
          migrated.user,
          Number(account.owner_id),
          Number(account.id),
          Number(account.session_version || 1),
        );
      } catch {
        await client.from("staff_accounts").update({
          password_hash: legacyPasswordHash,
        }).eq("id", account.id);
        await removeAuthUser(client, migrated.user.id);
        return fail("Could not establish a secure employee session", 500);
      }
      const signedIn = await authClient.auth.signInWithPassword({
        email: staffEmail(Number(account.owner_id), account.username),
        password,
      });
      if (signedIn.error || !signedIn.data?.session) return badLogin();
      const result = await finishLogin(client, account, signedIn.data);
      return result;
    }
  } else {
    await authClient.auth.signInWithPassword({
      email: staffEmail(ownerId || 0, username),
      password,
    });
  }
  if (!account || !valid) {
    if (account) {
      const attempts = Number(account.failed_attempts || 0) + 1;
      const locked = attempts >= 5;
      const update = await client.from("staff_accounts").update({
        failed_attempts: locked ? 0 : attempts,
        locked_until: locked
          ? new Date(Date.now() + 15 * 60000).toISOString()
          : account.locked_until,
      }).eq("id", account.id).eq("owner_id", account.owner_id);
      await recordActivity(
        client,
        account,
        "login_failed",
        locked
          ? "Account locked for 15 minutes after wrong passwords"
          : "Wrong password",
      );
      if (update.error) {
        return fail("Could not sign in. Please try again.", 500);
      }
      if (locked) {
        return fail("Too many wrong attempts. Try again in 15 minutes.", 429);
      }
    }
    return badLogin();
  }
  if (!account.is_active) {
    return fail(
      "This account has been disabled. Please contact the owner.",
      403,
    );
  }
  const expired = await subscriptionExpired(client, Number(account.owner_id));
  if (expired === null) return fail("Could not verify employee access", 500);
  if (expired) {
    return fail(
      "This subscription has expired. Please contact the owner.",
      403,
    );
  }
  const business = account.business_id
    ? await client.from("businesses").select("id,user_id,name")
      .eq("id", account.business_id).eq("user_id", account.owner_id)
      .maybeSingle()
    : { data: null, error: null };
  if (business.error) return fail("Could not verify employee access", 500);
  const modules = {
    business: !!(account.can_business && business.data),
    farm: !!account.can_farm,
    livestock: !!account.can_livestock,
  };
  if (!modules.business && !modules.farm && !modules.livestock) {
    return fail(
      "This account has no access to anything yet. Please contact the owner.",
      403,
    );
  }
  const lastLogin = await client.from("staff_accounts").update({
    failed_attempts: 0,
    locked_until: null,
    last_login_at: new Date().toISOString(),
  }).eq("id", account.id).eq("owner_id", account.owner_id);
  if (lastLogin.error) return fail("Could not sign in. Please try again.", 500);
  await recordActivity(client, account, "login", "Signed in");

  const signedIn = verifiedSession
    ? { data: verifiedSession, error: null }
    : await authClient.auth.signInWithPassword({
      email: staffEmail(Number(account.owner_id), account.username),
      password,
    });
  if (signedIn.error || !signedIn.data?.session) return badLogin();
  return json({
    message: "Login successful",
    token: signedIn.data.session.access_token,
    user: {
      id: account.id,
      name: account.display_name,
      role: "staff",
      business_id: modules.business ? business.data.id : null,
      business_name: modules.business ? business.data.name : null,
      employee_id: account.employee_id || null,
      modules,
    },
  });
}

async function finishLogin(client: Client, account: any, signedIn: any) {
  if (!account.is_active) {
    return fail(
      "This account has been disabled. Please contact the owner.",
      403,
    );
  }
  const expired = await subscriptionExpired(client, Number(account.owner_id));
  if (expired === null) return fail("Could not verify employee access", 500);
  if (expired) {
    return fail(
      "This subscription has expired. Please contact the owner.",
      403,
    );
  }
  const business = account.business_id
    ? await client.from("businesses").select("id,name,user_id")
      .eq("id", account.business_id).eq("user_id", account.owner_id)
      .maybeSingle()
    : { data: null, error: null };
  if (business.error) return fail("Could not verify employee access", 500);
  const modules = {
    business: !!(account.can_business && business.data),
    farm: !!account.can_farm,
    livestock: !!account.can_livestock,
  };
  if (!modules.business && !modules.farm && !modules.livestock) {
    return fail(
      "This account has no access to anything yet. Please contact the owner.",
      403,
    );
  }
  const changed = await client.from("staff_accounts").update({
    failed_attempts: 0,
    locked_until: null,
    last_login_at: new Date().toISOString(),
  }).eq("id", account.id).eq("owner_id", account.owner_id);
  if (changed.error) return fail("Could not sign in. Please try again.", 500);
  await recordActivity(client, account, "login", "Signed in");
  return json({
    message: "Login successful",
    token: signedIn.session.access_token,
    user: {
      id: account.id,
      name: account.display_name,
      role: "staff",
      business_id: modules.business ? business.data.id : null,
      business_name: modules.business ? business.data.name : null,
      employee_id: account.employee_id || null,
      modules,
    },
  });
}

async function myEntries(
  client: Client,
  principal: any,
  moduleFilter: string | null,
) {
  const wanted = ["farm", "livestock"].filter((module) =>
    principal.modules[module] && (!moduleFilter || moduleFilter === module)
  );
  const entries: any[] = [];
  const { start, end } = localDayBounds();
  const specs: Record<
    string,
    Array<{
      table: string;
      kind: string;
      direction: string | null;
      columns: string;
      title: (row: any) => string;
      detail: (row: any) => string;
      amount: (row: any) => unknown;
    }>
  > = {
    farm: [
      {
        table: "farm_inputs",
        kind: "farm_input",
        direction: "out",
        columns: "id,created_at,input_type,description,total_cost",
        title: (r) =>
          `${r.input_type || "Farm expense"}${
            r.description ? ` - ${r.description}` : ""
          }`,
        detail: () => "",
        amount: (r) => r.total_cost,
      },
      {
        table: "farm_labour",
        kind: "farm_labour",
        direction: "out",
        columns: "id,created_at,worker_name,task_type,total_wage",
        title: (r) => `${r.worker_name || ""} - ${r.task_type || ""}`.trim(),
        detail: () => "",
        amount: (r) => r.total_wage,
      },
      {
        table: "farm_outputs",
        kind: "farm_sale",
        direction: "in",
        columns: "id,created_at,output_type,description,total_value",
        title: (r) =>
          `${r.output_type || "Produce"}${
            r.description ? ` - ${r.description}` : ""
          }`,
        detail: () => "",
        amount: (r) => r.total_value,
      },
    ],
    livestock: [
      {
        table: "milk_production",
        kind: "milk",
        direction: null,
        columns: "id,created_at,total_yield",
        title: (r) => `Milk ${r.total_yield} L`,
        detail: () => "",
        amount: () => null,
      },
      {
        table: "egg_production",
        kind: "eggs",
        direction: null,
        columns: "id,created_at,eggs_collected",
        title: (r) => `Eggs ${r.eggs_collected}`,
        detail: () => "",
        amount: () => null,
      },
      {
        table: "feed_costs",
        kind: "feed",
        direction: "out",
        columns: "id,created_at,feed_type,total_cost",
        title: (r) => `Feed - ${r.feed_type || ""}`,
        detail: () => "",
        amount: (r) => r.total_cost,
      },
      {
        table: "veterinary_records",
        kind: "vet",
        direction: "out",
        columns: "id,created_at,diagnosis,treatment,cost",
        title: (r) => `Vet - ${r.diagnosis || r.treatment || "visit"}`,
        detail: () => "",
        amount: (r) => r.cost,
      },
      {
        table: "acaricide_records",
        kind: "acaricide",
        direction: "out",
        columns: "id,created_at,product_name,total_cost",
        title: (r) => `Acaricide - ${r.product_name || ""}`,
        detail: () => "",
        amount: (r) => r.total_cost,
      },
      {
        table: "milk_sales",
        kind: "milk_sale",
        direction: "in",
        columns: "id,created_at,quantity_liters,buyer_name,total_revenue",
        title: (r) => `Milk sale ${r.quantity_liters} L`,
        detail: (r) => r.buyer_name || "",
        amount: (r) => r.total_revenue,
      },
      {
        table: "livestock_sales",
        kind: "livestock_sale",
        direction: "in",
        columns: "id,created_at,product_type,quantity,buyer_name,total_revenue",
        title: (r) => `Sold ${r.product_type} x ${r.quantity}`,
        detail: (r) => r.buyer_name || "",
        amount: (r) => r.total_revenue,
      },
    ],
  };

  for (const module of wanted) {
    for (const spec of specs[module]) {
      const result = await client.from(spec.table).select(spec.columns)
        .eq("recorded_by_staff_id", principal.account.id)
        .gte("created_at", start).lt("created_at", end)
        .order("id", { ascending: false }).limit(50);
      if (result.error) return { error: "Could not load employee entries" };
      for (const row of result.data || []) {
        entries.push({
          id: row.id,
          module,
          kind: spec.kind,
          direction: spec.direction,
          title: spec.title(row),
          detail: spec.detail(row),
          amount: spec.amount(row),
          created_at: row.created_at,
        });
      }
    }
  }
  entries.sort((a, b) =>
    String(b.created_at).localeCompare(String(a.created_at)) ||
    Number(b.id) - Number(a.id)
  );
  return { entries: entries.slice(0, 60) };
}

type StaffRecordSpec = {
  table: string;
  key: string;
  action: string;
  summary: (row: any) => string;
  amount: (row: any) => number | null;
};

const STAFF_RECORDS: Record<string, StaffRecordSpec> = {
  farm_input: {
    table: "farm_inputs",
    key: "input",
    action: "farm_input",
    summary: (row) =>
      `Farm expense: ${
        [row.input_type, row.description].filter(Boolean).join(", ")
      }`,
    amount: (row) => Number(row.total_cost || 0),
  },
  farm_labour: {
    table: "farm_labour",
    key: "labour",
    action: "farm_labour",
    summary: (row) =>
      `Farm labour: ${
        [row.worker_name, row.task_type].filter(Boolean).join(", ")
      }`,
    amount: (row) => Number(row.total_wage || 0),
  },
  farm_sale: {
    table: "farm_outputs",
    key: "output",
    action: "farm_sale",
    summary: (row) => {
      const quantity = row.quantity &&
        `${row.quantity} ${row.unit || ""}`.trim();
      return `Farm produce: ${
        [row.output_type, row.description, quantity].filter(Boolean).join(", ")
      }`;
    },
    amount: (row) => Number(row.total_value || 0),
  },
  milk: {
    table: "milk_production",
    key: "record",
    action: "milk",
    summary: (row) => `Milk yield ${row.total_yield} L`,
    amount: () => null,
  },
  eggs: {
    table: "egg_production",
    key: "record",
    action: "eggs",
    summary: (row) =>
      `Eggs collected ${row.eggs_collected}${
        row.broken ? ` (${row.broken} broken)` : ""
      }`,
    amount: () => null,
  },
  feed: {
    table: "feed_costs",
    key: "feed_cost",
    action: "feed",
    summary: (row) =>
      `Feed: ${[row.feed_type, row.description].filter(Boolean).join(", ")}`,
    amount: (row) => Number(row.total_cost || 0),
  },
  vet: {
    table: "veterinary_records",
    key: "vet_record",
    action: "vet",
    summary: (row) =>
      `Vet: ${[row.diagnosis, row.treatment].filter(Boolean).join(", ")}`,
    amount: (row) => Number(row.cost || 0),
  },
  acaricide: {
    table: "acaricide_records",
    key: "acaricide_record",
    action: "acaricide",
    summary: (row) => `Acaricide: ${row.product_name || ""}`,
    amount: (row) => Number(row.total_cost || 0),
  },
  milk_sale: {
    table: "milk_sales",
    key: "sale",
    action: "milk_sale",
    summary: (row) =>
      `Milk sale ${row.quantity_liters} L at KSh ${
        Number(row.price_per_liter || 0).toLocaleString("en-KE", {
          maximumFractionDigits: 2,
        })
      }`,
    amount: (row) => Number(row.total_revenue || 0),
  },
  livestock_sale: {
    table: "livestock_sales",
    key: "sale",
    action: "livestock_sale",
    summary: (row) => `Livestock sale: ${row.product_type} x ${row.quantity}`,
    amount: (row) => Number(row.total_revenue || 0),
  },
};

function clientWithStaffAttribution(client: Client, staffId: number): Client {
  const stampedTables = new Set(
    Object.values(STAFF_RECORDS).map((x) => x.table),
  );
  return new Proxy(client, {
    get(target, property) {
      if (property !== "from") {
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return (table: string) => {
        const query = target.from(table);
        if (!stampedTables.has(table)) return query;
        return new Proxy(query, {
          get(builder, method) {
            if (method === "insert") {
              return (values: any, options?: any) => {
                const stamp = (row: Json) => ({
                  ...row,
                  recorded_by_staff_id: staffId,
                });
                const attributed = Array.isArray(values)
                  ? values.map(stamp)
                  : stamp(values);
                return builder.insert(attributed, options);
              };
            }
            const value = Reflect.get(builder, method, builder);
            return typeof value === "function" ? value.bind(builder) : value;
          },
        });
      };
    },
  });
}

async function logStaffRecord(
  client: Client,
  principal: any,
  spec: StaffRecordSpec,
  row: any,
) {
  const result = await client.from("staff_activity").insert({
    owner_id: principal.ownerId,
    business_id: null,
    staff_id: principal.account.id,
    staff_name: principal.account.display_name,
    action: spec.action,
    ref_type: spec.table,
    ref_id: row.id,
    summary: spec.summary(row),
    amount: spec.amount(row),
  });
  return result.error;
}

async function handleStaffWriteRequest(
  request: Request,
  path: string,
  client: Client,
  principal: any,
): Promise<Response | null> {
  const businessTransaction = path.match(/^\/business\/(\d+)\/transactions$/);
  if (businessTransaction && request.method === "POST") {
    if (!principal.modules.business) {
      return fail("Your account does not have Business access.", 403);
    }
    const businessId = parseId(businessTransaction[1]);
    if (!businessId || businessId !== Number(principal.business.id)) {
      return fail("You can only work in your own business.", 403);
    }
    const input = await readBody(request);
    if (!input.type || !input.amount) {
      return fail("Type and amount are required", 400);
    }
    if (input.type !== "expense") {
      return fail("Employees can only record expenses.", 403);
    }
    const amount = Number(input.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return fail("Enter an amount greater than zero", 400);
    }
    for (
      const key of [
        "counterparty",
        "category",
        "description",
        "transaction_date",
      ]
    ) {
      if (
        input[key] !== undefined && input[key] !== null &&
        typeof input[key] !== "string"
      ) {
        return fail(`${key} must be text`, 400);
      }
    }
    const values = {
      business_id: businessId,
      type: "expense",
      amount,
      counterparty: input.counterparty || null,
      category: input.category || "Uncategorized",
      description: input.description || null,
      transaction_date: input.transaction_date || localToday(),
      recorded_by_staff_id: principal.account.id,
    };
    const inserted = await client.from("business_transactions").insert(values)
      .select("*").single();
    if (inserted.error) return fail("Failed to add transaction", 500);
    const summary = `Expense: ${
      [values.category, values.counterparty, values.description]
        .filter(Boolean).join(" - ") || "no details"
    }`;
    const activity = await client.from("staff_activity").insert({
      owner_id: principal.ownerId,
      business_id: businessId,
      staff_id: principal.account.id,
      staff_name: principal.account.display_name,
      action: "expense",
      ref_type: "business_transaction",
      ref_id: inserted.data.id,
      summary,
      amount,
    });
    if (activity.error) {
      return json({
        error: "Transaction was saved, but staff activity could not be logged.",
      }, 500);
    }
    return json({ success: true, transaction: inserted.data }, 201);
  }

  const farmMatch = path.match(
    /^\/agriculture\/seasons\/(\d+)\/(inputs|labour|outputs)$/,
  );
  const livestockAnimalMatch = path.match(
    /^\/(?:dairy|livestock)\/animals\/(\d+)\/(milk|eggs|feed|vet|acaricides)$/,
  );
  const livestockSaleMatch = path.match(
    /^\/(?:dairy|livestock)\/(milk-sales|livestock-sales)$/,
  );
  if (
    request.method !== "POST" ||
    (!farmMatch && !livestockAnimalMatch && !livestockSaleMatch)
  ) {
    return null;
  }
  if (farmMatch && !principal.modules.farm) {
    return fail("Your account does not have Farm access.", 403);
  }
  if (
    (livestockAnimalMatch || livestockSaleMatch) &&
    !principal.modules.livestock
  ) {
    return fail("Your account does not have Livestock access.", 403);
  }

  let routePath = path;
  let specName = "";
  if (farmMatch) {
    specName = farmMatch[2] === "inputs"
      ? "farm_input"
      : farmMatch[2] === "labour"
      ? "farm_labour"
      : "farm_sale";
  } else if (livestockAnimalMatch) {
    routePath = path.replace(/^\/livestock/, "/dairy");
    specName = livestockAnimalMatch[2] === "acaricides"
      ? "acaricide"
      : livestockAnimalMatch[2];
  } else if (livestockSaleMatch) {
    routePath = path.replace(/^\/livestock/, "/dairy");
    specName = livestockSaleMatch[1] === "milk-sales"
      ? "milk_sale"
      : "livestock_sale";
  }
  const spec = STAFF_RECORDS[specName];
  if (!spec) return null;

  let forwardedRequest = request;
  if (specName === "livestock_sale") {
    const input = await readBody(request);
    delete input.remove_from_stock;
    forwardedRequest = new Request(request.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
  }
  let response: Response | null;
  try {
    const attributedClient = clientWithStaffAttribution(
      client,
      Number(principal.account.id),
    );
    response = farmMatch
      ? await handleAgricultureRequest(
        forwardedRequest,
        routePath,
        attributedClient,
        { id: principal.ownerId },
      )
      : await handleLivestockRequest(
        forwardedRequest,
        routePath,
        attributedClient,
        { id: principal.ownerId },
      );
  } catch {
    return fail("Could not save employee record", 500);
  }
  if (!response) return fail("Employee recording route not found", 404);
  if (response.status !== 201) return response;

  let body: any;
  try {
    body = await response.clone().json();
  } catch {
    return fail("Could not verify saved employee record", 500);
  }
  const row = body?.[spec.key];
  if (!body?.success || !row?.id) {
    return fail("Could not verify saved employee record", 500);
  }
  const activityError = await logStaffRecord(client, principal, spec, row);
  if (activityError) {
    return json({
      error: "Record was saved, but staff activity could not be logged.",
    }, 500);
  }
  return response;
}

async function handleEmployeeRequest(
  request: Request,
  path: string,
  client: Client,
  principal: any,
) {
  const parts = path.split("/").filter(Boolean);
  const method = request.method.toUpperCase();
  const writeResponse = await handleStaffWriteRequest(
    request,
    path,
    client,
    principal,
  );
  if (writeResponse) return writeResponse;
  if (path === "/staff/me" && method === "GET") {
    return json({
      staff: {
        id: principal.account.id,
        name: principal.account.display_name,
        employee_id: principal.account.employee_id || null,
      },
      business: principal.modules.business
        ? pick(principal.business, ["id", "name", "type", "location"])
        : null,
      modules: principal.modules,
      policy: {
        can_discount: !!principal.business?.staff_can_discount,
      },
    });
  }
  if (path === "/staff/my-entries" && method === "GET") {
    const result = await myEntries(
      client,
      principal,
      new URL(request.url).searchParams.get("module"),
    );
    return result.error ? fail(result.error, 500) : json(result);
  }
  if (path === "/capture/extract" || path === "/capture/status") {
    return await handleCaptureRequest(request, path, { id: principal.ownerId });
  }
  if (parts[0] === "business" && parts.length >= 3) {
    const businessId = parseId(parts[1]);
    if (!businessId || !principal.modules.business) {
      return fail("Your account does not have Business access.", 403);
    }
    if (businessId !== Number(principal.business.id)) {
      return fail("You can only work in your own business.", 403);
    }
    const resource = parts[2];
    if (resource === "branches" && parts.length === 3 && method === "GET") {
      const result = await client.from("branches")
        .select("id,business_id,name,location,phone,is_main,is_active")
        .eq("business_id", businessId).order("is_main", { ascending: false })
        .order("name");
      return result.error
        ? fail("Failed to fetch branches", 500)
        : json({ branches: result.data || [] });
    }
    if (resource === "products" && parts.length === 3 && method === "GET") {
      const result = await client.from("products").select("*")
        .eq("business_id", businessId).order("name");
      return result.error
        ? fail("Failed to fetch products", 500)
        : json({ products: redact(result.data || []) });
    }
    if (resource === "customers" && parts.length === 3 && method === "GET") {
      const result = await client.from("customers").select("*")
        .eq("business_id", businessId).order("name");
      return result.error
        ? fail("Failed to fetch customers", 500)
        : json({ customers: redact(result.data || []) });
    }
    if (resource === "customers" && parts.length === 3 && method === "POST") {
      const input = await readBody(request);
      const name = String(input.name || "").trim();
      if (!name) return fail("Customer name is required", 400);
      const result = await client.from("customers").insert({
        business_id: businessId,
        name,
        phone: input.phone || null,
      }).select("*").single();
      return result.error
        ? fail("Failed to create customer", 500)
        : json({ success: true, customer: redact(result.data) }, 201);
    }
    if (resource === "sales" && parts.length === 3 && method === "GET") {
      const { start, end } = localDayBounds();
      const limit = Math.min(
        Math.max(
          Number.parseInt(
            new URL(request.url).searchParams.get("limit") || "30",
            10,
          ) || 30,
          1,
        ),
        30,
      );
      const result = await client.from("sales").select("*")
        .eq("business_id", businessId)
        .eq("recorded_by_staff_id", principal.account.id)
        .gte("created_at", start).lt("created_at", end)
        .order("id", { ascending: false }).limit(limit);
      return result.error
        ? fail("Failed to fetch your sales", 500)
        : json({ sales: redact(result.data || []) });
    }
    if (resource === "sales" && parts.length === 4 && method === "GET") {
      const saleId = parseId(parts[3]);
      if (!saleId) return fail("Sale not found", 404);
      const { start, end } = localDayBounds();
      const result = await client.from("sales").select("*").eq("id", saleId)
        .eq("business_id", businessId)
        .eq("recorded_by_staff_id", principal.account.id)
        .gte("created_at", start).lt("created_at", end).maybeSingle();
      if (result.error) return fail("Failed to fetch sale", 500);
      return result.data
        ? json({ sale: redact(result.data) })
        : fail("Sale not found", 404);
    }
    if (resource === "transactions" && parts.length === 3 && method === "GET") {
      const result = await client.from("business_transactions").select("*")
        .eq("business_id", businessId)
        .eq("recorded_by_staff_id", principal.account.id)
        .eq("transaction_date", localToday())
        .order("id", { ascending: false }).limit(30);
      return result.error
        ? fail("Failed to fetch your transactions", 500)
        : json({ transactions: redact(result.data || []) });
    }
    if (resource === "sales" && parts.length === 3 && method === "POST") {
      return await handlePosRequest(request, path, client, null);
    }
  }

  if (
    parts[0] === "agriculture" && method === "GET" &&
    parts.length === 2 && parts[1] === "farms" && principal.modules.farm
  ) {
    const result = await client.from("farms")
      .select("id,name,location,crop_type,size,size_unit")
      .eq("user_id", principal.ownerId).order("name");
    return result.error
      ? fail("Failed to fetch farms", 500)
      : json({ farms: result.data || [] });
  }
  if (
    parts[0] === "agriculture" && method === "GET" &&
    parts.length === 4 && parts[1] === "farms" && parts[3] === "seasons" &&
    principal.modules.farm
  ) {
    const farmId = parseId(parts[2]);
    if (!farmId) return fail("Farm not found", 404);
    const farm = await client.from("farms").select("id").eq("id", farmId)
      .eq("user_id", principal.ownerId).maybeSingle();
    if (farm.error) return fail("Failed to check farm access", 500);
    if (!farm.data) return fail("Farm not found", 404);
    const result = await client.from("farm_seasons")
      .select("id,farm_id,name,season_type,crop_type,start_date,end_date")
      .eq("farm_id", farmId).order("start_date", { ascending: false });
    return result.error
      ? fail("Failed to fetch farm seasons", 500)
      : json({ seasons: result.data || [] });
  }
  if (
    parts[0] === "livestock" || parts[0] === "dairy"
  ) {
    if (!principal.modules.livestock) {
      return fail("Your account does not have Livestock access.", 403);
    }
    if (parts.length === 2 && parts[1] === "animals" && method === "GET") {
      const result = await client.from("animals").select(
        "id,tag_id,name,species,breed,purpose,is_flock,quantity,status",
      ).eq("user_id", principal.ownerId).eq("status", "active").order("name");
      return result.error
        ? fail("Failed to fetch animals", 500)
        : json({ animals: result.data || [] });
    }
  }

  return fail("Your employee account is not allowed to do that.", 403);
}

async function handleOwnerRequest(
  request: Request,
  path: string,
  client: Client,
  ownerId: number,
) {
  const method = request.method.toUpperCase();
  const parts = path.split("/").filter(Boolean);
  if (path === "/team" && method === "GET") {
    try {
      const businesses = await client.from("businesses")
        .select("id,name,staff_can_discount").eq("user_id", ownerId).order(
          "name",
        );
      if (businesses.error) return fail("Failed to fetch businesses", 500);
      const withBranches = [];
      for (const business of businesses.data || []) {
        const branches = await client.from("branches")
          .select("id,name,is_active").eq("business_id", business.id)
          .order("is_main", { ascending: false }).order("name");
        if (branches.error) return fail("Failed to fetch branches", 500);
        withBranches.push({
          id: business.id,
          name: business.name,
          staff_can_discount: !!business.staff_can_discount,
          branches: branches.data || [],
        });
      }
      const [staffCode, accounts] = await Promise.all([
        ensureOwnerCode(client, ownerId),
        accountRows(client, ownerId),
      ]);
      return json({
        staff_code: staffCode,
        businesses: withBranches,
        accounts,
      });
    } catch {
      return fail("Failed to load team accounts", 500);
    }
  }
  if (path === "/team/accounts" && method === "POST") {
    const result = await createAccount(
      client,
      ownerId,
      await readBody(request),
    );
    if (result.error) return fail(result.error, result.status || 500);
    try {
      const [staffCode, accounts] = await Promise.all([
        ensureOwnerCode(client, ownerId),
        accountRows(client, ownerId),
      ]);
      return json({
        success: true,
        staff_code: staffCode,
        account: accounts.find((a: any) => Number(a.id) === result.id) || null,
      }, 201);
    } catch {
      return fail("Employee was created but could not be loaded", 500);
    }
  }
  if (parts[0] === "team" && parts[1] === "accounts" && parts[2]) {
    const accountId = parseId(parts[2]);
    if (!accountId) return fail("Employee account not found", 404);
    const owned = await getOwnedAccount(client, ownerId, accountId);
    if (owned.status !== 200) {
      return fail(
        owned.status === 404
          ? "Employee account not found"
          : "Could not load employee account",
        owned.status,
      );
    }
    if (parts.length === 4 && parts[3] === "password" && method === "POST") {
      const input = await readBody(request);
      const password = typeof input.password === "string" ? input.password : "";
      if (password.length < 6) {
        return fail("Password must be at least 6 characters", 400);
      }
      if (
        password.toLowerCase() === String(owned.account.username).toLowerCase()
      ) {
        return fail("Password cannot be the same as the username", 400);
      }
      const version = Number(owned.account.session_version || 1) + 1;
      const currentAuthId = authId(owned.account.password_hash);
      if (currentAuthId) {
        const bumped = await client.from("staff_accounts").update({
          session_version: version,
          failed_attempts: 0,
          locked_until: null,
        }).eq("id", accountId).eq("owner_id", ownerId);
        if (bumped.error) {
          return fail("Could not invalidate employee sessions", 500);
        }
        const updated = await client.auth.admin.updateUserById(currentAuthId, {
          password,
          app_metadata: {
            staff: true,
            staff_owner_id: ownerId,
            staff_account_id: accountId,
            staff_session_version: version,
          },
        });
        if (updated.error) {
          return fail("Password update failed; old sessions were revoked", 500);
        }
      } else {
        const auth = await createAuthUser(
          client,
          ownerId,
          owned.account.username,
          password,
          accountId,
          version,
        );
        if (!auth.user) return fail("Could not create employee sign-in", 409);
        const updated = await client.from("staff_accounts").update({
          password_hash: `${STAFF_AUTH_PREFIX}${auth.user.id}`,
          session_version: version,
          failed_attempts: 0,
          locked_until: null,
        }).eq("id", accountId).eq("owner_id", ownerId);
        if (updated.error) {
          await removeAuthUser(client, auth.user.id);
          return fail("Could not update employee password", 500);
        }
        try {
          await updateAuthMetadata(
            client,
            auth.user,
            ownerId,
            accountId,
            version,
          );
        } catch {
          return fail(
            "Password updated but employee sign-in setup failed",
            500,
          );
        }
      }
      return json({ success: true });
    }
    if (parts.length === 3 && method === "PUT") {
      const result = await updateAccount(
        client,
        ownerId,
        owned.account,
        await readBody(request),
      );
      if (result.error) return fail(result.error, result.status || 500);
      try {
        const accounts = await accountRows(client, ownerId);
        return json({
          success: true,
          account: accounts.find((a: any) => Number(a.id) === accountId) ||
            null,
        });
      } catch {
        return fail("Employee was updated but could not be loaded", 500);
      }
    }
    if (parts.length === 3 && method === "DELETE") {
      const result = await removeAccount(client, ownerId, owned.account);
      return result.error
        ? fail(result.error, result.status || 500)
        : json(result);
    }
  }
  if (path === "/team/code/regenerate" && method === "POST") {
    try {
      const code = await rotateOwnerCode(client, ownerId);
      return code
        ? json({ success: true, staff_code: code })
        : fail("Account not found", 404);
    } catch {
      return fail("Could not regenerate team code", 500);
    }
  }
  if (path === "/team/activity" && method === "GET") {
    const result = await activityFeed(
      client,
      ownerId,
      new URL(request.url).searchParams,
    );
    return result.error
      ? fail(result.error, result.status || 500)
      : json(result);
  }

  const businessId = parts[0] === "business" ? parseId(parts[1]) : null;
  if (
    businessId && parts[2] &&
    ["staff", "staff-settings", "staff-code", "staff-activity"].includes(
      parts[2],
    )
  ) {
    const owned = await ownedBusiness(client, ownerId, businessId);
    if (owned.status !== 200) {
      return fail(
        owned.status === 404
          ? "Business not found"
          : owned.status === 403
          ? "Access denied"
          : "Failed to load business",
        owned.status,
      );
    }
    if (parts[2] === "staff" && parts.length === 3 && method === "GET") {
      try {
        const [staffCode, accounts] = await Promise.all([
          ensureOwnerCode(client, ownerId),
          accountRows(client, ownerId, businessId),
        ]);
        return json({
          staff_code: staffCode,
          staff_can_discount: !!owned.data.staff_can_discount,
          accounts,
        });
      } catch {
        return fail("Failed to load business team", 500);
      }
    }
    if (parts[2] === "staff" && parts.length === 3 && method === "POST") {
      const input = await readBody(request);
      input.business_id = businessId;
      const result = await createAccount(
        client,
        ownerId,
        input,
        {
          can_business: true,
          business_id: businessId,
        },
      );
      if (result.error) return fail(result.error, result.status || 500);
      try {
        const [staffCode, accounts] = await Promise.all([
          ensureOwnerCode(client, ownerId),
          accountRows(client, ownerId),
        ]);
        return json({
          success: true,
          staff_code: staffCode,
          account: accounts.find((a: any) => Number(a.id) === result.id) ||
            null,
        }, 201);
      } catch {
        return fail("Employee was created but could not be loaded", 500);
      }
    }
    if (parts[2] === "staff" && parts[3]) {
      const accountId = parseId(parts[3]);
      if (!accountId) return fail("Employee account not found", 404);
      const ownedAccount = await getOwnedAccount(client, ownerId, accountId);
      if (
        ownedAccount.status !== 200 ||
        Number(ownedAccount.account.business_id) !== businessId
      ) {
        return fail("Employee account not found", 404);
      }
      if (parts.length === 5 && parts[4] === "password" && method === "POST") {
        return handleOwnerRequest(
          request,
          `/team/accounts/${accountId}/password`,
          client,
          ownerId,
        );
      }
      if (parts.length === 4 && method === "PUT") {
        const result = await updateAccount(
          client,
          ownerId,
          ownedAccount.account,
          await readBody(request),
        );
        if (result.error) return fail(result.error, result.status || 500);
        try {
          const accounts = await accountRows(client, ownerId);
          return json({
            success: true,
            account: accounts.find((a: any) => Number(a.id) === accountId) ||
              null,
          });
        } catch {
          return fail("Employee was updated but could not be loaded", 500);
        }
      }
      if (parts.length === 4 && method === "DELETE") {
        const result = await removeAccount(
          client,
          ownerId,
          ownedAccount.account,
        );
        return result.error
          ? fail(result.error, result.status || 500)
          : json(result);
      }
    }
    if (
      parts[2] === "staff-settings" && parts.length === 3 && method === "PUT"
    ) {
      const input = await readBody(request);
      const canDiscount = boolFlag(input.staff_can_discount, false) ? 1 : 0;
      const result = await client.from("businesses").update({
        staff_can_discount: canDiscount,
      }).eq("id", businessId).eq("user_id", ownerId);
      return result.error
        ? fail("Failed to update staff settings", 500)
        : json({ success: true, staff_can_discount: !!canDiscount });
    }
    if (
      parts[2] === "staff-code" && parts[3] === "regenerate" &&
      parts.length === 4 && method === "POST"
    ) {
      try {
        const code = await rotateOwnerCode(client, ownerId);
        return code
          ? json({ success: true, staff_code: code })
          : fail("Account not found", 404);
      } catch {
        return fail("Could not regenerate team code", 500);
      }
    }
    if (
      parts[2] === "staff-activity" && parts.length === 3 && method === "GET"
    ) {
      const result = await activityFeed(
        client,
        ownerId,
        new URL(request.url).searchParams,
        businessId,
      );
      return result.error
        ? fail(result.error, result.status || 500)
        : json(result);
    }
  }
  return null;
}

function isStaffPath(path: string) {
  return /^\/(?:team(?:\/|$)|business\/\d+\/(?:staff(?:\/|$|-)|transactions(?:\/|$)|sales(?:\/|$))|auth\/staff-login$|staff(?:\/|$)|capture(?:\/|$)|agriculture(?:\/|$)|(?:dairy|livestock)(?:\/|$))/
    .test(path);
}

export async function handleStaffRequest(
  request: Request,
  path: string,
  serviceClient: Client,
  authClient: Client,
  profile: any,
): Promise<Response | null> {
  const normalized = `/${
    path.split("?")[0].split("/").filter(Boolean).join("/")
  }`;
  if (!isStaffPath(normalized)) return null;
  if (normalized === "/auth/staff-login" && request.method === "POST") {
    return staffLogin(request, serviceClient, authClient);
  }

  const ownerOnlyPath = /^\/(?:team(?:\/|$)|business\/\d+\/staff(?:\/|$|-))/
    .test(normalized);
  if (ownerOnlyPath) {
    if (!profile || !parseId(String(profile.id))) {
      const bearer = getBearer(request);
      if (bearer) {
        const verified = await authClient.auth.getUser(bearer);
        if (!verified.error && verified.data?.user) {
          return fail("Only the owner can manage employee accounts.", 403);
        }
      }
      return fail("Authentication required.", 401);
    }
    return handleOwnerRequest(
      request,
      normalized,
      serviceClient,
      Number(profile.id),
    );
  }

  if (/^\/staff(?:\/|$)/.test(normalized)) {
    const employee = await employeePrincipal(
      request,
      serviceClient,
      authClient,
    );
    if (employee.status !== 200) {
      return json(
        {
          error: employee.error,
          ...(employee.code ? { code: employee.code } : {}),
        },
        employee.status,
      );
    }
    if (profile) return fail("Only employee accounts can use this route.", 403);
    return handleEmployeeRequest(request, normalized, serviceClient, employee);
  }

  const bearer = getBearer(request);
  if (!bearer) return null;
  const verified = await authClient.auth.getUser(bearer);
  const claims = decodeClaims(bearer);
  if (verified.error || claims?.app_metadata?.staff !== true) return null;
  const employee = await employeePrincipal(
    request,
    serviceClient,
    authClient,
  );
  if (employee.status !== 200) {
    return json(
      {
        error: employee.error,
        ...(employee.code ? { code: employee.code } : {}),
      },
      employee.status,
    );
  }
  return handleEmployeeRequest(request, normalized, serviceClient, employee);
}
