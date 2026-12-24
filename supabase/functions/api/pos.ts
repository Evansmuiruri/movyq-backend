type Json = Record<string, unknown>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Content-Type": "application/json",
    },
  });

const id = (value: string | undefined) =>
  value && /^\d+$/.test(value) ? Number(value) : null;
const num = (value: unknown, fallback = 0) =>
  value === undefined || value === null || value === "" ||
    !Number.isFinite(Number(value))
    ? fallback
    : Number(value);
const round2 = (value: number) => Math.round((Number(value) || 0) * 100) / 100;

async function body(request: Request): Promise<Json> {
  try {
    return await request.json() as Json;
  } catch {
    return {};
  }
}

async function ownedBusiness(
  serviceClient: any,
  profileId: number,
  businessId: number,
) {
  const { data, error } = await serviceClient.from("businesses").select("*").eq(
    "id",
    businessId,
  ).maybeSingle();
  if (error) throw error;
  if (!data) {
    return { status: 404 as const, body: { error: "Business not found" } };
  }
  if (Number(data.user_id) !== profileId) {
    return { status: 403 as const, body: { error: "Access denied" } };
  }
  return { status: 200 as const, data };
}

async function ownedRow(
  serviceClient: any,
  table: string,
  rowId: number | null,
  businessId: number,
  label: string,
) {
  if (!rowId) {
    return { status: 404 as const, body: { error: `${label} not found` } };
  }
  const { data, error } = await serviceClient.from(table).select("*").eq(
    "id",
    rowId,
  ).eq("business_id", businessId).maybeSingle();
  if (error) {
    return {
      status: 500 as const,
      body: { error: `Failed to load ${label.toLowerCase()}` },
    };
  }
  if (!data) {
    return { status: 404 as const, body: { error: `${label} not found` } };
  }
  return { status: 200 as const, data };
}

function rpcError(error: any) {
  return json({
    error: error?.message || "The POS operation could not be completed.",
  }, 400);
}

function staffPrincipal(
  request: Request,
): { ownerId: number; staffId: number } | null {
  const authorization = request.headers.get("Authorization") || "";
  const token = authorization.startsWith("Bearer ")
    ? authorization.slice(7)
    : "";
  if (!token) return null;
  try {
    const payload = token.split(".")[1];
    if (!payload) return null;
    const padded = payload.replace(/-/g, "+").replace(/_/g, "/");
    const decoded = atob(padded + "=".repeat((4 - padded.length % 4) % 4));
    const claims = JSON.parse(decoded);
    const metadata = claims?.app_metadata;
    const ownerId = Number(metadata?.staff_owner_id);
    const staffId = Number(metadata?.staff_account_id);
    if (
      metadata?.staff !== true || !Number.isSafeInteger(ownerId) ||
      !Number.isSafeInteger(staffId) || ownerId <= 0 || staffId <= 0
    ) {
      return null;
    }
    return { ownerId, staffId };
  } catch {
    return null;
  }
}

export async function handlePosRequest(
  request: Request,
  path: string,
  serviceClient: any,
  profile: any,
): Promise<Response | null> {
  if (!/^\/business(?:\/|$)/.test(path)) return null;
  const staff = staffPrincipal(request);
  if (!profile && !staff) {
    return json({ error: "Authentication required." }, 401);
  }

  const profileId = staff ? staff.ownerId : Number(profile.id);
  const [businessPart, businessIdText, resource, resourceId, action] = path
    .split("?")[0].split("/").filter(Boolean);
  if (businessPart !== "business") return null;
  const businessId = id(businessIdText);
  if (!businessId) return null;
  const owned = await ownedBusiness(serviceClient, profileId, businessId);
  if (owned.status !== 200) return json(owned.body, owned.status);

  // BRANCHES
  if (resource === "branches") {
    if (!resourceId && request.method === "GET") {
      const { data, error } = await serviceClient.from("branches").select("*")
        .eq("business_id", businessId).order("is_main", { ascending: false })
        .order("name");
      if (error) return json({ error: "Failed to fetch branches" }, 500);
      return json({ branches: data || [] });
    }
    if (!resourceId && request.method === "POST") {
      const b = await body(request);
      if (!b.name || !String(b.name).trim()) {
        return json({ error: "Branch name is required" }, 400);
      }
      const r = await serviceClient.from("branches").insert({
        business_id: businessId,
        name: String(b.name).trim(),
        location: b.location ?? null,
        phone: b.phone ?? null,
      }).select("*").single();
      if (r.error) return json({ error: "Failed to create branch" }, 500);
      return json({ success: true, branch: r.data }, 201);
    }
    if (resourceId && ["PUT", "DELETE"].includes(request.method)) {
      const br = await ownedRow(
        serviceClient,
        "branches",
        id(resourceId),
        businessId,
        "Branch",
      );
      if (br.status !== 200) return json(br.body, br.status);
      if (request.method === "PUT") {
        const b = await body(request);
        if (Number(br.data.is_main) === 1 && b.is_active === 0) {
          return json({ error: "The main branch cannot be deactivated" }, 400);
        }
        const u: Json = {};
        for (const key of ["name", "location", "phone", "is_active"]) {
          if (b[key] !== undefined) u[key] = b[key];
        }
        const r = await serviceClient.from("branches").update(u).eq(
          "id",
          br.data.id,
        ).eq("business_id", businessId).select("*").single();
        if (r.error) return json({ error: "Failed to update branch" }, 500);
        return json({ success: true, branch: r.data });
      }
      if (Number(br.data.is_main) === 1) {
        return json({ error: "The main branch cannot be deleted" }, 400);
      }
      const sales = await serviceClient.from("sales").select("id").eq(
        "branch_id",
        br.data.id,
      ).limit(1);
      const purchases = await serviceClient.from("purchases").select("id").eq(
        "branch_id",
        br.data.id,
      ).limit(1);
      if ((sales.data?.length || 0) + (purchases.data?.length || 0) > 0) {
        await serviceClient.from("branches").update({ is_active: 0 }).eq(
          "id",
          br.data.id,
        ).eq("business_id", businessId);
        return json({
          success: true,
          deactivated: true,
          message:
            "Branch has history, so it was deactivated instead of deleted",
        });
      }
      const r = await serviceClient.from("branches").delete().eq(
        "id",
        br.data.id,
      ).eq("business_id", businessId);
      if (r.error) return json({ error: "Failed to delete branch" }, 500);
      return json({ success: true });
    }
  }

  // PRODUCTS
  if (resource === "products") {
    if (!resourceId && request.method === "GET") {
      const u = new URL(request.url);
      let q = serviceClient.from("products").select("*").eq(
        "business_id",
        businessId,
      );
      if (!u.searchParams.has("include_inactive")) q = q.eq("is_active", 1);
      const search = u.searchParams.get("search");
      if (search) {
        q = q.or(
          `name.ilike.%${search}%,sku.ilike.%${search}%,barcode.ilike.%${search}%,category.ilike.%${search}%`,
        );
      }
      const r = await q.order("name");
      if (r.error) return json({ error: "Failed to fetch products" }, 500);
      return json({ products: r.data || [] });
    }
    if (!resourceId && request.method === "POST") {
      const b = await body(request);
      if (!b.name || !String(b.name).trim()) {
        return json({ error: "Product name is required" }, 400);
      }
      if (num(b.selling_price, -1) < 0) {
        return json({ error: "Selling price is required" }, 400);
      }
      if (b.opening_stock !== undefined && num(b.opening_stock) > 0) {
        const r = await serviceClient.rpc("pos_create_product", {
          p_profile_id: profileId,
          p_business_id: businessId,
          p_payload: b,
        });
        if (r.error) return rpcError(r.error);
        const productId = r.data?.product_id;
        if (!productId) return json({ error: "Failed to create product" }, 500);
        const product = await serviceClient.from("products").select("*").eq(
          "id",
          productId,
        ).eq("business_id", businessId).single();
        if (product.error) {
          return json({ error: "Failed to create product" }, 500);
        }
        return json({ success: true, product: product.data }, 201);
      }
      if (b.sku) {
        const duplicate = await serviceClient.from("products").select("id").eq(
          "business_id",
          businessId,
        ).eq("sku", b.sku).limit(1);
        if (duplicate.data?.length) {
          return json({ error: "A product with this SKU already exists" }, 409);
        }
      }
      const r = await serviceClient.from("products").insert({
        business_id: businessId,
        name: String(b.name).trim(),
        sku: b.sku ?? null,
        barcode: b.barcode ?? null,
        category: b.category ?? null,
        unit: b.unit ?? "pcs",
        cost_price: num(b.cost_price),
        selling_price: num(b.selling_price),
        reorder_level: num(b.reorder_level),
        track_stock: b.track_stock === 0 || b.track_stock === false ? 0 : 1,
      }).select("*").single();
      if (r.error) return json({ error: "Failed to create product" }, 500);
      return json({ success: true, product: r.data }, 201);
    }
    if (resourceId && ["PUT", "DELETE"].includes(request.method)) {
      const pr = await ownedRow(
        serviceClient,
        "products",
        id(resourceId),
        businessId,
        "Product",
      );
      if (pr.status !== 200) return json(pr.body, pr.status);
      if (request.method === "PUT") {
        const b = await body(request);
        if (b.sku && b.sku !== pr.data.sku) {
          const duplicate = await serviceClient.from("products").select("id")
            .eq("business_id", businessId).eq("sku", b.sku).neq(
              "id",
              pr.data.id,
            ).limit(1);
          if (duplicate.data?.length) {
            return json(
              { error: "A product with this SKU already exists" },
              409,
            );
          }
        }
        const u: Json = { updated_at: new Date().toISOString() };
        for (
          const key of [
            "name",
            "sku",
            "barcode",
            "category",
            "unit",
            "cost_price",
            "selling_price",
            "reorder_level",
            "track_stock",
            "is_active",
          ]
        ) {
          if (b[key] !== undefined) {
            u[key] =
              ["cost_price", "selling_price", "reorder_level"].includes(key)
                ? num(b[key])
                : b[key];
          }
        }
        const r = await serviceClient.from("products").update(u).eq(
          "id",
          pr.data.id,
        ).eq("business_id", businessId).select("*").single();
        if (r.error) return json({ error: "Failed to update product" }, 500);
        return json({ success: true, product: r.data });
      }
      const used = await serviceClient.from("sale_items").select("id").eq(
        "product_id",
        pr.data.id,
      ).limit(1);
      if (used.data?.length) {
        await serviceClient.from("products").update({ is_active: 0 }).eq(
          "id",
          pr.data.id,
        ).eq("business_id", businessId);
        return json({
          success: true,
          deactivated: true,
          message:
            "Product has sales history, so it was hidden instead of deleted",
        });
      }
      const r = await serviceClient.from("products").delete().eq(
        "id",
        pr.data.id,
      ).eq("business_id", businessId);
      if (r.error) return json({ error: "Failed to delete product" }, 500);
      return json({ success: true });
    }
  }

  // STOCK operations
  if (resource === "stock") {
    if (resourceId === "adjust" && request.method === "POST") {
      const b = await body(request);
      const productId = id(String(b.product_id ?? ""));
      if (!productId) return json({ error: "Product not found" }, 404);
      let branchId = b.branch_id === undefined ? null : id(String(b.branch_id));
      if (!branchId) {
        const branch = await serviceClient.from("branches").select("id").eq(
          "business_id",
          businessId,
        ).eq("is_active", 1).order("is_main", { ascending: false }).order("id")
          .limit(1).maybeSingle();
        if (branch.error || !branch.data) {
          return json({ error: "This business has no active branch" }, 400);
        }
        branchId = Number(branch.data.id);
      }
      const r = await serviceClient.rpc("pos_adjust_stock", {
        p_profile_id: profileId,
        p_business_id: businessId,
        p_product_id: productId,
        p_branch_id: branchId,
        p_quantity: b.quantity === undefined ? null : Number(b.quantity),
        p_new_quantity: b.new_quantity === undefined
          ? null
          : Number(b.new_quantity),
        p_note: b.note ?? null,
      });
      if (r.error) return rpcError(r.error);
      return json(r.data);
    }
    if (resourceId === "transfer" && request.method === "POST") {
      const b = await body(request);
      const productId = id(String(b.product_id ?? ""));
      if (!productId) return json({ error: "Product not found" }, 404);
      const r = await serviceClient.rpc("pos_transfer_stock", {
        p_profile_id: profileId,
        p_business_id: businessId,
        p_product_id: productId,
        p_from_branch_id: id(String(b.from_branch_id ?? "")),
        p_to_branch_id: id(String(b.to_branch_id ?? "")),
        p_quantity: Number(b.quantity),
        p_note: b.note ?? null,
      });
      if (r.error) return rpcError(r.error);
      return json(r.data);
    }
    if (resourceId === "movements" && request.method === "GET") {
      const u = new URL(request.url);
      let q = serviceClient.from("stock_movements").select(
        "*, products(name), branches(name)",
      ).eq("business_id", businessId).order("id", { ascending: false }).limit(
        200,
      );
      if (u.searchParams.get("product_id")) {
        q = q.eq("product_id", Number(u.searchParams.get("product_id")));
      }
      if (u.searchParams.get("branch_id")) {
        q = q.eq("branch_id", Number(u.searchParams.get("branch_id")));
      }
      const r = await q;
      if (r.error) {
        return json({ error: "Failed to fetch stock movements" }, 500);
      }
      return json({ movements: r.data || [] });
    }
  }

  // CUSTOMERS
  if (resource === "customers") {
    if (!resourceId && request.method === "GET") {
      const u = new URL(request.url);
      const search = u.searchParams.get("search");
      let q = serviceClient.from("customers").select("*").eq(
        "business_id",
        businessId,
      ).eq("is_active", 1).order("name");
      if (search) q = q.or(`name.ilike.%${search}%,phone.ilike.%${search}%`);
      const r = await q;
      if (r.error) return json({ error: "Failed to fetch customers" }, 500);
      return json({ customers: r.data || [] });
    }
    if (!resourceId && request.method === "POST") {
      const b = await body(request);
      if (!b.name || !String(b.name).trim()) {
        return json({ error: "Customer name is required" }, 400);
      }
      const r = await serviceClient.from("customers").insert({
        business_id: businessId,
        name: String(b.name).trim(),
        phone: b.phone ?? null,
        email: b.email ?? null,
        address: b.address ?? null,
        credit_limit: num(b.credit_limit),
        notes: b.notes ?? null,
      }).select("*").single();
      if (r.error) return json({ error: "Failed to create customer" }, 500);
      return json({ success: true, customer: r.data }, 201);
    }
    if (resourceId && ["GET", "PUT", "DELETE"].includes(request.method)) {
      const cr = await ownedRow(
        serviceClient,
        "customers",
        id(resourceId),
        businessId,
        "Customer",
      );
      if (cr.status !== 200) return json(cr.body, cr.status);
      if (request.method === "GET") {
        const sales = await serviceClient.from("sales").select(
          "id,receipt_no,total,amount_paid,created_at",
        ).eq("customer_id", cr.data.id).order("id", { ascending: false }).limit(
          50,
        );
        const payments = await serviceClient.from("pos_payments").select("*")
          .eq("customer_id", cr.data.id).eq("kind", "customer_payment").order(
            "id",
            { ascending: false },
          ).limit(50);
        return json({
          customer: cr.data,
          sales: sales.data || [],
          payments: payments.data || [],
        });
      }
      if (request.method === "PUT") {
        const b = await body(request);
        const u: Json = {};
        for (
          const key of [
            "name",
            "phone",
            "email",
            "address",
            "credit_limit",
            "notes",
          ]
        ) {
          if (b[key] !== undefined) {
            u[key] = key === "credit_limit" ? num(b[key]) : b[key];
          }
        }
        const r = await serviceClient.from("customers").update(u).eq(
          "id",
          cr.data.id,
        ).eq("business_id", businessId).select("*").single();
        if (r.error) return json({ error: "Failed to update customer" }, 500);
        return json({ success: true, customer: r.data });
      }
      const open = await serviceClient.from("sales").select("total,amount_paid")
        .eq("customer_id", cr.data.id).eq("status", "completed");
      const owed = (open.data || []).reduce(
        (s: number, r: any) => s + Number(r.total) - Number(r.amount_paid),
        0,
      );
      if (owed > 0.009) {
        return json({
          error: `This customer still owes KSh ${
            round2(owed).toLocaleString()
          }. Settle the balance first.`,
        }, 400);
      }
      const used = await serviceClient.from("sales").select("id").eq(
        "customer_id",
        cr.data.id,
      ).limit(1);
      if (used.data?.length) {
        await serviceClient.from("customers").update({ is_active: 0 }).eq(
          "id",
          cr.data.id,
        ).eq("business_id", businessId);
        return json({ success: true, deactivated: true });
      }
      await serviceClient.from("customers").delete().eq("id", cr.data.id).eq(
        "business_id",
        businessId,
      );
      return json({ success: true });
    }
  }

  // SUPPLIERS
  if (resource === "suppliers") {
    if (!resourceId && request.method === "GET") {
      const r = await serviceClient.from("suppliers").select("*").eq(
        "business_id",
        businessId,
      ).eq("is_active", 1).order("name");
      if (r.error) return json({ error: "Failed to fetch suppliers" }, 500);
      return json({ suppliers: r.data || [] });
    }
    if (!resourceId && request.method === "POST") {
      const b = await body(request);
      if (!b.name || !String(b.name).trim()) {
        return json({ error: "Supplier name is required" }, 400);
      }
      const r = await serviceClient.from("suppliers").insert({
        business_id: businessId,
        name: String(b.name).trim(),
        phone: b.phone ?? null,
        email: b.email ?? null,
        address: b.address ?? null,
        notes: b.notes ?? null,
      }).select("*").single();
      if (r.error) return json({ error: "Failed to create supplier" }, 500);
      return json({ success: true, supplier: r.data }, 201);
    }
    if (resourceId && ["PUT", "DELETE"].includes(request.method)) {
      const sr = await ownedRow(
        serviceClient,
        "suppliers",
        id(resourceId),
        businessId,
        "Supplier",
      );
      if (sr.status !== 200) return json(sr.body, sr.status);
      if (request.method === "PUT") {
        const b = await body(request);
        const u: Json = {};
        for (const key of ["name", "phone", "email", "address", "notes"]) {
          if (b[key] !== undefined) u[key] = b[key];
        }
        const r = await serviceClient.from("suppliers").update(u).eq(
          "id",
          sr.data.id,
        ).eq("business_id", businessId).select("*").single();
        if (r.error) return json({ error: "Failed to update supplier" }, 500);
        return json({ success: true, supplier: r.data });
      }
      const open = await serviceClient.from("purchases").select(
        "total,amount_paid",
      ).eq("supplier_id", sr.data.id);
      const owed = (open.data || []).reduce(
        (s: number, r: any) => s + Number(r.total) - Number(r.amount_paid),
        0,
      );
      if (owed > 0.009) {
        return json({
          error: `You still owe this supplier KSh ${
            round2(owed).toLocaleString()
          }. Settle the balance first.`,
        }, 400);
      }
      const used = await serviceClient.from("purchases").select("id").eq(
        "supplier_id",
        sr.data.id,
      ).limit(1);
      if (used.data?.length) {
        await serviceClient.from("suppliers").update({ is_active: 0 }).eq(
          "id",
          sr.data.id,
        ).eq("business_id", businessId);
        return json({ success: true, deactivated: true });
      }
      await serviceClient.from("suppliers").delete().eq("id", sr.data.id).eq(
        "business_id",
        businessId,
      );
      return json({ success: true });
    }
  }

  // PURCHASES
  if (resource === "purchases") {
    if (request.method === "GET") {
      const u = new URL(request.url);
      let q = serviceClient.from("purchases").select(
        "*, suppliers(name), branches(name)",
      ).eq("business_id", businessId).order("id", { ascending: false }).limit(
        100,
      );
      if (u.searchParams.get("supplier_id")) {
        q = q.eq("supplier_id", Number(u.searchParams.get("supplier_id")));
      }
      const r = await q;
      if (r.error) return json({ error: "Failed to fetch purchases" }, 500);
      const purchases = [];
      for (const purchase of r.data || []) {
        const items = await serviceClient.from("purchase_items").select(
          "*, products(name)",
        ).eq("purchase_id", purchase.id);
        purchases.push({ ...purchase, items: items.data || [] });
      }
      return json({ purchases });
    }
    if (request.method === "POST") {
      const b = await body(request);
      const r = await serviceClient.rpc("pos_create_purchase", {
        p_profile_id: profileId,
        p_business_id: businessId,
        p_payload: b,
      });
      if (r.error) return rpcError(r.error);
      return json(r.data, 201);
    }
  }

  // EMPLOYEES
  if (resource === "employees") {
    if (!resourceId && request.method === "GET") {
      let q = serviceClient.from("employees").select("*, branches(name)").eq(
        "business_id",
        businessId,
      ).order("name");
      if (!new URL(request.url).searchParams.has("include_inactive")) {
        q = q.eq("is_active", 1);
      }
      const r = await q;
      if (r.error) return json({ error: "Failed to fetch employees" }, 500);
      return json({ employees: r.data || [] });
    }
    if (!resourceId && request.method === "POST") {
      const b = await body(request);
      if (!b.name || !String(b.name).trim()) {
        return json({ error: "Employee name is required" }, 400);
      }
      if (b.branch_id) {
        const br = await ownedRow(
          serviceClient,
          "branches",
          id(String(b.branch_id)),
          businessId,
          "Branch",
        );
        if (br.status !== 200) return json(br.body, br.status);
      }
      const r = await serviceClient.from("employees").insert({
        business_id: businessId,
        branch_id: b.branch_id || null,
        name: String(b.name).trim(),
        phone: b.phone ?? null,
        role: b.role ?? "cashier",
        pay_type: b.pay_type ?? "monthly",
        pay_amount: num(b.pay_amount),
        hired_date: b.hired_date ?? null,
        notes: b.notes ?? null,
      }).select("*").single();
      if (r.error) return json({ error: "Failed to create employee" }, 500);
      return json({ success: true, employee: r.data }, 201);
    }
    if (resourceId && ["PUT", "DELETE"].includes(request.method)) {
      const er = await ownedRow(
        serviceClient,
        "employees",
        id(resourceId),
        businessId,
        "Employee",
      );
      if (er.status !== 200) return json(er.body, er.status);
      if (request.method === "PUT") {
        const b = await body(request);
        if (b.branch_id) {
          const br = await ownedRow(
            serviceClient,
            "branches",
            id(String(b.branch_id)),
            businessId,
            "Branch",
          );
          if (br.status !== 200) return json(br.body, br.status);
        }
        const u: Json = {};
        for (
          const key of [
            "name",
            "phone",
            "role",
            "branch_id",
            "pay_type",
            "pay_amount",
            "hired_date",
            "is_active",
            "notes",
          ]
        ) {
          if (b[key] !== undefined) {
            u[key] = key === "pay_amount" ? num(b[key]) : b[key];
          }
        }
        const r = await serviceClient.from("employees").update(u).eq(
          "id",
          er.data.id,
        ).eq("business_id", businessId).select("*").single();
        if (r.error) return json({ error: "Failed to update employee" }, 500);
        return json({ success: true, employee: r.data });
      }
      const sales = await serviceClient.from("sales").select("id").eq(
        "employee_id",
        er.data.id,
      ).limit(1);
      const payments = await serviceClient.from("pos_payments").select("id").eq(
        "employee_id",
        er.data.id,
      ).limit(1);
      if ((sales.data?.length || 0) + (payments.data?.length || 0) > 0) {
        await serviceClient.from("employees").update({ is_active: 0 }).eq(
          "id",
          er.data.id,
        ).eq("business_id", businessId);
        return json({ success: true, deactivated: true });
      }
      await serviceClient.from("employees").delete().eq("id", er.data.id).eq(
        "business_id",
        businessId,
      );
      return json({ success: true });
    }
    if (resourceId && action === "pay" && request.method === "POST") {
      const b = await body(request);
      const r = await serviceClient.rpc("pos_pay_employee", {
        p_profile_id: profileId,
        p_business_id: businessId,
        p_employee_id: id(resourceId),
        p_amount: Number(b.amount),
        p_method: b.method ?? null,
        p_reference: b.reference ?? null,
        p_note: b.note ?? null,
      });
      if (r.error) return rpcError(r.error);
      return json(r.data, 201);
    }
  }

  // SALES
  if (resource === "sales") {
    if (!resourceId && request.method === "GET") {
      const u = new URL(request.url);
      let q = serviceClient.from("sales").select(
        "*, branches(name), customers(name), employees(name)",
      )
        .eq("business_id", businessId).order("id", { ascending: false }).limit(
          Math.min(num(u.searchParams.get("limit"), 50), 200),
        );
      for (
        const [param, column] of [
          ["branch_id", "branch_id"],
          ["customer_id", "customer_id"],
          ["employee_id", "employee_id"],
          ["status", "status"],
        ]
      ) {
        if (u.searchParams.get(param)) {
          q = q.eq(column, u.searchParams.get(param));
        }
      }
      if (u.searchParams.get("startDate")) {
        q = q.gte("created_at", `${u.searchParams.get("startDate")}T00:00:00Z`);
      }
      if (u.searchParams.get("endDate")) {
        q = q.lte("created_at", `${u.searchParams.get("endDate")}T23:59:59Z`);
      }
      const r = await q;
      if (r.error) return json({ error: "Failed to fetch sales" }, 500);
      return json({ sales: r.data || [] });
    }
    if (!resourceId && request.method === "POST") {
      const b = await body(request);
      const r = await serviceClient.rpc("pos_checkout", {
        p_profile_id: profileId,
        p_business_id: businessId,
        p_payload: b,
        p_staff_id: staff?.staffId ?? null,
      });
      if (r.error) return rpcError(r.error);
      const saleId = r.data?.sale_id;
      if (!saleId) return json({ error: "Failed to create sale" }, 500);
      const sale = await serviceClient.from("sales").select(
        "*, branches(name), customers(name), employees(name)",
      ).eq("id", saleId).eq("business_id", businessId).single();
      const items = await serviceClient.from("sale_items").select("*").eq(
        "sale_id",
        saleId,
      );
      if (sale.error) return json({ error: "Failed to load sale" }, 500);
      return json({
        success: true,
        sale: {
          ...sale.data,
          balance: round2(
            Number(sale.data.total) - Number(sale.data.amount_paid),
          ),
          items: items.data || [],
          change: r.data?.change || 0,
        },
      }, 201);
    }
    if (resourceId && action === "void" && request.method === "POST") {
      const b = await body(request);
      const r = await serviceClient.rpc("pos_void_sale", {
        p_profile_id: profileId,
        p_business_id: businessId,
        p_sale_id: id(resourceId),
        p_reason: b.reason ?? null,
      });
      if (r.error) return rpcError(r.error);
      const sale = await serviceClient.from("sales").select(
        "*, branches(name), customers(name), employees(name)",
      ).eq("id", id(resourceId)).eq("business_id", businessId).single();
      const items = await serviceClient.from("sale_items").select("*").eq(
        "sale_id",
        id(resourceId),
      );
      if (sale.error) return json({ error: "Failed to load voided sale" }, 500);
      return json({
        success: true,
        sale: {
          ...sale.data,
          balance: round2(
            Number(sale.data.total) - Number(sale.data.amount_paid),
          ),
          items: items.data || [],
        },
      });
    }
    if (resourceId && !action && request.method === "GET") {
      const sr = await ownedRow(
        serviceClient,
        "sales",
        id(resourceId),
        businessId,
        "Sale",
      );
      if (sr.status !== 200) return json(sr.body, sr.status);
      const items = await serviceClient.from("sale_items").select("*").eq(
        "sale_id",
        sr.data.id,
      );
      return json({
        sale: {
          ...sr.data,
          balance: round2(Number(sr.data.total) - Number(sr.data.amount_paid)),
          items: items.data || [],
        },
      });
    }
  }

  // PAYMENTS
  if (resource === "payments") {
    if (!resourceId && request.method === "GET") {
      const u = new URL(request.url);
      let q = serviceClient.from("pos_payments").select(
        "*, customers(name), suppliers(name), employees(name)",
      )
        .eq("business_id", businessId).order("id", { ascending: false }).limit(
          Math.min(num(u.searchParams.get("limit"), 100), 500),
        );
      for (
        const [param, column] of [["kind", "kind"], ["method", "method"], [
          "branch_id",
          "branch_id",
        ]]
      ) {
        if (u.searchParams.get(param)) {
          q = q.eq(column, u.searchParams.get(param));
        }
      }
      if (u.searchParams.get("startDate")) {
        q = q.gte("created_at", `${u.searchParams.get("startDate")}T00:00:00Z`);
      }
      if (u.searchParams.get("endDate")) {
        q = q.lte("created_at", `${u.searchParams.get("endDate")}T23:59:59Z`);
      }
      const r = await q;
      if (r.error) return json({ error: "Failed to fetch payments" }, 500);
      return json({ payments: r.data || [], totals: [] });
    }
    if (!resourceId && request.method === "POST") {
      const b = await body(request);
      const r = await serviceClient.rpc("pos_settle_payment", {
        p_profile_id: profileId,
        p_business_id: businessId,
        p_payload: b,
      });
      if (r.error) return rpcError(r.error);
      return json(r.data, 201);
    }
  }

  // REPORTS
  if (resource === "reports" && request.method === "GET") {
    const u = new URL(request.url);
    const period = u.searchParams.get("period") || "month";
    const start = u.searchParams.get("startDate") || null;
    const end = u.searchParams.get("endDate") || null;
    const branchId = u.searchParams.get("branch_id")
      ? id(u.searchParams.get("branch_id") || "")
      : null;
    const r = await serviceClient.rpc("pos_reports", {
      p_profile_id: profileId,
      p_business_id: businessId,
      p_period: period,
      p_start_date: start,
      p_end_date: end,
      p_branch_id: branchId,
    });
    if (r.error) return rpcError(r.error);
    return json(r.data);
  }

  return null;
}
