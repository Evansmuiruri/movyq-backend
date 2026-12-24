import { createClient } from "npm:@supabase/supabase-js@2";
import { handleAnalyticsRequest } from "./analytics.ts";

Deno.test("spending trends count all transactions but total only expenses", async () => {
  const today = new Date().toISOString().slice(0, 10);
  const client = createClient("https://example.supabase.co", "test-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async () =>
        new Response(
          JSON.stringify([
            {
              transaction_date: `${today}T08:00:00.000Z`,
              type: "expense",
              category: "Food",
              amount: 125,
            },
            {
              transaction_date: `${today}T09:00:00.000Z`,
              type: "received",
              category: "Salary",
              amount: 900,
            },
          ]),
          { headers: { "Content-Type": "application/json" } },
        ),
    },
  });

  const response = await handleAnalyticsRequest(
    new Request("https://example.test/analytics/spending-trends"),
    "/analytics/spending-trends",
    client,
    { id: 1 },
  );
  const result = await response?.json();
  const day = result?.daily?.[0];

  if (result?.summary?.total_spent !== 125) {
    throw new Error("Expected income to be excluded from spending totals.");
  }
  if (day?.count !== 2) {
    throw new Error("Expected daily counts to include income transactions.");
  }
  if (day?.categories !== "Food,Salary") {
    throw new Error("Expected daily categories from all transactions.");
  }
});
