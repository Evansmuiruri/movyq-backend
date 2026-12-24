import { handleAdminRequest } from "./admin.ts";

function assertEquals(actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

async function responseBody(response: Response) {
  return await response.json();
}

Deno.test("admin routes require an authenticated admin profile", async () => {
  const response = await handleAdminRequest(
    new Request("https://example.test/admin/overview"),
    "/admin/overview",
    {} as any,
    {} as any,
    null,
    null,
  );
  assertEquals(response?.status, 401);
  assertEquals(await responseBody(response!), {
    error: "Admin sign-in required.",
  });
});

Deno.test("admin me only returns the public admin profile fields", async () => {
  const response = await handleAdminRequest(
    new Request("https://example.test/admin/me"),
    "/admin/me",
    {} as any,
    {} as any,
    { id: "auth-id" },
    {
      id: 7,
      name: "Admin",
      email: "admin@example.test",
      is_admin: 1,
      password_hash: "must-not-leak",
    } as any,
  );
  const body = await responseBody(response!);
  assertEquals(body, {
    admin: {
      id: 7,
      name: "Admin",
      email: "admin@example.test",
      is_admin: 1,
    },
  });
});

Deno.test("wrong-password and non-admin logins use the same public error", async () => {
  const serviceClient = {
    from(table: string) {
      if (table === "users") {
        return {
          select() {
            return {
              eq() {
                return {
                  maybeSingle: async () => ({
                    data: {
                      id: 7,
                      name: "User",
                      email: "user@example.test",
                      is_admin: 0,
                    },
                    error: null,
                  }),
                };
              },
            };
          },
        };
      }
      return { insert: async () => ({ error: null }) };
    },
  };
  const request = () =>
    new Request("https://example.test/admin/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "user@example.test", password: "secret" }),
    });

  const badCredentials = await handleAdminRequest(
    request(),
    "/admin/login",
    serviceClient as any,
    {
      auth: {
        signInWithPassword: async () => ({
          data: null,
          error: { message: "Invalid login credentials" },
        }),
      },
    } as any,
    null,
    null,
  );
  const nonAdmin = await handleAdminRequest(
    request(),
    "/admin/login",
    serviceClient as any,
    {
      auth: {
        signInWithPassword: async () => ({
          data: {
            user: { id: "auth-id" },
            session: { access_token: "session-token" },
          },
          error: null,
        }),
      },
    } as any,
    null,
    null,
  );

  assertEquals(badCredentials?.status, 401);
  assertEquals(nonAdmin?.status, 401);
  assertEquals(await responseBody(badCredentials!), {
    error: "Invalid credentials or no admin access.",
  });
  assertEquals(await responseBody(nonAdmin!), {
    error: "Invalid credentials or no admin access.",
  });
});

Deno.test("admin config rejects invalid values before issuing a write", async () => {
  const response = await handleAdminRequest(
    new Request("https://example.test/admin/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ update_message: "x".repeat(301) }),
    }),
    "/admin/config",
    {
      from() {
        throw new Error("Invalid config must not query or write the database");
      },
    } as any,
    {} as any,
    { id: "auth-id" },
    {
      id: 7,
      name: "Admin",
      email: "admin@example.test",
      is_admin: 1,
    },
  );
  assertEquals(response?.status, 400);
  assertEquals(await responseBody(response!), {
    error: "Invalid value for: update_message",
  });
});

Deno.test("non-admin paths are not claimed by the admin handler", async () => {
  const response = await handleAdminRequest(
    new Request("https://example.test/categories"),
    "/categories",
    {} as any,
    {} as any,
    null,
    null,
  );
  assertEquals(response, null);
});
