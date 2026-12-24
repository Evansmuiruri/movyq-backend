// deno-lint-ignore-file no-explicit-any

type Profile = { id: number | string } | null;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });

const badRequest = (error: string) => json({ error }, 400);
const notFound = (what: string) => json({ error: `${what} not found` }, 404);
const accessDenied = () => json({ error: "Access denied" }, 403);
const serverError = (error: string) => json({ error }, 500);

async function bodyOf(
  request: Request,
): Promise<Record<string, unknown> | null> {
  try {
    const body = await request.json();
    return body && typeof body === "object" && !Array.isArray(body)
      ? body as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function payload(
  body: Record<string, unknown>,
  allowed: string[],
  numeric: string[] = [],
): Record<string, unknown> | string {
  const result: Record<string, unknown> = {};
  for (const key of allowed) {
    if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
    const value = body[key];
    if (numeric.includes(key) && value !== null) {
      if (
        value === "" || typeof value === "boolean" ||
        !Number.isFinite(Number(value))
      ) {
        return `${key} must be a valid number`;
      }
      if (Number(value) < 0) return `${key} cannot be negative`;
      result[key] = Number(value);
    } else if (value === null || typeof value === "string") {
      result[key] = value;
    } else {
      return `${key} must be text`;
    }
  }
  return result;
}

function required(
  body: Record<string, unknown>,
  keys: string[],
): string | null {
  for (const key of keys) {
    const value = body[key];
    if (value === undefined || value === null || value === "") {
      return `${key} is required`;
    }
  }
  return null;
}

function validId(id: string): boolean {
  return /^\d+$/.test(id);
}

function handlesAgricultureRoute(request: Request, path: string): boolean {
  const method = request.method;
  return (
    (path === "/agriculture/farms" && ["GET", "POST"].includes(method)) ||
    (/^\/agriculture\/farms\/[^/]+$/.test(path) &&
      ["PUT", "DELETE"].includes(method)) ||
    (/^\/agriculture\/farms\/[^/]+\/seasons$/.test(path) &&
      ["GET", "POST"].includes(method)) ||
    (/^\/agriculture\/seasons\/[^/]+$/.test(path) &&
      ["PUT", "DELETE"].includes(method)) ||
    (/^\/agriculture\/seasons\/[^/]+\/(inputs|outputs|labour)$/.test(path) &&
      ["GET", "POST"].includes(method)) ||
    (/^\/agriculture\/(inputs|outputs|labour)\/[^/]+$/.test(path) &&
      ["PUT", "DELETE"].includes(method)) ||
    (/^\/agriculture\/seasons\/[^/]+\/profitability$/.test(path) &&
      method === "GET") ||
    (path === "/agriculture/auto-log-input" && method === "POST")
  );
}

function parseMpesaSms(message: string): any {
  if (!message || typeof message !== "string") {
    return { error: "Invalid message input" };
  }
  const patterns: Array<{
    type: string;
    regex: RegExp;
    party?: string;
    dateGroup?: number;
  }> = [
    {
      type: "sent",
      regex:
        /Confirmed\.\s*Ksh\s*([\d,]+(?:\.\d{2})?)\s*sent to\s*([^\d]+?)\s*on\s*(\d{1,2}\/\d{1,2}\/\d{4}\s*\d{1,2}:\d{2}\s*[AP]M)?/i,
      dateGroup: 3,
    },
    {
      type: "received",
      regex:
        /Confirmed\.\s*You have received Ksh\s*([\d,]+(?:\.\d{2})?)\s*from\s*([^\d]+?)\s*on\s*(\d{1,2}\/\d{1,2}\/\d{4}\s*\d{1,2}:\d{2}\s*[AP]M)?/i,
      dateGroup: 3,
    },
    {
      type: "airtime",
      regex:
        /Confirmed\.\s*Ksh\s*([\d,]+(?:\.\d{2})?)\s*airtime\s*(?:purchased|bought)\s*on\s*(\d{1,2}\/\d{1,2}\/\d{4}\s*\d{1,2}:\d{2}\s*[AP]M)?/i,
      party: "Airtime Purchase",
      dateGroup: 2,
    },
    {
      type: "till",
      regex:
        /Confirmed\.\s*Ksh\s*([\d,]+(?:\.\d{2})?)\s*paid to\s*([^\d]+?)\s*till\s*number/i,
    },
    {
      type: "withdraw",
      regex:
        /Confirmed\.\s*Ksh\s*([\d,]+(?:\.\d{2})?)\s*withdrawn from\s*([^\d]+?)\s*agent/i,
    },
    {
      type: "deposit",
      regex:
        /Confirmed\.\s*Ksh\s*([\d,]+(?:\.\d{2})?)\s*deposited to your account\s*on\s*(\d{1,2}\/\d{1,2}\/\d{4}\s*\d{1,2}:\d{2}\s*[AP]M)?/i,
      party: "Account Deposit",
      dateGroup: 2,
    },
  ];
  const trimmed = message.trim();
  for (const pattern of patterns) {
    const match = trimmed.match(pattern.regex);
    if (!match) continue;
    try {
      const amount = Number(match[1].replace(/,/g, ""));
      if (!Number.isFinite(amount)) {
        return { error: "Failed to extract data" };
      }
      const parsedDate = pattern.dateGroup && match[pattern.dateGroup]
        ? new Date(match[pattern.dateGroup])
        : new Date();
      return {
        success: true,
        type: pattern.type,
        amount,
        counterparty: pattern.party || match[2]?.trim() || null,
        transaction_date: parsedDate.toISOString(),
        raw_message: trimmed,
      };
    } catch (error) {
      return {
        error: "Failed to extract data from matched pattern",
        details: error instanceof Error ? error.message : String(error),
      };
    }
  }
  return { error: "Unrecognized M-Pesa message format" };
}

const agricultureKeywords: Record<string, string[]> = {
  seed: [
    "SEED",
    "HYBRID",
    "MAIZE SEED",
    "BEAN SEED",
    "CERTIFIED SEED",
    "SEEDLING",
  ],
  fertilizer: [
    "DAP",
    "CAN",
    "NPK",
    "UREA",
    "YARA",
    "FERTILIZER",
    "FERT",
    "COMPOUND",
  ],
  pesticide: [
    "INSECTICIDE",
    "FUNGICIDE",
    "PESTICIDE",
    "SPRAY",
    "ACREATE",
    "AGRICHEM",
  ],
  herbicide: ["HERBICIDE", "WEED", "ROUNDUP", "GLYPHOSATE", "WEEDICIDE"],
  labour: [
    "LABOUR",
    "WORKER",
    "HARVESTER",
    "PLANTER",
    "WEEDER",
    "CASUAL",
    "WAGES",
  ],
  machinery: ["TRACTOR", "HARVESTER", "TILLER", "MACHINERY", "HIRE", "PTO"],
  transport: ["TRANSPORT", "DELIVERY", "LOGISTICS", "HAULAGE", "CARRIER"],
  storage: ["STORAGE", "WAREHOUSE", "SILO", "GUNNY BAG", "STORAGE BAG"],
  irrigation: [
    "IRRIGATION",
    "SPRINKLER",
    "DRIP",
    "WATER PUMP",
    "PIPE",
  ],
  veterinary: [
    "VET",
    "VACCINE",
    "DEWORMER",
    "ANIMAL HEALTH",
    "LIVESTOCK",
  ],
};

function extractSmsQuantity(message: string): number | null {
  const patterns = [
    /(\d+)\s*(?:kg|kgs|kilogram)/i,
    /(\d+)\s*(?:litre|litres|l)/i,
    /(\d+)\s*(?:bag|bags)/i,
    /(\d+)\s*(?:acre|acres)/i,
    /(\d+)\s*(?:liters?)/i,
  ];
  for (const pattern of patterns) {
    const match = message.match(pattern);
    if (match) return Number.parseFloat(match[1]);
  }
  return null;
}

function extractSmsUnit(message: string): string | null {
  const patterns = [
    /(\d+)\s*(kg|kgs|kilogram)/i,
    /(\d+)\s*(litre|litres|l|liters?)/i,
    /(\d+)\s*(bag|bags)/i,
    /(\d+)\s*(acre|acres)/i,
  ];
  for (const pattern of patterns) {
    const match = message.match(pattern);
    if (match) return match[2].toLowerCase();
  }
  return null;
}

function parseAgricultureSms(message: string): any {
  const transaction = parseMpesaSms(message);
  if (!transaction.success) return transaction;
  const counterparty = (transaction.counterparty || "").toUpperCase();
  const fullMessage = message.toUpperCase();
  let inputType: string | null = null;
  let confidence = "low";
  let matchedKeyword: string | null = null;
  for (const [type, keywords] of Object.entries(agricultureKeywords)) {
    for (const keyword of keywords) {
      if (counterparty.includes(keyword) || fullMessage.includes(keyword)) {
        inputType = type;
        matchedKeyword = keyword;
        confidence = counterparty.includes(keyword) ? "high" : "medium";
        break;
      }
    }
    if (inputType) break;
  }
  const quantity = extractSmsQuantity(fullMessage);
  const unit = extractSmsUnit(fullMessage);
  return {
    ...transaction,
    is_agriculture: !!inputType,
    input_type: inputType,
    confidence,
    matched_keyword: matchedKeyword,
    quantity,
    unit,
    total_cost: transaction.amount,
    purchase_date: transaction.transaction_date,
    supplier: transaction.counterparty,
  };
}

async function ownFarm(client: any, id: string, userId: number | string) {
  if (!validId(id)) return { response: badRequest("Farm ID must be a number") };
  const { data, error } = await client.from("farms").select("*").eq("id", id)
    .maybeSingle();
  if (error) throw error;
  if (!data) return { response: notFound("Farm") };
  if (String(data.user_id) !== String(userId)) {
    return { response: accessDenied() };
  }
  return { data };
}

async function ownSeason(client: any, id: string, userId: number | string) {
  if (!validId(id)) {
    return { response: badRequest("Season ID must be a number") };
  }
  const { data: season, error } = await client.from("farm_seasons")
    .select("*").eq("id", id).maybeSingle();
  if (error) throw error;
  if (!season) return { response: notFound("Season") };
  const farm = await ownFarm(client, String(season.farm_id), userId);
  if (farm.response) {
    return {
      response: farm.response.status === 404
        ? notFound("Season")
        : farm.response,
    };
  }
  return { data: season };
}

async function ownedEntry(
  client: any,
  table: string,
  id: string,
  userId: number | string,
) {
  if (!validId(id)) {
    return { response: badRequest("Record ID must be a number") };
  }
  const { data: entry, error } = await client.from(table).select("*").eq(
    "id",
    id,
  ).maybeSingle();
  if (error) throw error;
  if (!entry) return { response: notFound("Record") };
  const season = await ownSeason(client, String(entry.season_id), userId);
  return season.response ? { response: season.response } : { data: entry };
}

async function listSeasonRecords(
  client: any,
  seasonId: string,
  table: string,
  dateColumn: string,
) {
  const { data, error } = await client.from(table).select("*").eq(
    "season_id",
    seasonId,
  )
    .order(dateColumn, { ascending: false }).order("created_at", {
      ascending: false,
    });
  if (error) throw error;
  return data || [];
}

const recordConfig: Record<string, {
  table: string;
  wrapper: string;
  key: string;
  numeric: string[];
  required: string[];
  defaultValues?: Record<string, unknown>;
  orderColumn: string;
}> = {
  inputs: {
    table: "farm_inputs",
    wrapper: "input",
    key: "inputs",
    numeric: ["quantity", "unit_cost", "total_cost"],
    required: ["input_type", "total_cost"],
    defaultValues: { category: "other" },
    orderColumn: "purchase_date",
  },
  outputs: {
    table: "farm_outputs",
    wrapper: "output",
    key: "outputs",
    numeric: ["quantity", "unit_price", "total_value"],
    required: ["output_type", "quantity", "total_value"],
    defaultValues: { category: "harvest", unit: "kg" },
    orderColumn: "sale_date",
  },
  labour: {
    table: "farm_labour",
    wrapper: "labour",
    key: "labour",
    numeric: ["days_worked", "daily_wage", "total_wage"],
    required: ["worker_name", "task_type", "days_worked", "daily_wage"],
    defaultValues: { wage_type: "daily", payment_status: "pending" },
    orderColumn: "work_date",
  },
};

const recordFields: Record<string, string[]> = {
  inputs: [
    "input_type",
    "category",
    "description",
    "quantity",
    "unit",
    "unit_cost",
    "total_cost",
    "supplier",
    "purchase_date",
    "payment_method",
    "reference_number",
    "raw_message",
  ],
  outputs: [
    "output_type",
    "category",
    "description",
    "quantity",
    "unit",
    "unit_price",
    "total_value",
    "buyer",
    "sale_date",
    "payment_method",
    "reference_number",
    "raw_message",
  ],
  labour: [
    "worker_name",
    "worker_phone",
    "task_type",
    "description",
    "wage_type",
    "days_worked",
    "daily_wage",
    "total_wage",
    "work_date",
    "payment_status",
    "payment_date",
    "notes",
  ],
};

async function handleSeasonRecord(
  request: Request,
  path: string,
  client: any,
  userId: number | string,
): Promise<Response | null> {
  const listMatch = path.match(
    /^\/agriculture\/seasons\/([^/]+)\/(inputs|outputs|labour)$/,
  );
  if (listMatch && request.method === "GET") {
    const [, seasonId, resource] = listMatch;
    const owned = await ownSeason(client, seasonId, userId);
    if (owned.response) return owned.response;
    const cfg = recordConfig[resource];
    return json({
      [cfg.key]: await listSeasonRecords(
        client,
        seasonId,
        cfg.table,
        cfg.orderColumn,
      ),
    });
  }

  const createMatch = path.match(
    /^\/agriculture\/seasons\/([^/]+)\/(inputs|outputs|labour)$/,
  );
  if (createMatch && request.method === "POST") {
    const [, seasonId, resource] = createMatch;
    const body = await bodyOf(request);
    if (!body) return badRequest("A valid JSON object is required");
    const cfg = recordConfig[resource];
    const error = required(body, cfg.required);
    if (error) return badRequest(error);
    const values = payload(body, recordFields[resource], cfg.numeric);
    if (typeof values === "string") return badRequest(values);
    const owned = await ownSeason(client, seasonId, userId);
    if (owned.response) return owned.response;
    const insert: Record<string, unknown> = {
      ...cfg.defaultValues,
      ...values,
      season_id: owned.data.id,
    };
    if (resource === "labour") {
      if (!["daily", "weekly", "monthly"].includes(String(insert.wage_type))) {
        insert.wage_type = "daily";
      }
      if (insert.total_wage === undefined) {
        insert.total_wage = Number(insert.days_worked) *
          Number(insert.daily_wage);
      }
    }
    if (resource === "inputs" && !insert.category) insert.category = "other";
    if (resource === "outputs") {
      if (!insert.category) insert.category = "harvest";
      if (!insert.unit) insert.unit = "kg";
    }
    const { data, error: dbError } = await client.from(cfg.table).insert(insert)
      .select("*").single();
    if (dbError) throw dbError;
    return json({ success: true, [cfg.wrapper]: data }, 201);
  }

  const resourceMatch = path.match(
    /^\/agriculture\/(inputs|outputs|labour)\/([^/]+)$/,
  );
  if (!resourceMatch) return null;
  const [, resource, id] = resourceMatch;
  const cfg = recordConfig[resource];
  if (request.method === "PUT") {
    const body = await bodyOf(request);
    if (!body) return badRequest("A valid JSON object is required");
    const values = payload(body, recordFields[resource], cfg.numeric);
    if (typeof values === "string") return badRequest(values);
    if (!Object.keys(values).length) {
      return badRequest("At least one editable field is required");
    }
    if (
      resource === "labour" && values.wage_type !== undefined &&
      !["daily", "weekly", "monthly"].includes(String(values.wage_type))
    ) {
      return badRequest("wage_type must be daily, weekly, or monthly");
    }
    const owned = await ownedEntry(client, cfg.table, id, userId);
    if (owned.response) return owned.response;
    const { data, error } = await client.from(cfg.table).update(values).eq(
      "id",
      id,
    )
      .select("*").single();
    if (error) throw error;
    return json({ success: true, [cfg.wrapper]: data });
  }
  if (request.method === "DELETE") {
    const owned = await ownedEntry(client, cfg.table, id, userId);
    if (owned.response) return owned.response;
    const { error } = await client.from(cfg.table).delete().eq("id", id);
    if (error) throw error;
    return json({ success: true });
  }
  return null;
}

export async function handleAgricultureRequest(
  request: Request,
  path: string,
  serviceClient: any,
  profile: Profile,
): Promise<Response | null> {
  if (!handlesAgricultureRoute(request, path)) return null;
  if (!profile?.id) return json({ error: "Authentication required." }, 401);
  const userId = profile.id;

  try {
    if (path === "/agriculture/farms") {
      if (request.method === "GET") {
        const { data: farms, error } = await serviceClient.from("farms").select(
          "*",
        )
          .eq("user_id", userId).order("name", { ascending: true });
        if (error) throw error;
        const result = await Promise.all(
          (farms || []).map(async (farm: any) => {
            const { data: seasons, error: seasonError } = await serviceClient
              .from("farm_seasons").select("id").eq("farm_id", farm.id);
            if (seasonError) throw seasonError;
            const seasonIds = (seasons || []).map((season: any) => season.id);
            let inputCount = 0;
            let outputCount = 0;
            if (seasonIds.length) {
              const [inputs, outputs] = await Promise.all([
                serviceClient.from("farm_inputs").select("id", {
                  count: "exact",
                  head: true,
                })
                  .in("season_id", seasonIds),
                serviceClient.from("farm_outputs").select("id", {
                  count: "exact",
                  head: true,
                })
                  .in("season_id", seasonIds),
              ]);
              if (inputs.error) throw inputs.error;
              if (outputs.error) throw outputs.error;
              inputCount = inputs.count || 0;
              outputCount = outputs.count || 0;
            }
            return {
              ...farm,
              season_count: seasons?.length || 0,
              input_count: inputCount,
              output_count: outputCount,
            };
          }),
        );
        return json({ farms: result });
      }
      if (request.method === "POST") {
        const body = await bodyOf(request);
        if (!body) return badRequest("A valid JSON object is required");
        const error = required(body, ["name"]);
        if (error) return badRequest(error);
        const values = payload(body, [
          "name",
          "location",
          "size",
          "size_unit",
          "crop_type",
          "soil_type",
          "notes",
        ], ["size"]);
        if (typeof values === "string") return badRequest(values);
        values.user_id = userId;
        if (values.size_unit === undefined) values.size_unit = "acres";
        const { data, error: dbError } = await serviceClient.from("farms")
          .insert(values)
          .select("*").single();
        if (dbError) throw dbError;
        return json({ success: true, farm: data }, 201);
      }
      return null;
    }

    const farmMatch = path.match(/^\/agriculture\/farms\/([^/]+)$/);
    if (farmMatch) {
      const [, id] = farmMatch;
      if (request.method === "PUT") {
        const body = await bodyOf(request);
        if (!body) return badRequest("A valid JSON object is required");
        const values = payload(body, [
          "name",
          "location",
          "size",
          "size_unit",
          "crop_type",
          "soil_type",
          "notes",
        ], ["size"]);
        if (typeof values === "string") return badRequest(values);
        if (!Object.keys(values).length) {
          return badRequest("At least one editable field is required");
        }
        const owned = await ownFarm(serviceClient, id, userId);
        if (owned.response) return owned.response;
        const { data, error } = await serviceClient.from("farms").update(values)
          .eq("id", id).eq("user_id", userId).select("*").single();
        if (error) throw error;
        return json({ success: true, farm: data });
      }
      if (request.method === "DELETE") {
        const owned = await ownFarm(serviceClient, id, userId);
        if (owned.response) return owned.response;
        const { error } = await serviceClient.from("farms").delete()
          .eq("id", id).eq("user_id", userId);
        if (error) throw error;
        return json({ success: true });
      }
    }

    const farmSeasons = path.match(/^\/agriculture\/farms\/([^/]+)\/seasons$/);
    if (farmSeasons) {
      const [, farmId] = farmSeasons;
      const owned = await ownFarm(serviceClient, farmId, userId);
      if (owned.response) return owned.response;
      if (request.method === "GET") {
        const { data: seasons, error } = await serviceClient.from(
          "farm_seasons",
        ).select("*")
          .eq("farm_id", farmId).order("start_date", { ascending: false });
        if (error) throw error;
        const result = await Promise.all(
          (seasons || []).map(async (season: any) => {
            const [inputs, outputs, labour] = await Promise.all([
              serviceClient.from("farm_inputs").select("total_cost").eq(
                "season_id",
                season.id,
              ),
              serviceClient.from("farm_outputs").select("total_value").eq(
                "season_id",
                season.id,
              ),
              serviceClient.from("farm_labour").select("total_wage").eq(
                "season_id",
                season.id,
              ),
            ]);
            if (inputs.error) throw inputs.error;
            if (outputs.error) throw outputs.error;
            if (labour.error) throw labour.error;
            return {
              ...season,
              total_input_cost: (inputs.data || []).reduce(
                (sum: number, row: any) => sum + Number(row.total_cost || 0),
                0,
              ),
              total_output_value: (outputs.data || []).reduce(
                (sum: number, row: any) => sum + Number(row.total_value || 0),
                0,
              ),
              total_labour_cost: (labour.data || []).reduce(
                (sum: number, row: any) => sum + Number(row.total_wage || 0),
                0,
              ),
            };
          }),
        );
        return json({ seasons: result });
      }
      if (request.method === "POST") {
        const body = await bodyOf(request);
        if (!body) return badRequest("A valid JSON object is required");
        const error = required(body, ["name", "start_date"]);
        if (error) return badRequest(error);
        const values = payload(body, [
          "name",
          "season_type",
          "start_date",
          "end_date",
          "crop_type",
          "expected_yield",
          "expected_yield_unit",
          "notes",
        ], ["expected_yield"]);
        if (typeof values === "string") return badRequest(values);
        values.farm_id = farmId;
        if (values.expected_yield_unit === undefined) {
          values.expected_yield_unit = "kg";
        }
        const { data, error: dbError } = await serviceClient.from(
          "farm_seasons",
        )
          .insert(values).select("*").single();
        if (dbError) throw dbError;
        return json({ success: true, season: data }, 201);
      }
      return null;
    }

    const seasonMatch = path.match(/^\/agriculture\/seasons\/([^/]+)$/);
    if (seasonMatch) {
      const [, id] = seasonMatch;
      if (request.method === "PUT") {
        const body = await bodyOf(request);
        if (!body) return badRequest("A valid JSON object is required");
        const values = payload(body, [
          "name",
          "season_type",
          "start_date",
          "end_date",
          "crop_type",
          "expected_yield",
          "expected_yield_unit",
          "notes",
        ], ["expected_yield"]);
        if (typeof values === "string") return badRequest(values);
        if (!Object.keys(values).length) {
          return badRequest("At least one editable field is required");
        }
        const owned = await ownSeason(serviceClient, id, userId);
        if (owned.response) return owned.response;
        const { data, error } = await serviceClient.from("farm_seasons").update(
          values,
        )
          .eq("id", id).select("*").single();
        if (error) throw error;
        return json({ success: true, season: data });
      }
      if (request.method === "DELETE") {
        const owned = await ownSeason(serviceClient, id, userId);
        if (owned.response) return owned.response;
        const { error } = await serviceClient.from("farm_seasons").delete().eq(
          "id",
          id,
        );
        if (error) throw error;
        return json({ success: true });
      }
    }

    if (path === "/agriculture/auto-log-input" && request.method === "POST") {
      const body = await bodyOf(request);
      if (!body) return badRequest("A valid JSON object is required");
      if (!body.message) return badRequest("SMS message is required");
      if (typeof body.message !== "string") {
        return badRequest("SMS message must be a string");
      }
      if (!body.season_id) return badRequest("Season ID is required");
      if (
        body.category !== undefined && body.category !== null &&
        body.category !== "" && typeof body.category !== "string"
      ) {
        return badRequest("category must be text");
      }

      const owned = await ownSeason(
        serviceClient,
        String(body.season_id),
        userId,
      );
      if (owned.response) return owned.response;
      const parsed = parseAgricultureSms(body.message);
      if (!parsed.success) {
        return badRequest(
          `Failed to parse SMS: ${parsed.error || "Unknown error"}`,
        );
      }

      const inputCategory = body.category || parsed.input_type || "other";
      const amount = parsed.amount || 0;
      const { data: input, error } = await serviceClient.from("farm_inputs")
        .insert({
          season_id: owned.data.id,
          input_type: inputCategory,
          category: inputCategory,
          description: parsed.counterparty || parsed.input_type,
          total_cost: amount,
          purchase_date: parsed.transaction_date || new Date().toISOString(),
          supplier: parsed.counterparty || null,
          raw_message: body.message,
        }).select("*").single();
      if (error) throw error;
      return json({
        success: true,
        auto_logged: true,
        input_type: inputCategory,
        transaction: parsed,
        input,
        message: `✅ Auto-logged ${inputCategory} purchase: KSh ${
          amount.toFixed(2)
        }`,
      }, 201);
    }

    const profitability = path.match(
      /^\/agriculture\/seasons\/([^/]+)\/profitability$/,
    );
    if (profitability && request.method === "GET") {
      const [, seasonId] = profitability;
      const owned = await ownSeason(serviceClient, seasonId, userId);
      if (owned.response) return owned.response;
      const season = owned.data;
      const [{ data: farm }, inputs, outputs, labour] = await Promise.all([
        serviceClient.from("farms").select("name").eq("id", season.farm_id)
          .single(),
        serviceClient.from("farm_inputs").select("*").eq("season_id", seasonId),
        serviceClient.from("farm_outputs").select("*").eq(
          "season_id",
          seasonId,
        ),
        serviceClient.from("farm_labour").select("*").eq("season_id", seasonId),
      ]);
      if (inputs.error) throw inputs.error;
      if (outputs.error) throw outputs.error;
      if (labour.error) throw labour.error;
      const inputRows = inputs.data || [];
      const outputRows = outputs.data || [];
      const labourRows = labour.data || [];
      const totalInputCost = inputRows.reduce(
        (sum: number, row: any) => sum + Number(row.total_cost || 0),
        0,
      );
      const totalLabourCost = labourRows.reduce(
        (sum: number, row: any) => sum + Number(row.total_wage || 0),
        0,
      );
      const totalCost = totalInputCost + totalLabourCost;
      const totalRevenue = outputRows.reduce(
        (sum: number, row: any) => sum + Number(row.total_value || 0),
        0,
      );
      const grossProfit = totalRevenue - totalCost;
      const grouped = (rows: any[], category: string, amount: string) =>
        rows.reduce(
          (
            acc: Record<string, { total: number; count: number; items: any[] }>,
            row,
          ) => {
            const key = row[category] ||
              (category === "category" && amount === "total_value"
                ? "harvest"
                : "other");
            acc[key] ||= { total: 0, count: 0, items: [] };
            acc[key].total += Number(row[amount] || 0);
            acc[key].count += 1;
            acc[key].items.push(row);
            return acc;
          },
          {},
        );
      const averagePrice = outputRows.length
        ? outputRows.reduce(
          (sum: number, row: any) => sum + Number(row.unit_price || 0),
          0,
        ) / outputRows.length
        : 0;
      return json({
        profitability: {
          season: {
            id: season.id,
            name: season.name,
            farm_name: farm?.name,
            crop_type: season.crop_type,
            start_date: season.start_date,
            end_date: season.end_date,
          },
          summary: {
            total_input_cost: totalInputCost,
            total_labour_cost: totalLabourCost,
            total_cost: totalCost,
            total_revenue: totalRevenue,
            gross_profit: grossProfit,
            profit_margin: totalRevenue > 0
              ? grossProfit / totalRevenue * 100
              : 0,
            roi: totalCost > 0 ? grossProfit / totalCost * 100 : 0,
            input_count: inputRows.length,
            output_count: outputRows.length,
            labour_count: labourRows.length,
          },
          break_even: averagePrice > 0 && totalCost > 0
            ? { quantity: totalCost / averagePrice, unit: "kg" }
            : null,
          inputs_by_category: grouped(inputRows, "category", "total_cost"),
          outputs_by_category: grouped(outputRows, "category", "total_value"),
          inputs: inputRows,
          outputs: outputRows,
          labour: labourRows,
        },
      });
    }

    const recordResponse = await handleSeasonRecord(
      request,
      path,
      serviceClient,
      userId,
    );
    if (recordResponse) return recordResponse;
    return null;
  } catch (error) {
    console.error("Agriculture API request failed:", error);
    return serverError("Agriculture request failed.");
  }
}
