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

const errorResponse = (error: string, status: number) =>
  json({ error }, status);

type ParsedSms = {
  type: string;
  amount: number;
  counterparty: string;
  transaction_date: string;
  raw_message: string;
};

const messagePatterns: {
  type: string;
  regex: RegExp;
  counterpartyGroup?: number;
  dateGroup?: number;
  fixedCounterparty?: string;
}[] = [
  {
    type: "sent",
    regex:
      /Confirmed\.\s*Ksh\s*([\d,]+(?:\.\d{2})?)\s*sent to\s*([^\d]+?)\s*on\s*(\d{1,2}\/\d{1,2}\/\d{4}\s*\d{1,2}:\d{2}\s*[AP]M)?/i,
    counterpartyGroup: 2,
    dateGroup: 3,
  },
  {
    type: "received",
    regex:
      /Confirmed\.\s*You have received Ksh\s*([\d,]+(?:\.\d{2})?)\s*from\s*([^\d]+?)\s*on\s*(\d{1,2}\/\d{1,2}\/\d{4}\s*\d{1,2}:\d{2}\s*[AP]M)?/i,
    counterpartyGroup: 2,
    dateGroup: 3,
  },
  {
    type: "airtime",
    regex:
      /Confirmed\.\s*Ksh\s*([\d,]+(?:\.\d{2})?)\s*airtime\s*(?:purchased|bought)\s*on\s*(\d{1,2}\/\d{1,2}\/\d{4}\s*\d{1,2}:\d{2}\s*[AP]M)?/i,
    fixedCounterparty: "Airtime Purchase",
    dateGroup: 2,
  },
  {
    type: "till",
    regex:
      /Confirmed\.\s*Ksh\s*([\d,]+(?:\.\d{2})?)\s*paid to\s*([^\d]+?)\s*till\s*number/i,
    counterpartyGroup: 2,
  },
  {
    type: "withdraw",
    regex:
      /Confirmed\.\s*Ksh\s*([\d,]+(?:\.\d{2})?)\s*withdrawn from\s*([^\d]+?)\s*agent/i,
    counterpartyGroup: 2,
  },
  {
    type: "deposit",
    regex:
      /Confirmed\.\s*Ksh\s*([\d,]+(?:\.\d{2})?)\s*deposited to your account\s*on\s*(\d{1,2}\/\d{1,2}\/\d{4}\s*\d{1,2}:\d{2}\s*[AP]M)?/i,
    fixedCounterparty: "Account Deposit",
    dateGroup: 2,
  },
];

function parseSms(message: unknown): { success: true; data: ParsedSms } | {
  success: false;
  error: string;
} {
  if (typeof message !== "string" || !message.trim()) {
    return { success: false, error: "Invalid message input" };
  }

  const trimmed = message.trim();
  for (const pattern of messagePatterns) {
    const match = trimmed.match(pattern.regex);
    if (!match) continue;

    try {
      const amount = Number.parseFloat(match[1].replace(/,/g, ""));
      const counterparty = pattern.fixedCounterparty ??
        match[pattern.counterpartyGroup!].trim();
      const parsedDate = pattern.dateGroup && match[pattern.dateGroup]
        ? new Date(match[pattern.dateGroup])
        : new Date();

      if (!Number.isFinite(amount) || !Number.isFinite(parsedDate.getTime())) {
        return {
          success: false,
          error: "Failed to extract data from matched pattern",
        };
      }

      return {
        success: true,
        data: {
          type: pattern.type,
          amount,
          counterparty,
          transaction_date: parsedDate.toISOString(),
          raw_message: trimmed,
        },
      };
    } catch {
      return {
        success: false,
        error: "Failed to extract data from matched pattern",
      };
    }
  }

  return { success: false, error: "Unrecognized M-Pesa message format" };
}

function getCategory(
  counterparty: string,
  defaults: { keyword: string; category: string }[],
  overrides: { keyword: string; category: string }[],
) {
  const normalized = counterparty.toUpperCase().trim();
  const override = overrides.find((item) => item.keyword === normalized);
  if (override) return override.category;

  const matchingDefault = defaults
    .filter((item) => normalized.includes(item.keyword))
    .sort((a, b) => b.keyword.length - a.keyword.length)[0];
  return matchingDefault?.category ?? "Uncategorized";
}

function validId(value: string) {
  return /^[1-9]\d*$/.test(value);
}

function validDate(value: string | null) {
  return value === null ||
    (value.trim().length > 0 && !Number.isNaN(Date.parse(value)));
}

async function readJson(
  request: Request,
): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await request.json();
    return body !== null && typeof body === "object" && !Array.isArray(body)
      ? body as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

export async function handleTransactionsRequest(
  request: Request,
  path: string,
  serviceClient: any,
  profile: { id: number | string } | null,
): Promise<Response | null> {
  const normalizedPath = path === "/transactions/"
    ? "/transactions"
    : path.replace(/\/+$/, "");
  if (
    normalizedPath !== "/transactions" &&
    !normalizedPath.startsWith("/transactions/")
  ) return null;

  if (!profile || profile.id === undefined || profile.id === null) {
    return errorResponse("Authentication required.", 401);
  }

  const route = normalizedPath.slice("/transactions".length) || "/";
  const method = request.method.toUpperCase();
  const userId = profile.id;

  if (route === "/" && method === "GET") {
    const { data, error } = await serviceClient
      .from("transactions")
      .select("*")
      .eq("user_id", userId)
      .order("transaction_date", { ascending: false });
    if (error) return errorResponse("Failed to fetch transactions", 500);
    return json({ transactions: data ?? [] });
  }

  if (route === "/filter" && method === "GET") {
    const params = new URL(request.url).searchParams;
    const startDate = params.get("startDate");
    const endDate = params.get("endDate");
    const category = params.get("category");
    const type = params.get("type");
    if (!validDate(startDate) || !validDate(endDate)) {
      return errorResponse("Invalid date filter", 400);
    }
    let query = serviceClient
      .from("transactions")
      .select("*")
      .eq("user_id", userId);
    if (startDate) query = query.gte("transaction_date", startDate);
    if (endDate) query = query.lte("transaction_date", endDate);
    if (category) query = query.eq("category", category);
    if (type) query = query.eq("type", type);
    const { data, error } = await query.order("transaction_date", {
      ascending: false,
    });
    if (error) {
      return errorResponse("Failed to fetch filtered transactions", 500);
    }
    return json({ transactions: data ?? [] });
  }

  if (route === "/parse" && method === "POST") {
    const body = await readJson(request);
    if (!body || typeof body.message !== "string" || !body.message.trim()) {
      return errorResponse("SMS message is required", 400);
    }
    const result = parseSms(body.message);
    if (!result.success) return errorResponse(result.error, 400);

    const [
      { data: defaults, error: defaultsError },
      { data: overrides, error: overridesError },
    ] = await Promise.all([
      serviceClient.from("categories").select("keyword, category"),
      serviceClient
        .from("user_category_overrides")
        .select("keyword, category")
        .eq("user_id", userId),
    ]);
    if (defaultsError || overridesError) {
      return errorResponse("Failed to parse SMS", 500);
    }
    const category = getCategory(
      result.data.counterparty,
      defaults ?? [],
      overrides ?? [],
    );
    const { data, error } = await serviceClient
      .from("transactions")
      .insert({
        user_id: userId,
        ...result.data,
        category,
      })
      .select("id")
      .single();
    if (error || !data) return errorResponse("Failed to parse SMS", 500);

    return json({
      success: true,
      transaction: {
        id: data.id,
        success: true,
        ...result.data,
        category,
      },
    }, 201);
  }

  if (route === "/parse-bulk" && method === "POST") {
    const body = await readJson(request);
    if (!body || !Array.isArray(body.messages)) {
      return errorResponse("Messages array is required", 400);
    }

    const results: ParsedSms[] = [];
    const errors: { index: number; message: string; error: string }[] = [];
    body.messages.forEach((message, index) => {
      const result = parseSms(message);
      if (result.success) {
        results.push(result.data);
      } else {
        const preview = typeof message === "string"
          ? message.substring(0, 50)
          : String(message).substring(0, 50);
        errors.push({ index, message: `${preview}...`, error: result.error });
      }
    });

    if (results.length > 0) {
      const [
        { data: defaults, error: defaultsError },
        { data: overrides, error: overridesError },
      ] = await Promise.all([
        serviceClient.from("categories").select("keyword, category"),
        serviceClient
          .from("user_category_overrides")
          .select("keyword, category")
          .eq("user_id", userId),
      ]);
      if (defaultsError || overridesError) {
        return errorResponse("Failed to bulk parse messages", 500);
      }
      const rows = results.map((result) => ({
        user_id: userId,
        ...result,
        category: getCategory(
          result.counterparty,
          defaults ?? [],
          overrides ?? [],
        ),
      }));
      const { error } = await serviceClient.from("transactions").insert(rows);
      if (error) return errorResponse("Failed to bulk parse messages", 500);
    }

    return json({
      success: true,
      total: body.messages.length,
      parsed: results.length,
      failed: errors.length,
      ...(errors.length > 0 ? { errors } : {}),
    });
  }

  if (route === "/summary" && method === "GET") {
    const params = new URL(request.url).searchParams;
    const period = params.get("period") ?? "month";
    const now = new Date();
    const startDate = new Date(now);
    if (period === "week") {
      startDate.setDate(now.getDate() - 7);
    } else if (period === "quarter") {
      startDate.setMonth(now.getMonth() - 3);
    } else {
      startDate.setMonth(now.getMonth() - 1);
    }

    const { data, error } = await serviceClient
      .from("transactions")
      .select("type, amount, category, transaction_date")
      .eq("user_id", userId)
      .gte("transaction_date", startDate.toISOString());
    if (error) return errorResponse("Failed to get summary", 500);

    let totalIncome = 0;
    let totalExpenses = 0;
    const categoryTotals = new Map<
      string | null,
      { count: number; total: number }
    >();
    for (const transaction of data ?? []) {
      const amount = Number(transaction.amount) || 0;
      if (["received", "deposit"].includes(transaction.type)) {
        totalIncome += amount;
      } else if (
        ["sent", "airtime", "till", "withdraw"].includes(transaction.type)
      ) {
        totalExpenses += amount;
      }

      if (!["received", "deposit"].includes(transaction.type)) {
        const category = transaction.category ?? null;
        const value = categoryTotals.get(category) ?? { count: 0, total: 0 };
        value.count += 1;
        value.total += amount;
        categoryTotals.set(category, value);
      }
    }
    const categories = Array.from(categoryTotals, ([category, values]) => ({
      category,
      ...values,
    })).sort((a, b) => b.total - a.total);

    return json({
      period,
      startDate: startDate.toISOString(),
      endDate: now.toISOString(),
      summary: {
        total_income: totalIncome,
        total_expenses: totalExpenses,
        balance: totalIncome - totalExpenses,
        total_transactions: (data ?? []).length,
      },
      categories,
    });
  }

  const categoryMatch = route.match(/^\/([^/]+)\/category$/);
  if (categoryMatch && method === "PUT") {
    let id: string;
    try {
      id = decodeURIComponent(categoryMatch[1]);
    } catch {
      return errorResponse("Invalid transaction ID", 400);
    }
    if (!validId(id)) return errorResponse("Invalid transaction ID", 400);
    const body = await readJson(request);
    if (!body || typeof body.category !== "string" || !body.category.trim()) {
      return errorResponse("Category is required", 400);
    }
    const { data, error } = await serviceClient
      .from("transactions")
      .update({ category: body.category })
      .eq("id", id)
      .eq("user_id", userId)
      .select("id")
      .maybeSingle();
    if (error) return errorResponse("Failed to update category", 500);
    if (!data) return errorResponse("Transaction not found", 404);
    return json({ success: true, category: body.category });
  }

  const idMatch = route.match(/^\/([^/]+)$/);
  if (idMatch && method === "DELETE") {
    let id: string;
    try {
      id = decodeURIComponent(idMatch[1]);
    } catch {
      return errorResponse("Invalid transaction ID", 400);
    }
    if (!validId(id)) return errorResponse("Invalid transaction ID", 400);
    const { data, error } = await serviceClient
      .from("transactions")
      .delete()
      .eq("id", id)
      .eq("user_id", userId)
      .select("id")
      .maybeSingle();
    if (error) return errorResponse("Failed to delete transaction", 500);
    if (!data) return errorResponse("Transaction not found", 404);
    return json({ success: true });
  }

  const knownRoute = route === "/" || route === "/filter" ||
    route === "/parse" ||
    route === "/parse-bulk" || route === "/summary" ||
    /^\/[^/]+\/category$/.test(route) || /^\/[^/]+$/.test(route);
  if (!knownRoute) return errorResponse("Transaction endpoint not found", 404);
  return errorResponse("Method not allowed", 405);
}
