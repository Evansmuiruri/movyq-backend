import { createClient } from "npm:@supabase/supabase-js@2";
import { handleInsightsRequest } from "./insights.ts";

Deno.test("insights are scoped to the authenticated profile", async () => {
  const sentBodies: Record<string, unknown>[] = [];
  const client = createClient("https://example.supabase.co", "test-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async (_input, init) => {
        sentBodies.push(JSON.parse(String(init?.body)));
        return new Response(
          JSON.stringify({
            summary: {
              total_income: 1200,
              total_expenses: 300,
              total_transactions: 4,
            },
            categories: [{ category: "Food", count: 2, total: 250 }],
            anomalies: [],
          }),
          { headers: { "Content-Type": "application/json" } },
        );
      },
    },
  });

  const response = await handleInsightsRequest(
    new Request("https://example.test/insights?period=week"),
    "/insights",
    client,
    { id: 42 },
  );
  const result = await response?.json();

  if (response?.status !== 200) throw new Error("Expected insights response.");
  if (sentBodies[0]?.p_user_id !== 42) {
    throw new Error("Expected the authenticated profile ID in the RPC call.");
  }
  if (result?.summary?.balance !== 900 || result?.using_ai !== false) {
    throw new Error("Expected the deterministic insights fallback.");
  }
  if (!result?.insights?.some((text: string) => text.includes("Food"))) {
    throw new Error("Expected a top-category insight.");
  }
});

Deno.test("insights reject unauthenticated requests", async () => {
  const response = await handleInsightsRequest(
    new Request("https://example.test/insights"),
    "/insights",
    createClient("https://example.supabase.co", "test-key"),
    null,
  );
  if (response?.status !== 401) {
    throw new Error("Expected an authentication error.");
  }
});
