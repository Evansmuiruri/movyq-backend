import type { SupabaseClient } from "npm:@supabase/supabase-js@2";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });

const EXPENSE_TYPES = new Set([
  "expense",
  "sent",
  "airtime",
  "till",
  "withdraw",
]);
const cutoffDate = () => new Date(Date.now() - 30 * 86400000).toISOString();

type SpendingRows = {
  rows: Record<string, unknown>[];
  dateField: string;
  typeField: string;
  categoryField: string;
  amountField: string;
};

async function loadSpendingRows(
  client: SupabaseClient,
  userId: number,
  module: string,
): Promise<SpendingRows> {
  if (module === "business") {
    const { data: businesses, error: businessError } = await client
      .from("businesses").select("id").eq("user_id", userId);
    if (businessError) throw businessError;
    const ids = (businesses || []).map((row) => row.id);
    if (!ids.length) {
      return {
        rows: [],
        dateField: "transaction_date",
        typeField: "type",
        categoryField: "category",
        amountField: "amount",
      };
    }
    const { data, error } = await client.from("business_transactions")
      .select("transaction_date, type, category, amount")
      .in("business_id", ids).gte("transaction_date", cutoffDate());
    if (error) throw error;
    return {
      rows: data || [],
      dateField: "transaction_date",
      typeField: "type",
      categoryField: "category",
      amountField: "amount",
    };
  }

  if (module === "agriculture") {
    const { data: farms, error: farmError } = await client.from("farms")
      .select("id").eq("user_id", userId);
    if (farmError) throw farmError;
    const farmIds = (farms || []).map((row) => row.id);
    if (!farmIds.length) {
      return {
        rows: [],
        dateField: "purchase_date",
        typeField: "input_type",
        categoryField: "input_type",
        amountField: "total_cost",
      };
    }
    const { data: seasons, error: seasonError } = await client.from(
      "farm_seasons",
    )
      .select("id").in("farm_id", farmIds);
    if (seasonError) throw seasonError;
    const seasonIds = (seasons || []).map((row) => row.id);
    if (!seasonIds.length) {
      return {
        rows: [],
        dateField: "purchase_date",
        typeField: "input_type",
        categoryField: "input_type",
        amountField: "total_cost",
      };
    }
    const { data, error } = await client.from("farm_inputs")
      .select("purchase_date, input_type, total_cost")
      .in("season_id", seasonIds).gte("purchase_date", cutoffDate());
    if (error) throw error;
    return {
      rows: data || [],
      dateField: "purchase_date",
      typeField: "input_type",
      categoryField: "input_type",
      amountField: "total_cost",
    };
  }

  if (module === "dairy") {
    const { data: animals, error: animalError } = await client.from("animals")
      .select("id").eq("user_id", userId);
    if (animalError) throw animalError;
    const animalIds = (animals || []).map((row) => row.id);
    if (!animalIds.length) {
      return {
        rows: [],
        dateField: "purchase_date",
        typeField: "feed_type",
        categoryField: "feed_type",
        amountField: "total_cost",
      };
    }
    const { data, error } = await client.from("feed_costs")
      .select("purchase_date, feed_type, total_cost")
      .in("animal_id", animalIds).gte("purchase_date", cutoffDate());
    if (error) throw error;
    return {
      rows: data || [],
      dateField: "purchase_date",
      typeField: "feed_type",
      categoryField: "feed_type",
      amountField: "total_cost",
    };
  }

  const { data, error } = await client.from("transactions")
    .select("transaction_date, type, category, amount")
    .eq("user_id", userId).gte("transaction_date", cutoffDate());
  if (error) throw error;
  return {
    rows: data || [],
    dateField: "transaction_date",
    typeField: "type",
    categoryField: "category",
    amountField: "amount",
  };
}

function numeric(value: unknown) {
  const result = Number(value);
  return Number.isFinite(result) ? result : 0;
}

export async function handleAnalyticsRequest(
  request: Request,
  path: string,
  client: SupabaseClient,
  profile: { id: number } | null,
): Promise<Response | null> {
  if (!path.startsWith("/analytics/")) return null;
  if (!profile) return json({ error: "Authentication required." }, 401);

  if (path === "/analytics/spending-trends" && request.method === "GET") {
    const url = new URL(request.url);
    const module = url.searchParams.get("module") || "personal";
    if (!["personal", "business", "agriculture", "dairy"].includes(module)) {
      return json({ error: "Invalid spending module." }, 400);
    }
    try {
      const source = await loadSpendingRows(client, profile.id, module);
      const byDay = new Map<
        string,
        { total: number; count: number; values: Set<string> }
      >();
      const byCategory = new Map<string, { total: number; count: number }>();
      for (const row of source.rows) {
        const type = String(row[source.typeField] || "");
        const date = String(row[source.dateField] || "").slice(0, 10);
        if (!date) continue;
        const isExpense = ["agriculture", "dairy"].includes(module) ||
          EXPENSE_TYPES.has(type);
        const amount = isExpense ? numeric(row[source.amountField]) : 0;
        const day = byDay.get(date) ||
          { total: 0, count: 0, values: new Set<string>() };
        day.total += amount;
        day.count += 1;
        const category = String(row[source.categoryField] || "Uncategorized");
        day.values.add(
          module === "personal" || module === "business" ? category : type,
        );
        byDay.set(date, day);
        if (isExpense) {
          const group = byCategory.get(category) || { total: 0, count: 0 };
          group.total += amount;
          group.count += 1;
          byCategory.set(category, group);
        }
      }

      const dailyData = [...byDay.entries()].sort(([a], [b]) =>
        a.localeCompare(b)
      ).map(([date, row]) => ({
        date,
        total: row.total,
        count: row.count,
        ...(module === "personal" || module === "business"
          ? { categories: [...row.values].join(",") }
          : { types: [...row.values].join(",") }),
      }));
      const daily = dailyData.map((day, index) => {
        const window = dailyData.slice(Math.max(0, index - 6), index + 1);
        const average = window.reduce((sum, item) => sum + item.total, 0) /
          window.length;
        const previous = index ? dailyData[index - 1].total : 0;
        return {
          ...day,
          rolling_avg: average,
          trend: index ? (day.total - previous) / (previous || 1) * 100 : 0,
        };
      });
      const categories = [...byCategory.entries()]
        .map(([category, row]) => ({ category, ...row }))
        .sort((a, b) => b.total - a.total);
      const totalSpent = daily.reduce((sum, day) => sum + day.total, 0);
      const lastSeven = daily.slice(-7);
      const forecast = daily.length >= 7
        ? Array.from({ length: 7 }, (_, i) => ({
          day: `Day +${i + 1}`,
          predicted: Math.max(
            0,
            lastSeven.reduce((sum, day) => sum + day.total, 0) / 7 +
              ((lastSeven[6].total - lastSeven[0].total) / 7) * (i + 1),
          ),
        }))
        : [];
      return json({
        module,
        period: "30_days",
        summary: {
          total_spent: totalSpent,
          average_daily: daily.length ? totalSpent / daily.length : 0,
          max_daily: Math.max(...daily.map((day) => day.total), 0),
          days: daily.length,
          categories: categories.length,
        },
        daily,
        categories,
        forecast,
      });
    } catch (error) {
      console.error("Spending trends query failed:", error);
      return json({ error: "Failed to get spending trends." }, 500);
    }
  }

  if (path === "/analytics/simulate" && request.method === "POST") {
    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return json({ error: "Request body must be valid JSON." }, 400);
    }
    const currentSpend = numeric(body.current_spend);
    const targetSavings = numeric(body.target_savings);
    const category = String(body.category_to_reduce || "").trim();
    const reductionPercent = numeric(body.reduction_percent);
    if (
      !category || body.current_spend === undefined ||
      body.target_savings === undefined
    ) {
      return json({
        error:
          "current_spend, target_savings, and category_to_reduce are required",
      }, 400);
    }
    if (
      currentSpend < 0 || targetSavings < 0 || reductionPercent < 0 ||
      reductionPercent > 100
    ) {
      return json({
        error:
          "Spend and savings must be non-negative; reduction_percent must be from 0 to 100.",
      }, 400);
    }
    try {
      const { data, error } = await client.from("transactions").select("amount")
        .eq("user_id", profile.id).eq("category", category)
        .in("type", [...EXPENSE_TYPES]).gte("transaction_date", cutoffDate());
      if (error) throw error;
      const currentCategorySpend = (data || []).reduce(
        (sum, row) => sum + numeric(row.amount),
        0,
      );
      const reductionAmount = currentCategorySpend * reductionPercent / 100;
      const projectedCategorySpend = currentCategorySpend - reductionAmount;
      const projectedTotalSpend = currentSpend - reductionAmount;
      const monthlySavings = reductionAmount;
      const scenarios = [
        {
          name: "Conservative",
          reduction: Math.min(5, reductionPercent),
          savings: currentCategorySpend * 0.05,
        },
        {
          name: "Moderate",
          reduction: Math.min(10, reductionPercent),
          savings: currentCategorySpend * 0.10,
        },
        {
          name: "Aggressive",
          reduction: Math.min(20, reductionPercent),
          savings: currentCategorySpend * 0.20,
        },
      ];
      const recommendations = monthlySavings >= targetSavings
        ? ["Great news! Your projected savings meet your target."]
        : [
          `You need to save an additional KSh ${
            (targetSavings - monthlySavings).toFixed(2)
          } per month to meet your target.`,
          "Consider reducing spending in other categories or increasing the reduction percentage.",
        ];
      if (projectedTotalSpend < currentSpend * 0.8) {
        recommendations.push(
          "Your projected spending is significantly lower than current. Review if this is realistic.",
        );
      }
      if (monthlySavings > 0) {
        recommendations.push(
          `Monthly savings of KSh ${
            monthlySavings.toFixed(2)
          } can be invested or saved for future goals.`,
        );
      }
      return json({
        simulation: {
          current_spend: currentSpend,
          target_savings: targetSavings,
          category_to_reduce: category,
          current_category_spend: currentCategorySpend,
          reduction_percent: reductionPercent,
          projected_category_spend: projectedCategorySpend,
          projected_total_spend: projectedTotalSpend,
          monthly_savings: monthlySavings,
          annual_savings: monthlySavings * 12,
          target_achieved: monthlySavings >= targetSavings,
          months_to_target: targetSavings > 0
            ? Math.ceil(targetSavings / (monthlySavings || 1))
            : 0,
        },
        scenarios,
        recommendations,
      });
    } catch (error) {
      console.error("Spending simulation query failed:", error);
      return json({ error: "Failed to run spending simulation." }, 500);
    }
  }

  return null;
}
