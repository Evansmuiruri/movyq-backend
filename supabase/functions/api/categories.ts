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

export async function handleCategoriesRequest(
  request: Request,
  path: string,
  serviceClient: any,
  profile: { id: number | string } | null,
): Promise<Response | null> {
  const normalizedPath = path === "/categories/"
    ? "/categories"
    : path.replace(/\/+$/, "");
  if (
    normalizedPath !== "/categories" &&
    !normalizedPath.startsWith("/categories/")
  ) return null;

  if (!profile || profile.id === undefined || profile.id === null) {
    return errorResponse("Authentication required.", 401);
  }

  const route = normalizedPath.slice("/categories".length) || "/";
  const method = request.method.toUpperCase();

  if (route === "/" && method === "GET") {
    const { data, error } = await serviceClient
      .from("categories")
      .select("category");
    if (error) return errorResponse("Failed to get categories", 500);
    const categories: string[] = Array.from(
      new Set<string>(
        (data ?? []).map((item: { category: string }) => item.category),
      ),
    ).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    return json({ categories });
  }

  if (route === "/overrides" && method === "GET") {
    const { data, error } = await serviceClient
      .from("user_category_overrides")
      .select("keyword, category")
      .eq("user_id", profile.id);
    if (error) return errorResponse("Failed to get overrides", 500);
    return json({ overrides: data ?? [] });
  }

  if (route === "/override" && method === "POST") {
    const body = await readJson(request);
    if (
      !body || typeof body.keyword !== "string" || !body.keyword.trim() ||
      typeof body.category !== "string" || !body.category.trim()
    ) {
      return errorResponse("Keyword and category are required", 400);
    }

    const keyword = body.keyword.toUpperCase().trim();
    const category = body.category;
    const { error } = await serviceClient
      .from("user_category_overrides")
      .upsert(
        { user_id: profile.id, keyword, category },
        { onConflict: "user_id,keyword" },
      );
    if (error) return errorResponse("Failed to set override", 500);
    return json({ success: true, keyword, category });
  }

  const deleteMatch = route.match(/^\/override\/([^/]+)$/);
  if (deleteMatch && method === "DELETE") {
    let keyword: string;
    try {
      keyword = decodeURIComponent(deleteMatch[1]).toUpperCase().trim();
    } catch {
      return errorResponse("Keyword is required", 400);
    }
    if (!keyword) return errorResponse("Keyword is required", 400);

    const { error } = await serviceClient
      .from("user_category_overrides")
      .delete()
      .eq("user_id", profile.id)
      .eq("keyword", keyword);
    if (error) return errorResponse("Failed to delete override", 500);
    return json({ success: true });
  }

  const knownRoute = route === "/" || route === "/overrides" ||
    route === "/override" || /^\/override\/[^/]+$/.test(route);
  if (!knownRoute) return errorResponse("Category endpoint not found", 404);
  return errorResponse("Method not allowed", 405);
}
