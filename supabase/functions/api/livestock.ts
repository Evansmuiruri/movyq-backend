// deno-lint-ignore-file no-explicit-any

type Profile = { id: number | string } | null;

const SPECIES = ["cattle", "goat", "poultry"];
const PURPOSES = ["dairy", "meat", "eggs", "breeding", "mixed"];
const EVENT_TYPES = [
  "mortality",
  "birth",
  "weight",
  "breeding",
  "vaccination",
  "other",
];
const SALE_TYPES = ["eggs", "live_animal", "birds", "meat", "manure", "other"];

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

function rpcFailure(error: any, missingResource: string) {
  if (error?.code === "42501") return accessDenied();
  if (error?.code === "P0002") return notFound(missingResource);
  if (error?.code === "22023" || error?.code === "22003") {
    return badRequest(error.message || "Invalid livestock operation");
  }
  if (error?.code === "55000" || error?.code === "40001") {
    return json({ error: error.message || "Livestock status changed." }, 409);
  }
  console.error("Livestock RPC failed:", error?.message || error);
  return serverError(`${missingResource} operation failed.`);
}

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
    if (body[key] === undefined || body[key] === null || body[key] === "") {
      return `${key} is required`;
    }
  }
  return null;
}

function validId(id: string): boolean {
  return /^\d+$/.test(id);
}

function handlesLivestockRoute(request: Request, path: string): boolean {
  const method = request.method;
  return (
    (path === "/dairy/animals" && ["GET", "POST"].includes(method)) ||
    (/^\/dairy\/animals\/[^/]+$/.test(path) &&
      ["GET", "PUT", "DELETE"].includes(method)) ||
    (/^\/dairy\/animals\/[^/]+\/(milk|feed|acaricides|vet|eggs|events)$/.test(
      path,
    ) && ["GET", "POST"].includes(method)) ||
    (/^\/dairy\/(milk|feed)\/[^/]+$/.test(path) &&
      ["PUT", "DELETE"].includes(method)) ||
    (/^\/dairy\/(acaricides|vet|eggs|events)\/[^/]+$/.test(path) &&
      method === "DELETE") ||
    (path === "/dairy/overview" && method === "GET") ||
    (path === "/dairy/milk-sales" && ["GET", "POST"].includes(method)) ||
    (/^\/dairy\/milk-sales\/[^/]+$/.test(path) &&
      ["PUT", "DELETE"].includes(method)) ||
    (path === "/dairy/livestock-sales" && ["GET", "POST"].includes(method)) ||
    (/^\/dairy\/livestock-sales\/[^/]+$/.test(path) &&
      method === "DELETE") ||
    (path === "/dairy/profitability" && method === "GET")
  );
}

function dateString(date: Date): string {
  return date.toISOString().slice(0, 10);
}

async function fetchAllRows(makeQuery: () => any): Promise<any[]> {
  const pageSize = 1000;
  const rows: any[] = [];
  for (let offset = 0;; offset += pageSize) {
    const { data, error } = await makeQuery()
      .order("id", { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (error) throw error;
    const page = data || [];
    rows.push(...page);
    if (page.length < pageSize) return rows;
  }
}

async function ownAnimal(client: any, id: string, userId: number | string) {
  if (!validId(id)) {
    return { response: badRequest("Animal ID must be a number") };
  }
  const { data, error } = await client.from("animals").select("*").eq("id", id)
    .maybeSingle();
  if (error) throw error;
  if (!data) return { response: notFound("Animal") };
  if (String(data.user_id) !== String(userId)) {
    return { response: accessDenied() };
  }
  return { data };
}

async function ownedRecord(
  client: any,
  table: string,
  id: string,
  userId: number | string,
  options: { directOwner?: boolean; missing?: string } = {},
) {
  if (!validId(id)) {
    return { response: badRequest("Record ID must be a number") };
  }
  const { data: record, error } = await client.from(table).select("*").eq(
    "id",
    id,
  ).maybeSingle();
  if (error) throw error;
  if (!record) return { response: notFound(options.missing || "Record") };
  if (options.directOwner) {
    if (String(record.user_id) !== String(userId)) {
      return { response: accessDenied() };
    }
    return { data: record };
  }
  if (record.animal_id === null || record.animal_id === undefined) {
    return { response: accessDenied() };
  }
  const animal = await ownAnimal(client, String(record.animal_id), userId);
  return animal.response ? { response: animal.response } : { data: record };
}

async function ownedAcaricide(
  client: any,
  id: string,
  userId: number | string,
) {
  if (!validId(id)) {
    return { response: badRequest("Record ID must be a number") };
  }
  const { data: record, error } = await client.from("acaricide_records")
    .select("*").eq("id", id).maybeSingle();
  if (error) throw error;
  if (!record) return { response: notFound("Acaricide record") };
  if (record.animal_id !== null && record.animal_id !== undefined) {
    const animal = await ownAnimal(client, String(record.animal_id), userId);
    return animal.response ? { response: animal.response } : { data: record };
  }
  if (
    record.recorded_by_staff_id === null ||
    record.recorded_by_staff_id === undefined
  ) {
    return { response: accessDenied() };
  }
  const staff = await client.from("staff_accounts").select("id")
    .eq("id", record.recorded_by_staff_id).eq("owner_id", userId)
    .maybeSingle();
  if (staff.error) throw staff.error;
  return staff.data ? { data: record } : { response: accessDenied() };
}

const children: Record<string, {
  table: string;
  listKey: string;
  responseKey: string;
  order: string;
  fields: string[];
  numeric: string[];
  required: string[];
}> = {
  milk: {
    table: "milk_production",
    listKey: "records",
    responseKey: "record",
    order: "date",
    fields: [
      "date",
      "morning_yield",
      "evening_yield",
      "total_yield",
      "fat_content",
      "protein_content",
      "notes",
    ],
    numeric: [
      "morning_yield",
      "evening_yield",
      "total_yield",
      "fat_content",
      "protein_content",
    ],
    required: ["date"],
  },
  feed: {
    table: "feed_costs",
    listKey: "feed_costs",
    responseKey: "feed_cost",
    order: "purchase_date",
    fields: [
      "feed_type",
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
    numeric: ["quantity", "unit_cost", "total_cost"],
    required: ["feed_type", "total_cost"],
  },
  acaricides: {
    table: "acaricide_records",
    listKey: "acaricide_records",
    responseKey: "acaricide_record",
    order: "application_date",
    fields: [
      "application_date",
      "product_name",
      "quantity",
      "unit",
      "unit_cost",
      "total_cost",
      "application_method",
      "notes",
    ],
    numeric: ["quantity", "unit_cost", "total_cost"],
    required: ["application_date", "product_name", "total_cost"],
  },
  vet: {
    table: "veterinary_records",
    listKey: "vet_records",
    responseKey: "vet_record",
    order: "visit_date",
    fields: [
      "visit_date",
      "diagnosis",
      "treatment",
      "medications",
      "cost",
      "vet_name",
      "notes",
    ],
    numeric: ["cost"],
    required: ["visit_date"],
  },
  eggs: {
    table: "egg_production",
    listKey: "records",
    responseKey: "record",
    order: "date",
    fields: ["date", "eggs_collected", "broken", "notes"],
    numeric: ["eggs_collected", "broken"],
    required: ["date", "eggs_collected"],
  },
  events: {
    table: "livestock_events",
    listKey: "events",
    responseKey: "event",
    order: "event_date",
    fields: ["event_type", "event_date", "quantity", "notes"],
    numeric: ["quantity"],
    required: ["event_type", "event_date"],
  },
};

async function listAnimalChildren(
  request: Request,
  client: any,
  animalId: string,
  userId: number | string,
  resource: string,
) {
  const cfg = children[resource];
  const animal = await ownAnimal(client, animalId, userId);
  if (animal.response) return animal.response;
  let query = client.from(cfg.table).select("*").eq("animal_id", animalId)
    .order(cfg.order, { ascending: false });
  if (resource === "events") query = query.order("id", { ascending: false });
  const params = new URL(request.url).searchParams;
  if (params.has("startDate")) {
    query = query.gte(
      cfg.order === "event_date" ? "event_date" : cfg.order,
      params.get("startDate"),
    );
  }
  if (params.has("endDate")) {
    query = query.lte(
      cfg.order === "event_date" ? "event_date" : cfg.order,
      params.get("endDate"),
    );
  }
  const { data, error } = await query;
  if (error) throw error;
  const rows = data || [];
  if (resource === "acaricides") {
    const staff = await client.from("staff_accounts").select("id")
      .eq("owner_id", userId);
    if (staff.error) throw staff.error;
    const staffIds = (staff.data || []).map((account: any) => account.id);
    if (staffIds.length) {
      let generalQuery = client.from("acaricide_records").select("*")
        .is("animal_id", null).in("recorded_by_staff_id", staffIds)
        .order("application_date", { ascending: false });
      if (params.has("startDate")) {
        generalQuery = generalQuery.gte(
          "application_date",
          params.get("startDate"),
        );
      }
      if (params.has("endDate")) {
        generalQuery = generalQuery.lte(
          "application_date",
          params.get("endDate"),
        );
      }
      const general = await generalQuery;
      if (general.error) throw general.error;
      rows.push(...(general.data || []));
      rows.sort((left: any, right: any) =>
        String(right.application_date).localeCompare(
          String(left.application_date),
        )
      );
    }
  }
  if (resource === "milk") return json({ records: rows });
  if (resource === "eggs") {
    const collected = rows.reduce(
      (sum: number, row: any) => sum + Number(row.eggs_collected || 0),
      0,
    );
    const broken = rows.reduce(
      (sum: number, row: any) => sum + Number(row.broken || 0),
      0,
    );
    return json({
      records: rows,
      summary: {
        total_collected: collected,
        total_broken: broken,
        days_recorded: rows.length,
        avg_per_day: rows.length ? collected / rows.length : 0,
        lay_rate: rows.length && Number(animal.data.quantity) > 0
          ? collected / rows.length / Number(animal.data.quantity) * 100
          : 0,
      },
    });
  }
  return json({ [cfg.listKey]: rows });
}

async function createMortalityEvent(
  client: any,
  animal: any,
  userId: number | string,
  values: Record<string, unknown>,
) {
  const { data, error } = await client.rpc("record_livestock_mortality", {
    p_owner_id: userId,
    p_animal_id: animal.id,
    p_event_date: values.event_date,
    p_quantity: values.quantity === undefined || values.quantity === null
      ? null
      : Number(values.quantity),
    p_notes: values.notes ?? null,
  });
  if (error) return rpcFailure(error, "Mortality record");
  if (!data?.event) {
    return serverError("Mortality RPC returned no event record.");
  }
  return json({ success: true, event: data.event }, 201);
}

async function createAnimalChild(
  request: Request,
  client: any,
  animalId: string,
  userId: number | string,
  resource: string,
) {
  const cfg = children[resource];
  const body = await bodyOf(request);
  if (!body) return badRequest("A valid JSON object is required");
  const missing = required(body, cfg.required);
  if (missing) return badRequest(missing);
  const values = payload(body, cfg.fields, cfg.numeric);
  if (typeof values === "string") return badRequest(values);
  const owner = await ownAnimal(client, animalId, userId);
  if (owner.response) return owner.response;
  if (resource === "eggs") {
    if (owner.data.species !== "poultry") {
      return badRequest("Egg records are only for poultry flocks");
    }
    const count = Number(values.eggs_collected);
    const broken = values.broken === undefined ? 0 : Number(values.broken);
    if (!Number.isInteger(count) || count < 0) {
      return badRequest("eggs_collected must be a non-negative whole number");
    }
    if (!Number.isInteger(broken) || broken < 0 || broken > count) {
      return badRequest(
        "Broken eggs must be a whole number between zero and eggs collected",
      );
    }
    values.broken = broken;
  }
  if (resource === "milk") {
    if (values.total_yield === undefined) {
      values.total_yield = Number(values.morning_yield || 0) +
        Number(values.evening_yield || 0);
    }
    if (Number(values.total_yield) <= 0) {
      return badRequest("Total yield must be greater than 0");
    }
  }
  if (resource === "milk" || resource === "eggs") {
    const { data: duplicate, error: duplicateError } = await client.from(
      cfg.table,
    )
      .select("id").eq("animal_id", animalId).eq(cfg.order, values[cfg.order])
      .maybeSingle();
    if (duplicateError) throw duplicateError;
    if (duplicate) {
      return json({ error: "A record for this date already exists" }, 409);
    }
  }
  if (
    resource === "events" && !EVENT_TYPES.includes(String(values.event_type))
  ) {
    return badRequest("Unknown record type");
  }
  if (resource === "events" && values.event_type === "mortality") {
    return await createMortalityEvent(client, owner.data, userId, values);
  }
  values.animal_id = animalId;
  const { data, error } = await client.from(cfg.table).insert(values).select(
    "*",
  ).single();
  if (error) throw error;
  return json({ success: true, [cfg.responseKey]: data }, 201);
}

async function handleAnimalChild(
  request: Request,
  path: string,
  client: any,
  userId: number | string,
) {
  const listMatch = path.match(
    /^\/dairy\/animals\/([^/]+)\/(milk|feed|acaricides|vet|eggs|events)$/,
  );
  if (listMatch && request.method === "GET") {
    return await listAnimalChildren(
      request,
      client,
      listMatch[1],
      userId,
      listMatch[2],
    );
  }
  if (listMatch && request.method === "POST") {
    return await createAnimalChild(
      request,
      client,
      listMatch[1],
      userId,
      listMatch[2],
    );
  }

  const idMatch = path.match(
    /^\/dairy\/(milk|feed|acaricides|vet|eggs|events)\/([^/]+)$/,
  );
  if (!idMatch) return null;
  const [, resource, id] = idMatch;
  const cfg = children[resource];
  if (
    (resource === "milk" || resource === "feed") && request.method === "PUT"
  ) {
    const body = await bodyOf(request);
    if (!body) return badRequest("A valid JSON object is required");
    const values = payload(body, cfg.fields, cfg.numeric);
    if (typeof values === "string") return badRequest(values);
    if (!Object.keys(values).length) {
      return badRequest("At least one editable field is required");
    }
    const owned = await ownedRecord(client, cfg.table, id, userId, {
      missing: resource === "milk" ? "Record" : "Feed cost",
    });
    if (owned.response) return owned.response;
    const { data, error } = await client.from(cfg.table).update(values).eq(
      "id",
      id,
    )
      .select("*").single();
    if (error) throw error;
    return json({ success: true, [cfg.responseKey]: data });
  }
  if (request.method !== "DELETE") return null;
  const owned = resource === "acaricides"
    ? await ownedAcaricide(client, id, userId)
    : await ownedRecord(client, cfg.table, id, userId, {
      missing: resource === "vet"
        ? "Vet record"
        : resource === "eggs"
        ? "Record"
        : resource === "events"
        ? "Record"
        : "Acaricide record",
    });
  if (owned.response) return owned.response;
  if (resource === "events" && owned.data.event_type === "mortality") {
    const { error } = await client.rpc("delete_livestock_mortality", {
      p_owner_id: userId,
      p_event_id: Number(id),
    });
    if (error) return rpcFailure(error, "Mortality record");
    return json({ success: true });
  }
  const { error } = await client.from(cfg.table).delete().eq("id", id);
  if (error) throw error;
  return json({ success: true });
}

const saleFields = [
  "sale_date",
  "quantity_liters",
  "price_per_liter",
  "total_revenue",
  "buyer_name",
  "buyer_phone",
  "payment_method",
  "status",
  "notes",
];
const saleNumeric = ["quantity_liters", "price_per_liter", "total_revenue"];

export async function handleLivestockRequest(
  request: Request,
  path: string,
  serviceClient: any,
  profile: Profile,
): Promise<Response | null> {
  if (!handlesLivestockRoute(request, path)) return null;
  if (!profile?.id) return json({ error: "Authentication required." }, 401);
  const userId = profile.id;

  try {
    if (path === "/dairy/animals") {
      if (request.method === "GET") {
        let query = serviceClient.from("animals").select("*").eq(
          "user_id",
          userId,
        )
          .order("species", { ascending: true }).order("name", {
            ascending: true,
          });
        const species = new URL(request.url).searchParams.get("species");
        if (species && SPECIES.includes(species)) {
          query = query.eq("species", species);
        }
        const { data: animals, error } = await query;
        if (error) throw error;
        const ids = (animals || []).map((animal: any) => animal.id);
        if (!ids.length) return json({ animals: [] });
        const [milk, eggs] = await Promise.all([
          serviceClient.from("milk_production").select(
            "animal_id,date,total_yield",
          )
            .in("animal_id", ids),
          serviceClient.from("egg_production").select(
            "animal_id,date,eggs_collected",
          )
            .in("animal_id", ids),
        ]);
        if (milk.error) throw milk.error;
        if (eggs.error) throw eggs.error;
        const cutoff = dateString(
          new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
        );
        const result = (animals || []).map((animal: any) => {
          const milkRows = (milk.data || []).filter((row: any) =>
            String(row.animal_id) === String(animal.id)
          );
          const milkRecent = milkRows.filter((row: any) => row.date >= cutoff);
          const eggRows = (eggs.data || []).filter((row: any) =>
            String(row.animal_id) === String(animal.id)
          );
          const eggRecent = eggRows.filter((row: any) => row.date >= cutoff);
          const milkTotal = milkRecent.reduce(
            (sum: number, row: any) => sum + Number(row.total_yield || 0),
            0,
          );
          const eggTotal = eggRecent.reduce(
            (sum: number, row: any) => sum + Number(row.eggs_collected || 0),
            0,
          );
          const milkDays = new Set(milkRecent.map((row: any) => row.date)).size;
          const eggDays = new Set(eggRecent.map((row: any) => row.date)).size;
          return {
            ...animal,
            milk_record_count: milkRows.length,
            last_milk_date: milkRows.reduce(
              (latest: string | null, row: any) =>
                !latest || row.date > latest ? row.date : latest,
              null,
            ),
            milk_30d: milkTotal,
            milk_days_30d: milkDays,
            eggs_30d: eggTotal,
            egg_days_30d: eggDays,
            stats: {
              total_milk_30d: milkTotal,
              avg_daily_yield: milkDays ? milkTotal / milkDays : 0,
              eggs_30d: eggTotal,
              avg_daily_eggs: eggDays ? eggTotal / eggDays : 0,
            },
          };
        });
        return json({ animals: result });
      }
      if (request.method === "POST") {
        const body = await bodyOf(request);
        if (!body) return badRequest("A valid JSON object is required");
        const missing = required(body, ["tag_id"]);
        if (missing) return badRequest(missing);
        const species = body.species === undefined ? "cattle" : body.species;
        if (!SPECIES.includes(String(species))) {
          return badRequest("Species must be cattle, goat or poultry");
        }
        const flock = species === "poultry";
        const purpose = PURPOSES.includes(String(body.purpose))
          ? body.purpose
          : flock
          ? "eggs"
          : "dairy";
        const values = payload(body, [
          "tag_id",
          "name",
          "breed",
          "gender",
          "birth_date",
          "status",
          "purchase_date",
          "purchase_price",
          "notes",
          "quantity",
        ], ["purchase_price", "quantity"]);
        if (typeof values === "string") return badRequest(values);
        if (flock) {
          const quantity = Math.floor(Number(values.quantity));
          if (!(quantity >= 1)) {
            return badRequest("Enter how many birds are in this flock");
          }
          values.quantity = quantity;
        } else {
          values.quantity = 1;
        }
        values.user_id = userId;
        values.species = species;
        values.purpose = purpose;
        values.is_flock = flock ? 1 : 0;
        if (values.status === undefined) values.status = "active";
        const { data, error } = await serviceClient.from("animals").insert(
          values,
        )
          .select("*").single();
        if (error?.code === "23505") {
          return json({
            error: "An animal or flock with this ID already exists",
          }, 409);
        }
        if (error) throw error;
        return json({ success: true, animal: data }, 201);
      }
      return null;
    }

    const animalIdMatch = path.match(/^\/dairy\/animals\/([^/]+)$/);
    if (animalIdMatch) {
      const [, id] = animalIdMatch;
      if (request.method === "GET") {
        const owned = await ownAnimal(serviceClient, id, userId);
        return owned.response || json({ animal: owned.data });
      }
      if (request.method === "PUT") {
        const body = await bodyOf(request);
        if (!body) return badRequest("A valid JSON object is required");
        const owned = await ownAnimal(serviceClient, id, userId);
        if (owned.response) return owned.response;
        const values = payload(body, [
          "tag_id",
          "name",
          "breed",
          "gender",
          "birth_date",
          "status",
          "purchase_date",
          "purchase_price",
          "notes",
          "quantity",
        ], ["purchase_price", "quantity"]);
        if (typeof values === "string") return badRequest(values);
        if (body.species !== undefined) {
          if (!SPECIES.includes(String(body.species))) {
            return badRequest("Species must be cattle, goat or poultry");
          }
          values.species = body.species;
          values.is_flock = body.species === "poultry" ? 1 : 0;
          if (body.species !== "poultry") values.quantity = 1;
        }
        if (body.purpose !== undefined) {
          if (!PURPOSES.includes(String(body.purpose))) {
            return badRequest("Invalid animal purpose");
          }
          values.purpose = body.purpose;
        }
        const flock = (values.species || owned.data.species) === "poultry";
        if (flock && values.quantity !== undefined) {
          const quantity = Math.floor(Number(values.quantity));
          if (quantity < 0) {
            return badRequest("Bird count must be zero or more");
          }
          values.quantity = quantity;
        }
        if (!Object.keys(values).length) {
          return badRequest("At least one editable field is required");
        }
        const { data, error } = await serviceClient.from("animals").update(
          values,
        )
          .eq("id", id).eq("user_id", userId).select("*").single();
        if (error?.code === "23505") {
          return json({
            error: "An animal or flock with this ID already exists",
          }, 409);
        }
        if (error) throw error;
        return json({ success: true, animal: data });
      }
      if (request.method === "DELETE") {
        const owned = await ownAnimal(serviceClient, id, userId);
        if (owned.response) return owned.response;
        const { error } = await serviceClient.from("animals").delete()
          .eq("id", id).eq("user_id", userId);
        if (error) throw error;
        return json({ success: true });
      }
    }

    if (path === "/dairy/overview" && request.method === "GET") {
      const { data: animals, error } = await serviceClient.from("animals")
        .select("id,species,status,quantity").eq("user_id", userId);
      if (error) throw error;
      const rows = animals || [];
      const ids = rows.map((row: any) => row.id);
      const cutoff = dateString(
        new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
      );
      let milkRows: any[] = [];
      let eggRows: any[] = [];
      let eventRows: any[] = [];
      if (ids.length) {
        const [milk, eggs, events] = await Promise.all([
          serviceClient.from("milk_production").select("total_yield,date").in(
            "animal_id",
            ids,
          ).gte("date", cutoff),
          serviceClient.from("egg_production").select("eggs_collected,date").in(
            "animal_id",
            ids,
          ).gte("date", cutoff),
          serviceClient.from("livestock_events").select(
            "quantity,event_date,event_type",
          ).in("animal_id", ids)
            .eq("event_type", "mortality").gte("event_date", cutoff),
        ]);
        if (milk.error) throw milk.error;
        if (eggs.error) throw eggs.error;
        if (events.error) throw events.error;
        milkRows = milk.data || [];
        eggRows = eggs.data || [];
        eventRows = events.data || [];
      }
      const bySpecies = SPECIES.map((species) => {
        const group = rows.filter((animal: any) =>
          animal.species === species && animal.status === "active"
        );
        return {
          species,
          records: group.length,
          head: group.reduce(
            (sum: number, animal: any) => sum + Number(animal.quantity || 1),
            0,
          ),
        };
      }).filter((row) => row.records > 0);
      return json({
        by_species: bySpecies,
        milk_30d: milkRows.reduce(
          (sum, row) => sum + Number(row.total_yield || 0),
          0,
        ),
        eggs_30d: eggRows.reduce(
          (sum, row) => sum + Number(row.eggs_collected || 0),
          0,
        ),
        mortality_30d: eventRows.reduce(
          (sum, row) => sum + Number(row.quantity ?? 1),
          0,
        ),
      });
    }

    const childResponse = await handleAnimalChild(
      request,
      path,
      serviceClient,
      userId,
    );
    if (childResponse) return childResponse;

    if (path === "/dairy/milk-sales" && request.method === "GET") {
      let query = serviceClient.from("milk_sales").select("*").eq(
        "user_id",
        userId,
      );
      const params = new URL(request.url).searchParams;
      if (params.has("startDate")) {
        query = query.gte("sale_date", params.get("startDate"));
      }
      if (params.has("endDate")) {
        query = query.lte("sale_date", params.get("endDate"));
      }
      const { data, error } = await query.order("sale_date", {
        ascending: false,
      });
      if (error) throw error;
      const sales = data || [];
      const totalQuantity = sales.reduce(
        (sum: number, sale: any) => sum + Number(sale.quantity_liters || 0),
        0,
      );
      const totalRevenue = sales.reduce(
        (sum: number, sale: any) => sum + Number(sale.total_revenue || 0),
        0,
      );
      return json({
        sales,
        summary: {
          total_sales: sales.length,
          total_quantity_liters: totalQuantity,
          total_revenue: totalRevenue,
          avg_price_per_liter: totalQuantity > 0
            ? totalRevenue / totalQuantity
            : 0,
        },
      });
    }
    if (path === "/dairy/milk-sales" && request.method === "POST") {
      const body = await bodyOf(request);
      if (!body) return badRequest("A valid JSON object is required");
      const missing = required(body, [
        "sale_date",
        "quantity_liters",
        "price_per_liter",
      ]);
      if (missing) return badRequest(missing);
      const values = payload(body, saleFields, saleNumeric);
      if (typeof values === "string") return badRequest(values);
      if (
        Number(values.quantity_liters) <= 0 ||
        Number(values.price_per_liter) < 0
      ) {
        return badRequest(
          "Quantity must be greater than zero and price cannot be negative",
        );
      }
      if (values.total_revenue === undefined) {
        values.total_revenue = Number(values.quantity_liters) *
          Number(values.price_per_liter);
      }
      values.user_id = userId;
      const { data, error } = await serviceClient.from("milk_sales").insert(
        values,
      ).select("*").single();
      if (error) throw error;
      return json({ success: true, sale: data }, 201);
    }
    const milkSale = path.match(/^\/dairy\/milk-sales\/([^/]+)$/);
    if (milkSale && request.method === "PUT") {
      const [, id] = milkSale;
      const body = await bodyOf(request);
      if (!body) return badRequest("A valid JSON object is required");
      const values = payload(body, saleFields, saleNumeric);
      if (typeof values === "string") return badRequest(values);
      if (!Object.keys(values).length) {
        return badRequest("At least one editable field is required");
      }
      if (
        values.quantity_liters !== undefined &&
        Number(values.quantity_liters) <= 0
      ) {
        return badRequest("Quantity must be greater than zero");
      }
      if (
        values.price_per_liter !== undefined &&
        Number(values.price_per_liter) < 0
      ) {
        return badRequest("Price cannot be negative");
      }
      const { data: existing, error: lookupError } = await serviceClient.from(
        "milk_sales",
      )
        .select("id,user_id").eq("id", id).maybeSingle();
      if (lookupError) throw lookupError;
      if (!existing) return notFound("Sale");
      if (String(existing.user_id) !== String(userId)) return accessDenied();
      if (
        values.total_revenue === undefined &&
        (values.quantity_liters !== undefined ||
          values.price_per_liter !== undefined)
      ) {
        const { data: previous, error } = await serviceClient.from("milk_sales")
          .select("quantity_liters,price_per_liter").eq("id", id).single();
        if (error) throw error;
        values.total_revenue =
          Number(values.quantity_liters ?? previous.quantity_liters) *
          Number(values.price_per_liter ?? previous.price_per_liter);
      }
      const { data, error } = await serviceClient.from("milk_sales").update(
        values,
      )
        .eq("id", id).eq("user_id", userId).select("*").single();
      if (error) throw error;
      return json({ success: true, sale: data });
    }
    if (milkSale && request.method === "DELETE") {
      const [, id] = milkSale;
      const owned = await ownedRecord(serviceClient, "milk_sales", id, userId, {
        directOwner: true,
        missing: "Sale",
      });
      if (owned.response) return owned.response;
      const { error } = await serviceClient.from("milk_sales").delete()
        .eq("id", id).eq("user_id", userId);
      if (error) throw error;
      return json({ success: true });
    }

    if (path === "/dairy/livestock-sales" && request.method === "GET") {
      let query = serviceClient.from("livestock_sales").select("*").eq(
        "user_id",
        userId,
      );
      const params = new URL(request.url).searchParams;
      if (params.has("startDate")) {
        query = query.gte("sale_date", params.get("startDate"));
      }
      if (params.has("endDate")) {
        query = query.lte("sale_date", params.get("endDate"));
      }
      if (params.has("product_type")) {
        query = query.eq("product_type", params.get("product_type"));
      }
      const { data, error } = await query.order("sale_date", {
        ascending: false,
      }).order("id", { ascending: false });
      if (error) throw error;
      const sales = data || [];
      const animalIds = [
        ...new Set(sales.map((sale: any) => sale.animal_id).filter(Boolean)),
      ];
      let animals: any[] = [];
      if (animalIds.length) {
        const result = await serviceClient.from("animals").select(
          "id,tag_id,name",
        )
          .eq("user_id", userId).in("id", animalIds);
        if (result.error) throw result.error;
        animals = result.data || [];
      }
      const animalById = new Map(
        animals.map((animal: any) => [String(animal.id), animal]),
      );
      const enriched = sales.map((sale: any) => ({
        ...sale,
        tag_id: animalById.get(String(sale.animal_id))?.tag_id ?? null,
        animal_name: animalById.get(String(sale.animal_id))?.name ?? null,
      }));
      const byType: Record<
        string,
        { quantity: number; revenue: number; count: number }
      > = {};
      for (const sale of sales) {
        byType[sale.product_type] ||= { quantity: 0, revenue: 0, count: 0 };
        byType[sale.product_type].quantity += Number(sale.quantity || 0);
        byType[sale.product_type].revenue += Number(sale.total_revenue || 0);
        byType[sale.product_type].count += 1;
      }
      return json({
        sales: enriched,
        summary: {
          total_sales: sales.length,
          total_revenue: sales.reduce(
            (sum: number, sale: any) => sum + Number(sale.total_revenue || 0),
            0,
          ),
          by_type: byType,
        },
      });
    }
    if (path === "/dairy/livestock-sales" && request.method === "POST") {
      const body = await bodyOf(request);
      if (!body) return badRequest("A valid JSON object is required");
      const missing = required(body, [
        "product_type",
        "sale_date",
        "quantity",
        "unit_price",
      ]);
      if (missing) return badRequest(missing);
      if (!SALE_TYPES.includes(String(body.product_type))) {
        return badRequest("Choose a supported product_type");
      }
      if (
        body.remove_from_stock !== undefined &&
        typeof body.remove_from_stock !== "boolean" &&
        body.remove_from_stock !== "true" &&
        body.remove_from_stock !== "false"
      ) {
        return badRequest("remove_from_stock must be a boolean");
      }
      const values = payload(body, [
        "animal_id",
        "product_type",
        "sale_date",
        "quantity",
        "unit",
        "unit_price",
        "total_revenue",
        "buyer_name",
        "buyer_phone",
        "payment_method",
        "notes",
      ], ["animal_id", "quantity", "unit_price", "total_revenue"]);
      if (typeof values === "string") return badRequest(values);
      if (Number(values.quantity) <= 0 || Number(values.unit_price) < 0) {
        return badRequest(
          "Quantity must be greater than zero and unit price cannot be negative",
        );
      }
      let animalId: string | null = null;
      let animal: any = null;
      if (
        values.animal_id !== undefined && values.animal_id !== null &&
        values.animal_id !== ""
      ) {
        const owner = await ownAnimal(
          serviceClient,
          String(values.animal_id),
          userId,
        );
        if (owner.response) return owner.response;
        animalId = String(owner.data.id);
        animal = owner.data;
      }
      if (values.total_revenue === undefined) {
        values.total_revenue = Math.round(
          Number(values.quantity) * Number(values.unit_price) * 100,
        ) / 100;
      }
      if (
        animal && (body.remove_from_stock === true ||
          body.remove_from_stock === "true")
      ) {
        const { data, error } = await serviceClient.rpc(
          "record_livestock_sale_with_stock",
          {
            p_owner_id: userId,
            p_animal_id: animal.id,
            p_product_type: values.product_type,
            p_sale_date: values.sale_date,
            p_quantity: values.quantity,
            p_unit: values.unit || null,
            p_unit_price: values.unit_price,
            p_total_revenue: values.total_revenue,
            p_buyer_name: values.buyer_name || null,
            p_buyer_phone: values.buyer_phone || null,
            p_payment_method: values.payment_method || null,
            p_notes: values.notes || null,
          },
        );
        if (error) return rpcFailure(error, "Sale");
        if (!data?.sale) {
          return serverError("Livestock sale RPC returned no sale record.");
        }
        return json({ success: true, sale: data.sale }, 201);
      }
      values.user_id = userId;
      values.animal_id = animalId;
      const { data, error } = await serviceClient.from("livestock_sales")
        .insert(values).select("*").single();
      if (error) throw error;
      return json({ success: true, sale: data }, 201);
    }
    const livestockSale = path.match(/^\/dairy\/livestock-sales\/([^/]+)$/);
    if (livestockSale && request.method === "DELETE") {
      const [, id] = livestockSale;
      const owned = await ownedRecord(
        serviceClient,
        "livestock_sales",
        id,
        userId,
        {
          directOwner: true,
          missing: "Sale",
        },
      );
      if (owned.response) return owned.response;
      const { error } = await serviceClient.from("livestock_sales").delete()
        .eq("id", id).eq("user_id", userId);
      if (error) throw error;
      return json({ success: true });
    }

    if (path === "/dairy/profitability" && request.method === "GET") {
      const params = new URL(request.url).searchParams;
      const period = params.get("period") || "month";
      const requestedSpecies = params.get("species");
      const selectedSpecies = requestedSpecies &&
          SPECIES.includes(requestedSpecies)
        ? requestedSpecies
        : null;
      const now = new Date();
      const startDate = new Date(now);
      if (period === "week") startDate.setDate(now.getDate() - 7);
      else if (period === "quarter") startDate.setMonth(now.getMonth() - 3);
      else if (period === "year") startDate.setFullYear(now.getFullYear() - 1);
      else startDate.setMonth(now.getMonth() - 1);
      const start = startDate.toISOString().slice(0, 10);
      const all = await fetchAllRows(() =>
        serviceClient.from("animals").select(
          "id,tag_id,name,breed,status,species,purpose,quantity",
        ).eq("user_id", userId)
      );
      const animalIds = all.map((animal: any) => animal.id);
      const byAnimal = async (
        table: string,
        fields: string,
        dateColumn: string,
      ) => {
        if (!animalIds.length) return [];
        return await fetchAllRows(() =>
          serviceClient.from(table).select(fields)
            .in("animal_id", animalIds).gte(dateColumn, start)
        );
      };
      const [
        milkRows,
        eggRows,
        feedRows,
        vetRows,
        acaricideRows,
        mortalityRows,
        milkSalesRows,
        livestockSalesRows,
      ] = await Promise.all([
        byAnimal("milk_production", "animal_id,total_yield", "date"),
        byAnimal("egg_production", "animal_id,eggs_collected", "date"),
        byAnimal("feed_costs", "animal_id,total_cost", "purchase_date"),
        byAnimal("veterinary_records", "animal_id,cost", "visit_date"),
        byAnimal(
          "acaricide_records",
          "animal_id,total_cost",
          "application_date",
        ),
        animalIds.length
          ? fetchAllRows(() =>
            serviceClient.from("livestock_events")
              .select("animal_id,quantity").in("animal_id", animalIds)
              .eq("event_type", "mortality").gte("event_date", start)
          )
          : Promise.resolve([]),
        fetchAllRows(() =>
          serviceClient.from("milk_sales").select("total_revenue")
            .eq("user_id", userId).gte("sale_date", start)
        ),
        fetchAllRows(() =>
          serviceClient.from("livestock_sales")
            .select("animal_id,total_revenue").eq("user_id", userId)
            .gte("sale_date", start)
        ),
      ]);
      const sumByAnimal = (
        rows: any[],
        amountColumn: string,
        nullDefault = 0,
      ) => {
        const totals = new Map<string, number>();
        for (const row of rows || []) {
          if (row.animal_id === null || row.animal_id === undefined) continue;
          const key = String(row.animal_id);
          totals.set(
            key,
            (totals.get(key) || 0) +
              Number(row[amountColumn] ?? nullDefault),
          );
        }
        return totals;
      };
      const milkBy = sumByAnimal(milkRows, "total_yield");
      const eggsBy = sumByAnimal(eggRows, "eggs_collected");
      const feedBy = sumByAnimal(feedRows, "total_cost");
      const vetBy = sumByAnimal(vetRows, "cost");
      const acaricideBy = sumByAnimal(acaricideRows, "total_cost");
      const directSalesBy = sumByAnimal(livestockSalesRows, "total_revenue");
      const mortalityBy = sumByAnimal(
        mortalityRows,
        "quantity",
        1,
      );
      const milkSalesTotal = milkSalesRows.reduce(
        (sum: number, row: any) => sum + Number(row.total_revenue || 0),
        0,
      );
      const unallocatedSales = livestockSalesRows
        .filter((sale: any) =>
          sale.animal_id === null || sale.animal_id === undefined
        )
        .reduce(
          (sum: number, sale: any) => sum + Number(sale.total_revenue || 0),
          0,
        );
      const totalMilkProduced = [...milkBy.values()].reduce(
        (sum, value) => sum + value,
        0,
      );
      const rows = all.map((animal: any) => {
        const id = String(animal.id);
        const milk = milkBy.get(id) || 0;
        const milkRevenue = totalMilkProduced > 0
          ? milkSalesTotal * (milk / totalMilkProduced)
          : 0;
        const otherRevenue = directSalesBy.get(id) || 0;
        const feed = feedBy.get(id) || 0;
        const vet = vetBy.get(id) || 0;
        const acaricide = acaricideBy.get(id) || 0;
        const revenue = milkRevenue + otherRevenue;
        const totalCost = feed + vet + acaricide;
        const profit = revenue - totalCost;
        return {
          ...animal,
          total_milk: milk,
          total_eggs: eggsBy.get(id) || 0,
          deaths: mortalityBy.get(id) || 0,
          milk_revenue: milkRevenue,
          other_revenue: otherRevenue,
          revenue,
          feed_cost: feed,
          vet_cost: vet,
          acaricide_cost: acaricide,
          total_cost: totalCost,
          profit,
          profit_margin: revenue > 0 ? profit / revenue * 100 : 0,
        };
      });
      const sum = (list: any[], key: string) =>
        list.reduce((total, row) => total + Number(row[key] || 0), 0);
      const bySpecies = SPECIES.map((species) => {
        const list = rows.filter((row: any) => row.species === species);
        const revenue = sum(list, "revenue");
        const costs = sum(list, "total_cost");
        return {
          species,
          records: list.length,
          head: list.filter((row: any) => row.status === "active")
            .reduce(
              (total: number, row: any) => total + Number(row.quantity || 1),
              0,
            ),
          revenue,
          costs,
          profit: revenue - costs,
          milk: sum(list, "total_milk"),
          eggs: sum(list, "total_eggs"),
          deaths: sum(list, "deaths"),
        };
      });
      const scoped = selectedSpecies
        ? rows.filter((row: any) => row.species === selectedSpecies)
        : rows;
      const unallocatedRevenue = selectedSpecies
        ? 0
        : unallocatedSales + (totalMilkProduced > 0 ? 0 : milkSalesTotal);
      const totalRevenue = sum(scoped, "revenue") + unallocatedRevenue;
      const totalCosts = sum(scoped, "total_cost");
      const totalProfit = totalRevenue - totalCosts;
      const active = scoped.filter((animal: any) => animal.status === "active");
      return json({
        period,
        species: selectedSpecies || "all",
        start_date: start,
        end_date: now.toISOString().slice(0, 10),
        summary: {
          total_animals: scoped.length,
          active_animals: active.length,
          total_head: active.reduce(
            (total: number, animal: any) =>
              total + Number(animal.quantity || 1),
            0,
          ),
          total_milk_produced: sum(scoped, "total_milk"),
          total_eggs: sum(scoped, "total_eggs"),
          total_deaths: sum(scoped, "deaths"),
          unallocated_revenue: unallocatedRevenue,
          total_revenue: totalRevenue,
          total_costs: totalCosts,
          total_profit: totalProfit,
          profit_margin: totalRevenue > 0
            ? totalProfit / totalRevenue * 100
            : 0,
        },
        by_species: bySpecies,
        animals: scoped,
      });
    }
    return null;
  } catch (error) {
    console.error("Livestock API request failed:", error);
    return serverError("Livestock request failed.");
  }
}
