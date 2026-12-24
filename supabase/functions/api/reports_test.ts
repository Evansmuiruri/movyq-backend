import { handleReportsRequest } from "./reports.ts";

async function body(response: Response) {
  return await response.json();
}

Deno.test("report routes require authentication", async () => {
  const response = await handleReportsRequest(
    new Request("https://example.test/reports/reports"),
    "/reports/reports",
    {} as any,
    null,
  );
  if (response?.status !== 401) throw new Error("Expected 401");
  if ((await body(response)).error !== "Authentication required.") {
    throw new Error("Unexpected authentication error");
  }
});

Deno.test("profit-loss rejects invalid modules", async () => {
  const response = await handleReportsRequest(
    new Request("https://example.test/reports/profit-loss", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ module: "invalid", id: 1 }),
    }),
    "/reports/profit-loss",
    {} as any,
    { id: 7 },
  );
  if (response?.status !== 400) throw new Error("Expected 400");
  if ((await body(response)).error !== "Invalid module") {
    throw new Error("Unexpected validation error");
  }
});

Deno.test("report listing is scoped to the profile", async () => {
  const client = {
    from(table: string) {
      if (table !== "generated_reports") throw new Error("Unexpected table");
      const chain: any = {
        select() {
          return chain;
        },
        eq(column: string, value: unknown) {
          if (column !== "user_id" || value !== 7) {
            throw new Error("Missing owner scope");
          }
          return chain;
        },
        order() {
          return chain;
        },
        then(resolve: (value: any) => unknown) {
          return Promise.resolve({ data: [], error: null }).then(resolve);
        },
      };
      return chain;
    },
  };
  const response = await handleReportsRequest(
    new Request("https://example.test/reports/reports"),
    "/reports/reports",
    client as any,
    { id: 7 },
  );
  if (response?.status !== 200) throw new Error("Expected 200");
  if (
    JSON.stringify(await body(response)) !== JSON.stringify({ reports: [] })
  ) {
    throw new Error("Unexpected report list");
  }
});
