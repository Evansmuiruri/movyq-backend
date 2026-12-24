-- Atomic POS operations for Edge Function RPC handlers.

CREATE OR REPLACE FUNCTION public.pos_adjust_stock(
    p_profile_id BIGINT,
    p_business_id BIGINT,
    p_product_id BIGINT,
    p_branch_id BIGINT,
    p_quantity DOUBLE PRECISION DEFAULT NULL,
    p_new_quantity DOUBLE PRECISION DEFAULT NULL,
    p_note TEXT DEFAULT NULL
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_owner BIGINT;
    v_product products%ROWTYPE;
    v_branch branches%ROWTYPE;
    v_current DOUBLE PRECISION;
    v_delta DOUBLE PRECISION;
BEGIN
    SELECT user_id INTO v_owner FROM businesses WHERE id = p_business_id;
    IF v_owner IS NULL OR v_owner <> p_profile_id THEN RAISE EXCEPTION 'Access denied'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(p_business_id::TEXT, 0));
    SELECT * INTO v_product FROM products WHERE id = p_product_id AND business_id = p_business_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
    SELECT * INTO v_branch FROM branches WHERE id = p_branch_id AND business_id = p_business_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Branch not found for this business'; END IF;
    SELECT COALESCE(quantity, 0) INTO v_current FROM stock_levels WHERE product_id = p_product_id AND branch_id = p_branch_id;
    IF NOT FOUND THEN v_current := 0; END IF;

    IF p_new_quantity IS NOT NULL THEN
        IF p_new_quantity < 0 THEN RAISE EXCEPTION 'Counted quantity cannot be negative'; END IF;
        v_delta := p_new_quantity - v_current;
    ELSE
        v_delta := COALESCE(p_quantity, 0);
    END IF;
    IF v_delta = 0 THEN RAISE EXCEPTION 'No change in stock to record'; END IF;
    IF v_current + v_delta < 0 THEN RAISE EXCEPTION 'Stock cannot go below zero (currently %)', v_current; END IF;

    INSERT INTO stock_levels(product_id, branch_id, quantity) VALUES (p_product_id, p_branch_id, v_delta)
    ON CONFLICT(product_id, branch_id) DO UPDATE SET quantity = stock_levels.quantity + EXCLUDED.quantity;
    INSERT INTO stock_movements(business_id, product_id, branch_id, type, quantity, unit_cost, note)
    VALUES (p_business_id, p_product_id, p_branch_id, 'adjustment', v_delta, v_product.cost_price,
            COALESCE(p_note, 'Manual adjustment'));
    RETURN json_build_object('success', true, 'stock', v_current + v_delta);
END;
$$;
REVOKE ALL ON FUNCTION public.pos_adjust_stock(BIGINT,BIGINT,BIGINT,BIGINT,DOUBLE PRECISION,DOUBLE PRECISION,TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pos_adjust_stock(BIGINT,BIGINT,BIGINT,BIGINT,DOUBLE PRECISION,DOUBLE PRECISION,TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.pos_transfer_stock(
    p_profile_id BIGINT,
    p_business_id BIGINT,
    p_product_id BIGINT,
    p_from_branch_id BIGINT,
    p_to_branch_id BIGINT,
    p_quantity DOUBLE PRECISION,
    p_note TEXT DEFAULT NULL
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_owner BIGINT;
    v_product products%ROWTYPE;
    v_from branches%ROWTYPE;
    v_to branches%ROWTYPE;
    v_available DOUBLE PRECISION;
BEGIN
    SELECT user_id INTO v_owner FROM businesses WHERE id = p_business_id;
    IF v_owner IS NULL OR v_owner <> p_profile_id THEN RAISE EXCEPTION 'Access denied'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(p_business_id::TEXT, 0));
    SELECT * INTO v_product FROM products WHERE id = p_product_id AND business_id = p_business_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
    SELECT * INTO v_from FROM branches WHERE id = p_from_branch_id AND business_id = p_business_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Branch not found for this business'; END IF;
    SELECT * INTO v_to FROM branches WHERE id = p_to_branch_id AND business_id = p_business_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Branch not found for this business'; END IF;
    IF p_from_branch_id = p_to_branch_id THEN RAISE EXCEPTION 'Choose two different branches'; END IF;
    IF p_quantity <= 0 THEN RAISE EXCEPTION 'Quantity must be greater than zero'; END IF;
    SELECT COALESCE(quantity, 0) INTO v_available FROM stock_levels WHERE product_id = p_product_id AND branch_id = p_from_branch_id;
    IF NOT FOUND THEN v_available := 0; END IF;
    IF v_available < p_quantity THEN RAISE EXCEPTION '% only has % in stock', v_from.name, v_available; END IF;

    INSERT INTO stock_levels(product_id, branch_id, quantity) VALUES (p_product_id, p_from_branch_id, -p_quantity)
    ON CONFLICT(product_id, branch_id) DO UPDATE SET quantity = stock_levels.quantity + EXCLUDED.quantity;
    INSERT INTO stock_movements(business_id, product_id, branch_id, type, quantity, unit_cost, note)
    VALUES (p_business_id, p_product_id, p_from_branch_id, 'transfer_out', -p_quantity, v_product.cost_price,
            COALESCE(p_note, 'Transfer to ' || v_to.name));
    INSERT INTO stock_levels(product_id, branch_id, quantity) VALUES (p_product_id, p_to_branch_id, p_quantity)
    ON CONFLICT(product_id, branch_id) DO UPDATE SET quantity = stock_levels.quantity + EXCLUDED.quantity;
    INSERT INTO stock_movements(business_id, product_id, branch_id, type, quantity, unit_cost, note)
    VALUES (p_business_id, p_product_id, p_to_branch_id, 'transfer_in', p_quantity, v_product.cost_price,
            COALESCE(p_note, 'Transfer from ' || v_from.name));
    RETURN json_build_object('success', true);
END;
$$;
REVOKE ALL ON FUNCTION public.pos_transfer_stock(BIGINT,BIGINT,BIGINT,BIGINT,BIGINT,DOUBLE PRECISION,TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pos_transfer_stock(BIGINT,BIGINT,BIGINT,BIGINT,BIGINT,DOUBLE PRECISION,TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.pos_create_product(
    p_profile_id BIGINT,
    p_business_id BIGINT,
    p_payload JSONB
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_owner BIGINT;
    v_product_id BIGINT;
    v_opening DOUBLE PRECISION;
    v_branch_id BIGINT;
    v_cost DOUBLE PRECISION;
BEGIN
    SELECT user_id INTO v_owner FROM businesses WHERE id = p_business_id;
    IF v_owner IS NULL OR v_owner <> p_profile_id THEN RAISE EXCEPTION 'Access denied'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(p_business_id::TEXT, 0));
    IF NULLIF(BTRIM(p_payload->>'name'), '') IS NULL THEN RAISE EXCEPTION 'Product name is required'; END IF;
    v_cost := COALESCE((p_payload->>'cost_price')::DOUBLE PRECISION, 0);
    IF COALESCE((p_payload->>'selling_price')::DOUBLE PRECISION, -1) < 0 THEN RAISE EXCEPTION 'Selling price is required'; END IF;
    IF NULLIF(p_payload->>'sku', '') IS NOT NULL AND EXISTS (
        SELECT 1 FROM products WHERE business_id = p_business_id AND sku = p_payload->>'sku'
    ) THEN RAISE EXCEPTION 'A product with this SKU already exists'; END IF;

    INSERT INTO products(business_id, name, sku, barcode, category, unit, cost_price, selling_price, reorder_level, track_stock)
    VALUES (p_business_id, BTRIM(p_payload->>'name'), NULLIF(p_payload->>'sku',''), NULLIF(p_payload->>'barcode',''),
            NULLIF(p_payload->>'category',''), COALESCE(p_payload->>'unit','pcs'), v_cost,
            COALESCE((p_payload->>'selling_price')::DOUBLE PRECISION, 0),
            COALESCE((p_payload->>'reorder_level')::DOUBLE PRECISION, 0),
            CASE WHEN p_payload->>'track_stock' IN ('0','false') THEN 0 ELSE 1 END)
    RETURNING id INTO v_product_id;

    v_opening := COALESCE((p_payload->>'opening_stock')::DOUBLE PRECISION, 0);
    IF v_opening > 0 THEN
        v_branch_id := NULLIF(p_payload->>'branch_id','')::BIGINT;
        IF v_branch_id IS NULL THEN
            SELECT id INTO v_branch_id FROM branches WHERE business_id = p_business_id AND is_active = 1
            ORDER BY is_main DESC, id ASC LIMIT 1;
        ELSE
            IF NOT EXISTS (SELECT 1 FROM branches WHERE id = v_branch_id AND business_id = p_business_id)
            THEN RAISE EXCEPTION 'Branch not found for this business'; END IF;
        END IF;
        IF v_branch_id IS NULL THEN RAISE EXCEPTION 'This business has no active branch'; END IF;
        INSERT INTO stock_levels(product_id, branch_id, quantity) VALUES (v_product_id, v_branch_id, v_opening)
        ON CONFLICT(product_id, branch_id) DO UPDATE SET quantity = stock_levels.quantity + EXCLUDED.quantity;
        INSERT INTO stock_movements(business_id, product_id, branch_id, type, quantity, unit_cost, note)
        VALUES (p_business_id, v_product_id, v_branch_id, 'opening', v_opening, v_cost, 'Opening stock');
    END IF;
    RETURN json_build_object('success', true, 'product_id', v_product_id);
END;
$$;
REVOKE ALL ON FUNCTION public.pos_create_product(BIGINT,BIGINT,JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pos_create_product(BIGINT,BIGINT,JSONB) TO service_role;

CREATE OR REPLACE FUNCTION public.pos_create_purchase(
    p_profile_id BIGINT,
    p_business_id BIGINT,
    p_payload JSONB
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_owner BIGINT;
    v_branch_id BIGINT;
    v_supplier_id BIGINT;
    v_items JSONB;
    v_item JSONB;
    v_product products%ROWTYPE;
    v_quantity DOUBLE PRECISION;
    v_unit_cost DOUBLE PRECISION;
    v_total DOUBLE PRECISION := 0;
    v_paid DOUBLE PRECISION;
    v_purchase_id BIGINT;
    v_method TEXT;
BEGIN
    SELECT user_id INTO v_owner FROM businesses WHERE id = p_business_id;
    IF v_owner IS NULL OR v_owner <> p_profile_id THEN RAISE EXCEPTION 'Access denied'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(p_business_id::TEXT, 0));
    v_items := p_payload->'items';
    IF jsonb_typeof(v_items) IS DISTINCT FROM 'array' OR jsonb_array_length(v_items) = 0 THEN RAISE EXCEPTION 'Add at least one item'; END IF;
    v_branch_id := NULLIF(p_payload->>'branch_id','')::BIGINT;
    IF v_branch_id IS NULL THEN
        SELECT id INTO v_branch_id FROM branches WHERE business_id = p_business_id AND is_active = 1
        ORDER BY is_main DESC, id ASC LIMIT 1;
    END IF;
    IF v_branch_id IS NULL OR NOT EXISTS (SELECT 1 FROM branches WHERE id = v_branch_id AND business_id = p_business_id)
    THEN RAISE EXCEPTION 'This business has no active branch'; END IF;
    v_supplier_id := NULLIF(p_payload->>'supplier_id','')::BIGINT;
    IF v_supplier_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM suppliers WHERE id = v_supplier_id AND business_id = p_business_id)
    THEN RAISE EXCEPTION 'Supplier not found'; END IF;

    FOR v_item IN SELECT * FROM jsonb_array_elements(v_items) LOOP
        SELECT * INTO v_product FROM products WHERE id = (v_item->>'product_id')::BIGINT AND business_id = p_business_id;
        IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
        v_quantity := COALESCE((v_item->>'quantity')::DOUBLE PRECISION, 0);
        v_unit_cost := COALESCE(NULLIF(v_item->>'unit_cost','')::DOUBLE PRECISION, v_product.cost_price);
        IF v_quantity <= 0 THEN RAISE EXCEPTION 'Enter a quantity for %', v_product.name; END IF;
        IF v_unit_cost < 0 THEN RAISE EXCEPTION 'Unit cost for % is invalid', v_product.name; END IF;
        v_total := v_total + ROUND(v_quantity * v_unit_cost, 2);
    END LOOP;
    v_total := ROUND(v_total, 2);
    v_paid := LEAST(COALESCE((p_payload->>'amount_paid')::DOUBLE PRECISION, 0), v_total);
    IF v_paid < 0 THEN v_paid := 0; END IF;
    IF v_paid > 0 AND v_supplier_id IS NULL AND v_paid < v_total THEN RAISE EXCEPTION 'Choose a supplier to buy on credit'; END IF;

    INSERT INTO purchases(business_id, branch_id, supplier_id, reference, total, amount_paid, notes)
    VALUES(p_business_id, v_branch_id, v_supplier_id, NULLIF(p_payload->>'reference',''), v_total, v_paid,
           NULLIF(p_payload->>'notes',''))
    RETURNING id INTO v_purchase_id;

    FOR v_item IN SELECT * FROM jsonb_array_elements(v_items) LOOP
        SELECT * INTO v_product FROM products WHERE id = (v_item->>'product_id')::BIGINT AND business_id = p_business_id;
        v_quantity := (v_item->>'quantity')::DOUBLE PRECISION;
        v_unit_cost := COALESCE(NULLIF(v_item->>'unit_cost','')::DOUBLE PRECISION, v_product.cost_price);
        INSERT INTO purchase_items(purchase_id, product_id, quantity, unit_cost, line_total)
        VALUES(v_purchase_id, v_product.id, v_quantity, v_unit_cost, ROUND(v_quantity*v_unit_cost,2));
        INSERT INTO stock_levels(product_id, branch_id, quantity) VALUES(v_product.id, v_branch_id, v_quantity)
        ON CONFLICT(product_id, branch_id) DO UPDATE SET quantity = stock_levels.quantity + EXCLUDED.quantity;
        INSERT INTO stock_movements(business_id, product_id, branch_id, type, quantity, unit_cost, reference_type, reference_id)
        VALUES(p_business_id, v_product.id, v_branch_id, 'purchase', v_quantity, v_unit_cost, 'purchase', v_purchase_id);
        UPDATE products SET cost_price=v_unit_cost, updated_at=CURRENT_TIMESTAMP WHERE id=v_product.id;
    END LOOP;
    IF v_paid > 0 THEN
        v_method := LOWER(COALESCE(p_payload->>'method','cash'));
        IF v_method NOT IN ('cash','mpesa','card','bank','other') THEN v_method := 'other'; END IF;
        INSERT INTO pos_payments(business_id,branch_id,kind,direction,method,amount,reference,purchase_id,supplier_id,note)
        VALUES(p_business_id,v_branch_id,'supplier_payment','out',v_method,v_paid,NULLIF(p_payload->>'reference',''),v_purchase_id,v_supplier_id,NULL);
    END IF;
    RETURN json_build_object('success',true,'purchase_id',v_purchase_id,'total',v_total,'amount_paid',v_paid,'balance',ROUND(v_total-v_paid,2));
END;
$$;
REVOKE ALL ON FUNCTION public.pos_create_purchase(BIGINT,BIGINT,JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pos_create_purchase(BIGINT,BIGINT,JSONB) TO service_role;

CREATE OR REPLACE FUNCTION public.pos_pay_employee(
    p_profile_id BIGINT,
    p_business_id BIGINT,
    p_employee_id BIGINT,
    p_amount DOUBLE PRECISION,
    p_method TEXT,
    p_reference TEXT,
    p_note TEXT
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_owner BIGINT;
    v_employee employees%ROWTYPE;
    v_method TEXT;
BEGIN
    SELECT user_id INTO v_owner FROM businesses WHERE id = p_business_id;
    IF v_owner IS NULL OR v_owner <> p_profile_id THEN RAISE EXCEPTION 'Access denied'; END IF;
    SELECT * INTO v_employee FROM employees WHERE id=p_employee_id AND business_id=p_business_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Employee not found'; END IF;
    IF p_amount <= 0 THEN RAISE EXCEPTION 'Enter an amount greater than zero'; END IF;
    v_method := LOWER(COALESCE(p_method,'cash'));
    IF v_method NOT IN ('cash','mpesa','card','bank','other') THEN v_method := 'other'; END IF;
    INSERT INTO pos_payments(business_id,branch_id,kind,direction,method,amount,reference,employee_id,note)
    VALUES(p_business_id,v_employee.branch_id,'salary','out',v_method,ROUND(p_amount,2),NULLIF(p_reference,''),v_employee.id,
           COALESCE(NULLIF(p_note,''),v_employee.pay_type || ' pay'));
    RETURN json_build_object('success',true);
END;
$$;
REVOKE ALL ON FUNCTION public.pos_pay_employee(BIGINT,BIGINT,BIGINT,DOUBLE PRECISION,TEXT,TEXT,TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pos_pay_employee(BIGINT,BIGINT,BIGINT,DOUBLE PRECISION,TEXT,TEXT,TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.pos_checkout(
    p_profile_id BIGINT,
    p_business_id BIGINT,
    p_payload JSONB,
    p_staff_id BIGINT DEFAULT NULL
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_owner BIGINT;
    v_branch_id BIGINT;
    v_branch branches%ROWTYPE;
    v_customer customers%ROWTYPE;
    v_employee employees%ROWTYPE;
    v_items JSONB;
    v_item JSONB;
    v_product products%ROWTYPE;
    v_qty DOUBLE PRECISION;
    v_price DOUBLE PRECISION;
    v_cost DOUBLE PRECISION;
    v_name TEXT;
    v_subtotal DOUBLE PRECISION := 0;
    v_discount DOUBLE PRECISION;
    v_taxable DOUBLE PRECISION;
    v_tax DOUBLE PRECISION;
    v_total DOUBLE PRECISION;
    v_paid DOUBLE PRECISION;
    v_owed DOUBLE PRECISION;
    v_existing_credit DOUBLE PRECISION;
    v_method TEXT;
    v_receipt TEXT;
    v_sale_id BIGINT;
    v_need DOUBLE PRECISION;
    v_have DOUBLE PRECISION;
    v_recorded_staff BIGINT;
    v_staff staff_accounts%ROWTYPE;
BEGIN
    SELECT user_id INTO v_owner FROM businesses WHERE id = p_business_id;
    IF v_owner IS NULL OR v_owner <> p_profile_id THEN RAISE EXCEPTION 'Access denied'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(p_business_id::TEXT, 0));

    IF p_staff_id IS NOT NULL THEN
        SELECT * INTO v_staff
        FROM staff_accounts
        WHERE id = p_staff_id
          AND owner_id = p_profile_id
          AND business_id = p_business_id
          AND is_active = 1
          AND can_business = 1;
        IF NOT FOUND THEN RAISE EXCEPTION 'Staff account is inactive or does not have business access'; END IF;
    END IF;

    v_branch_id := NULLIF(p_payload->>'branch_id','')::BIGINT;
    IF v_branch_id IS NULL THEN
        SELECT id INTO v_branch_id FROM branches WHERE business_id=p_business_id AND is_active=1
        ORDER BY is_main DESC,id ASC LIMIT 1;
    END IF;
    SELECT * INTO v_branch FROM branches WHERE id=v_branch_id AND business_id=p_business_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Branch not found for this business'; END IF;
    v_items := p_payload->'items';
    IF jsonb_typeof(v_items) IS DISTINCT FROM 'array' OR jsonb_array_length(v_items)=0 THEN RAISE EXCEPTION 'The cart is empty'; END IF;

    IF NULLIF(p_payload->>'customer_id','') IS NOT NULL THEN
        SELECT * INTO v_customer FROM customers WHERE id=(p_payload->>'customer_id')::BIGINT AND business_id=p_business_id;
        IF NOT FOUND THEN RAISE EXCEPTION 'Customer not found'; END IF;
    END IF;
    IF NULLIF(p_payload->>'employee_id','') IS NOT NULL THEN
        SELECT * INTO v_employee FROM employees WHERE id=(p_payload->>'employee_id')::BIGINT AND business_id=p_business_id;
        IF NOT FOUND THEN RAISE EXCEPTION 'Employee not found'; END IF;
    END IF;

    CREATE TEMP TABLE IF NOT EXISTS pos_checkout_need(product_id BIGINT PRIMARY KEY, quantity DOUBLE PRECISION NOT NULL);
    DELETE FROM pos_checkout_need;

    FOR v_item IN SELECT * FROM jsonb_array_elements(v_items) LOOP
        v_qty := COALESCE((v_item->>'quantity')::DOUBLE PRECISION,0);
        IF v_qty <= 0 THEN RAISE EXCEPTION 'Every item needs a quantity greater than zero'; END IF;
        IF NULLIF(v_item->>'product_id','') IS NOT NULL THEN
            SELECT * INTO v_product FROM products WHERE id=(v_item->>'product_id')::BIGINT AND business_id=p_business_id;
            IF NOT FOUND THEN RAISE EXCEPTION 'Product not found'; END IF;
            IF v_product.is_active=0 THEN RAISE EXCEPTION '% is no longer on sale', v_product.name; END IF;
            v_price := COALESCE(NULLIF(v_item->>'unit_price','')::DOUBLE PRECISION,v_product.selling_price);
            IF v_price<0 THEN RAISE EXCEPTION 'Price for % is invalid', v_product.name; END IF;
            IF v_product.track_stock=1 THEN
                INSERT INTO pos_checkout_need(product_id,quantity) VALUES(v_product.id,v_qty)
                ON CONFLICT(product_id) DO UPDATE SET quantity=pos_checkout_need.quantity+EXCLUDED.quantity;
            END IF;
            v_subtotal := v_subtotal + ROUND(v_qty*v_price,2);
        ELSE
            IF NULLIF(v_item->>'name','') IS NULL OR NULLIF(v_item->>'unit_price','') IS NULL
            THEN RAISE EXCEPTION 'Custom items need a name and a price'; END IF;
            v_price := COALESCE((v_item->>'unit_price')::DOUBLE PRECISION,0);
            IF v_price<0 THEN RAISE EXCEPTION 'Price is invalid'; END IF;
            v_subtotal := v_subtotal + ROUND(v_qty*v_price,2);
        END IF;
    END LOOP;
    v_subtotal := ROUND(v_subtotal,2);
    v_discount := LEAST(COALESCE((p_payload->>'discount')::DOUBLE PRECISION,0),v_subtotal);
    IF v_discount<0 THEN v_discount:=0; END IF;
    v_taxable := v_subtotal-v_discount;
    v_tax := ROUND(v_taxable*COALESCE((p_payload->>'tax_percent')::DOUBLE PRECISION,0)/100,2);
    v_total := ROUND(v_taxable+v_tax,2);

    IF LOWER(COALESCE(p_payload->>'payment_method','cash'))='credit' THEN
        v_method := 'other'; v_paid := 0;
    ELSE
        v_method := LOWER(COALESCE(p_payload->>'payment_method','cash'));
        IF v_method NOT IN ('cash','mpesa','card','bank','other') THEN v_method := 'other'; END IF;
        v_paid := CASE WHEN NULLIF(p_payload->>'amount_paid','') IS NULL THEN v_total
                       ELSE LEAST(GREATEST(ROUND(COALESCE((p_payload->>'amount_paid')::DOUBLE PRECISION,0),2),0),v_total) END;
    END IF;
    v_owed := ROUND(v_total-v_paid,2);
    IF v_owed>0 THEN
        IF v_customer.id IS NULL THEN RAISE EXCEPTION 'Select a customer to sell on credit or part payment'; END IF;
        IF v_customer.credit_limit>0 THEN
            SELECT COALESCE(SUM(total-amount_paid),0) INTO v_existing_credit FROM sales
            WHERE customer_id=v_customer.id AND status='completed';
            IF v_existing_credit+v_owed > v_customer.credit_limit+0.009
            THEN RAISE EXCEPTION 'This sale would take % over their credit limit of KSh %', v_customer.name, v_customer.credit_limit; END IF;
        END IF;
    END IF;

    -- Aggregate stock checks with explicit loop
    FOR v_product IN
        SELECT p.* FROM products p JOIN pos_checkout_need n ON n.product_id=p.id
    LOOP
        SELECT n.quantity INTO v_need FROM pos_checkout_need n WHERE n.product_id=v_product.id;
        SELECT COALESCE(sl.quantity,0) INTO v_have FROM stock_levels sl
        WHERE sl.product_id=v_product.id AND sl.branch_id=v_branch_id;
        IF NOT FOUND THEN v_have:=0; END IF;
        IF v_have<v_need THEN RAISE EXCEPTION 'Not enough % at %: % in stock, % requested',
            v_product.name,v_branch.name,v_have,v_need; END IF;
    END LOOP;

    v_receipt := 'R'||LPAD((SELECT (COUNT(*)+1)::TEXT FROM sales WHERE business_id=p_business_id),5,'0');
    INSERT INTO sales(business_id,branch_id,receipt_no,customer_id,employee_id,subtotal,discount,tax,total,amount_paid,
                      payment_method,payment_reference,status,notes,recorded_by_staff_id)
    VALUES(p_business_id,v_branch_id,v_receipt,NULLIF(v_customer.id,0),
           CASE WHEN p_staff_id IS NOT NULL THEN NULLIF(v_staff.employee_id,0)
                ELSE NULLIF(v_employee.id,0) END,
           v_subtotal,v_discount,v_tax,v_total,v_paid,
           CASE WHEN LOWER(COALESCE(p_payload->>'payment_method','cash'))='credit' THEN 'credit' ELSE v_method END,
           NULLIF(p_payload->>'payment_reference',''),'completed',NULLIF(p_payload->>'notes',''),p_staff_id)
    RETURNING id INTO v_sale_id;

    FOR v_item IN SELECT * FROM jsonb_array_elements(v_items) LOOP
        v_qty := (v_item->>'quantity')::DOUBLE PRECISION;
        IF NULLIF(v_item->>'product_id','') IS NOT NULL THEN
            SELECT * INTO v_product FROM products WHERE id=(v_item->>'product_id')::BIGINT AND business_id=p_business_id;
            v_name:=v_product.name;
            v_price:=COALESCE(NULLIF(v_item->>'unit_price','')::DOUBLE PRECISION,v_product.selling_price);
            v_cost:=COALESCE(v_product.cost_price,0);
        ELSE
            v_product.id:=NULL;
            v_name:=BTRIM(v_item->>'name');
            v_price:=COALESCE((v_item->>'unit_price')::DOUBLE PRECISION,0);
            v_cost:=COALESCE((v_item->>'unit_cost')::DOUBLE PRECISION,0);
        END IF;
        INSERT INTO sale_items(sale_id,product_id,name,quantity,unit_price,unit_cost,line_total)
        VALUES(v_sale_id,NULLIF(v_product.id,0),v_name,v_qty,v_price,v_cost,ROUND(v_qty*v_price,2));
        IF v_product.id IS NOT NULL AND v_product.track_stock=1 THEN
            INSERT INTO stock_levels(product_id,branch_id,quantity) VALUES(v_product.id,v_branch_id,-v_qty)
            ON CONFLICT(product_id,branch_id) DO UPDATE SET quantity=stock_levels.quantity-EXCLUDED.quantity;
            INSERT INTO stock_movements(business_id,product_id,branch_id,type,quantity,unit_cost,reference_type,reference_id)
            VALUES(p_business_id,v_product.id,v_branch_id,'sale',-v_qty,v_cost,'sale',v_sale_id);
        END IF;
    END LOOP;
    IF v_paid>0 THEN
        INSERT INTO pos_payments(business_id,branch_id,kind,direction,method,amount,reference,sale_id,customer_id,note)
        VALUES(p_business_id,v_branch_id,'sale','in',v_method,v_paid,NULLIF(p_payload->>'payment_reference',''),v_sale_id,
               NULLIF(v_customer.id,0),NULL);
    END IF;
    RETURN json_build_object('success',true,'sale_id',v_sale_id,'receipt_no',v_receipt,'total',v_total,
                            'amount_paid',v_paid,'balance',v_owed,'change',GREATEST(0,ROUND(COALESCE((p_payload->>'amount_paid')::DOUBLE PRECISION,v_total)-v_total,2)));
END;
$$;
REVOKE ALL ON FUNCTION public.pos_checkout(BIGINT,BIGINT,JSONB,BIGINT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pos_checkout(BIGINT,BIGINT,JSONB,BIGINT) TO service_role;

CREATE OR REPLACE FUNCTION public.pos_void_sale(
    p_profile_id BIGINT,
    p_business_id BIGINT,
    p_sale_id BIGINT,
    p_reason TEXT
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_owner BIGINT;
    v_sale sales%ROWTYPE;
    v_item sale_items%ROWTYPE;
    v_product products%ROWTYPE;
BEGIN
    SELECT user_id INTO v_owner FROM businesses WHERE id=p_business_id;
    IF v_owner IS NULL OR v_owner<>p_profile_id THEN RAISE EXCEPTION 'Access denied'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(p_business_id::TEXT, 0));

    -- Re-read the sale while holding the shared business lock. This makes
    -- concurrent void requests serialize and prevents double refund.
    SELECT * INTO v_sale FROM sales WHERE id=p_sale_id AND business_id=p_business_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Sale not found'; END IF;
    IF v_sale.status='voided' THEN RAISE EXCEPTION 'This sale was already voided'; END IF;
    FOR v_item IN SELECT * FROM sale_items WHERE sale_id=p_sale_id LOOP
        IF v_item.product_id IS NOT NULL THEN
            SELECT * INTO v_product FROM products WHERE id=v_item.product_id;
            IF v_product.track_stock=1 THEN
                INSERT INTO stock_levels(product_id,branch_id,quantity) VALUES(v_item.product_id,v_sale.branch_id,v_item.quantity)
                ON CONFLICT(product_id,branch_id) DO UPDATE SET quantity=stock_levels.quantity+EXCLUDED.quantity;
                INSERT INTO stock_movements(business_id,product_id,branch_id,type,quantity,unit_cost,reference_type,reference_id,note)
                VALUES(p_business_id,v_item.product_id,v_sale.branch_id,'void',v_item.quantity,v_item.unit_cost,'sale',v_sale.id,
                       'Void '||v_sale.receipt_no);
            END IF;
        END IF;
    END LOOP;
    UPDATE sales SET status='voided',
                     notes=COALESCE(notes||' | ','')||'Voided: '||COALESCE(NULLIF(p_reason,''),'no reason given')
    WHERE id=p_sale_id;
    IF v_sale.amount_paid>0 THEN
        INSERT INTO pos_payments(business_id,branch_id,kind,direction,method,amount,sale_id,customer_id,note)
        VALUES(p_business_id,v_sale.branch_id,'refund','out',
               CASE WHEN LOWER(COALESCE(v_sale.payment_method,'cash')) IN ('cash','mpesa','card','bank','other')
                    THEN LOWER(v_sale.payment_method) ELSE 'other' END,
               v_sale.amount_paid,p_sale_id,NULLIF(v_sale.customer_id,0),
               'Refund for '||v_sale.receipt_no);
    END IF;
    RETURN json_build_object('success',true,'sale_id',p_sale_id);
END;
$$;
REVOKE ALL ON FUNCTION public.pos_void_sale(BIGINT,BIGINT,BIGINT,TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pos_void_sale(BIGINT,BIGINT,BIGINT,TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.pos_settle_payment(
    p_profile_id BIGINT,
    p_business_id BIGINT,
    p_payload JSONB
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_owner BIGINT;
    v_kind TEXT;
    v_amount DOUBLE PRECISION;
    v_method TEXT;
    v_customer customers%ROWTYPE;
    v_supplier suppliers%ROWTYPE;
    v_invoice sales%ROWTYPE;
    v_purchase purchases%ROWTYPE;
    v_left DOUBLE PRECISION;
    v_apply DOUBLE PRECISION;
    v_owed DOUBLE PRECISION;
BEGIN
    SELECT user_id INTO v_owner FROM businesses WHERE id=p_business_id;
    IF v_owner IS NULL OR v_owner<>p_profile_id THEN RAISE EXCEPTION 'Access denied'; END IF;
    v_kind:=p_payload->>'kind';
    v_amount:=ROUND(COALESCE((p_payload->>'amount')::DOUBLE PRECISION,0),2);
    IF v_amount<=0 THEN RAISE EXCEPTION 'Enter an amount greater than zero'; END IF;
    v_method:=LOWER(COALESCE(p_payload->>'method','cash'));
    IF v_method NOT IN ('cash','mpesa','card','bank','other') THEN v_method:='other'; END IF;

    IF v_kind='customer_payment' THEN
        SELECT * INTO v_customer FROM customers WHERE id=(p_payload->>'customer_id')::BIGINT AND business_id=p_business_id;
        IF NOT FOUND THEN RAISE EXCEPTION 'Customer not found'; END IF;
        SELECT COALESCE(SUM(total-amount_paid),0) INTO v_owed FROM sales
        WHERE customer_id=v_customer.id AND status='completed' AND total-amount_paid>0.009;
        IF v_amount>v_owed+0.009 THEN RAISE EXCEPTION '% only owes KSh %', v_customer.name, ROUND(v_owed,2); END IF;
        v_left:=v_amount;
        FOR v_invoice IN
            SELECT * FROM sales WHERE customer_id=v_customer.id AND status='completed' AND total-amount_paid>0.009 ORDER BY id ASC
        LOOP
            EXIT WHEN v_left<=0;
            v_apply:=LEAST(v_left,ROUND(v_invoice.total-v_invoice.amount_paid,2));
            UPDATE sales SET amount_paid=amount_paid+v_apply WHERE id=v_invoice.id;
            v_left:=ROUND(v_left-v_apply,2);
        END LOOP;
        INSERT INTO pos_payments(business_id,kind,direction,method,amount,reference,customer_id,note)
        VALUES(p_business_id,'customer_payment','in',v_method,v_amount,NULLIF(p_payload->>'reference',''),v_customer.id,
               COALESCE(NULLIF(p_payload->>'note',''),'Debt payment'));
        RETURN json_build_object('success',true);
    END IF;

    IF v_kind='supplier_payment' THEN
        SELECT * INTO v_supplier FROM suppliers WHERE id=(p_payload->>'supplier_id')::BIGINT AND business_id=p_business_id;
        IF NOT FOUND THEN RAISE EXCEPTION 'Supplier not found'; END IF;
        SELECT COALESCE(SUM(total-amount_paid),0) INTO v_owed FROM purchases
        WHERE supplier_id=v_supplier.id AND total-amount_paid>0.009;
        IF v_amount>v_owed+0.009 THEN RAISE EXCEPTION 'You only owe % KSh %', v_supplier.name, ROUND(v_owed,2); END IF;
        v_left:=v_amount;
        FOR v_purchase IN
            SELECT * FROM purchases WHERE supplier_id=v_supplier.id AND total-amount_paid>0.009 ORDER BY id ASC
        LOOP
            EXIT WHEN v_left<=0;
            v_apply:=LEAST(v_left,ROUND(v_purchase.total-v_purchase.amount_paid,2));
            UPDATE purchases SET amount_paid=amount_paid+v_apply WHERE id=v_purchase.id;
            v_left:=ROUND(v_left-v_apply,2);
        END LOOP;
        INSERT INTO pos_payments(business_id,kind,direction,method,amount,reference,supplier_id,note)
        VALUES(p_business_id,'supplier_payment','out',v_method,v_amount,NULLIF(p_payload->>'reference',''),v_supplier.id,
               COALESCE(NULLIF(p_payload->>'note',''),'Supplier payment'));
        RETURN json_build_object('success',true);
    END IF;
    RAISE EXCEPTION 'kind must be customer_payment or supplier_payment';
END;
$$;
REVOKE ALL ON FUNCTION public.pos_settle_payment(BIGINT,BIGINT,JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pos_settle_payment(BIGINT,BIGINT,JSONB) TO service_role;

CREATE OR REPLACE FUNCTION public.pos_reports(
    p_profile_id BIGINT,
    p_business_id BIGINT,
    p_period TEXT DEFAULT 'month',
    p_start_date DATE DEFAULT NULL,
    p_end_date DATE DEFAULT NULL,
    p_branch_id BIGINT DEFAULT NULL
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_owner BIGINT;
    v_start DATE;
    v_end DATE;
    v_branch_id BIGINT;
    v_count BIGINT;
    v_gross DOUBLE PRECISION;
    v_discounts DOUBLE PRECISION;
    v_tax DOUBLE PRECISION;
    v_revenue DOUBLE PRECISION;
    v_cogs DOUBLE PRECISION;
    v_other_income DOUBLE PRECISION;
    v_expenses DOUBLE PRECISION;
    v_salaries DOUBLE PRECISION;
    v_gross_profit DOUBLE PRECISION;
    v_net_profit DOUBLE PRECISION;
    v_receivables DOUBLE PRECISION;
    v_payables DOUBLE PRECISION;
BEGIN
    SELECT user_id INTO v_owner FROM businesses WHERE id=p_business_id;
    IF v_owner IS NULL OR v_owner<>p_profile_id THEN RAISE EXCEPTION 'Access denied'; END IF;
    v_end:=COALESCE(p_end_date,CURRENT_DATE);
    v_start:=COALESCE(p_start_date,
        CASE p_period
            WHEN 'today' THEN v_end
            WHEN 'week' THEN v_end-6
            WHEN 'quarter' THEN (v_end-INTERVAL '3 months')::DATE
            WHEN 'year' THEN (v_end-INTERVAL '1 year')::DATE
            WHEN 'all' THEN DATE '1970-01-01'
            ELSE (v_end-INTERVAL '1 month')::DATE
        END);
    IF p_branch_id IS NOT NULL THEN
        IF NOT EXISTS (SELECT 1 FROM branches WHERE id=p_branch_id AND business_id=p_business_id)
        THEN RAISE EXCEPTION 'Branch not found for this business'; END IF;
        v_branch_id:=p_branch_id;
    END IF;

    SELECT COUNT(*),COALESCE(SUM(subtotal),0),COALESCE(SUM(discount),0),COALESCE(SUM(tax),0),COALESCE(SUM(total),0)
    INTO v_count,v_gross,v_discounts,v_tax,v_revenue
    FROM sales s
    WHERE s.business_id=p_business_id AND s.status='completed'
      AND (s.created_at AT TIME ZONE 'Africa/Nairobi')::DATE BETWEEN v_start AND v_end
      AND (v_branch_id IS NULL OR s.branch_id=v_branch_id);
    SELECT COALESCE(SUM(si.quantity*si.unit_cost),0) INTO v_cogs
    FROM sale_items si JOIN sales s ON s.id=si.sale_id
    WHERE s.business_id=p_business_id AND s.status='completed'
      AND (s.created_at AT TIME ZONE 'Africa/Nairobi')::DATE BETWEEN v_start AND v_end
      AND (v_branch_id IS NULL OR s.branch_id=v_branch_id);
    SELECT COALESCE(SUM(CASE WHEN type IN ('income','received','deposit') THEN amount ELSE 0 END),0),
           COALESCE(SUM(CASE WHEN type IN ('expense','sent','airtime','till','withdraw') THEN amount ELSE 0 END),0)
    INTO v_other_income,v_expenses
    FROM business_transactions
    WHERE business_id=p_business_id AND transaction_date::DATE BETWEEN v_start AND v_end;
    SELECT COALESCE(SUM(amount),0) INTO v_salaries
    FROM pos_payments
    WHERE business_id=p_business_id AND kind='salary'
      AND (created_at AT TIME ZONE 'Africa/Nairobi')::DATE BETWEEN v_start AND v_end
      AND (v_branch_id IS NULL OR branch_id=v_branch_id);
    v_gross_profit:=ROUND(v_revenue-v_cogs,2);
    v_net_profit:=ROUND(v_gross_profit+v_other_income-v_expenses-v_salaries,2);
    SELECT COALESCE(SUM(total-amount_paid),0) INTO v_receivables
    FROM sales WHERE business_id=p_business_id AND status='completed';
    SELECT COALESCE(SUM(total-amount_paid),0) INTO v_payables
    FROM purchases WHERE business_id=p_business_id;

    RETURN json_build_object(
      'period',p_period,'start_date',v_start,'end_date',v_end,'branch_id',v_branch_id,
      'summary',json_build_object(
        'sales_count',v_count,'gross_sales',ROUND(v_gross,2),'discounts',ROUND(v_discounts,2),
        'tax',ROUND(v_tax,2),'revenue',ROUND(v_revenue,2),
        'average_sale',CASE WHEN v_count>0 THEN ROUND(v_revenue/v_count,2) ELSE 0 END,
        'cogs',ROUND(v_cogs,2),'gross_profit',v_gross_profit,
        'gross_margin',CASE WHEN v_revenue>0 THEN ROUND(v_gross_profit/v_revenue*100,2) ELSE 0 END,
        'other_income',ROUND(v_other_income,2),'expenses',ROUND(v_expenses,2),'salaries',ROUND(v_salaries,2),
        'net_profit',v_net_profit
      ),
      'by_day',(SELECT COALESCE(json_agg(row_to_json(d) ORDER BY d.date),'[]'::json) FROM (
        SELECT (created_at AT TIME ZONE 'Africa/Nairobi')::DATE AS date,COUNT(*) AS count,ROUND(SUM(total),2) AS revenue
        FROM sales s WHERE s.business_id=p_business_id AND s.status='completed'
          AND (s.created_at AT TIME ZONE 'Africa/Nairobi')::DATE BETWEEN v_start AND v_end
          AND (v_branch_id IS NULL OR s.branch_id=v_branch_id) GROUP BY 1
      ) d),
      'top_products',(SELECT COALESCE(json_agg(row_to_json(p) ORDER BY p.revenue DESC),'[]'::json) FROM (
        SELECT si.name,ROUND(SUM(si.quantity),2) AS quantity,ROUND(SUM(si.line_total),2) AS revenue,
               ROUND(SUM(si.line_total-si.quantity*si.unit_cost),2) AS profit
        FROM sale_items si JOIN sales s ON s.id=si.sale_id
        WHERE s.business_id=p_business_id AND s.status='completed'
          AND (s.created_at AT TIME ZONE 'Africa/Nairobi')::DATE BETWEEN v_start AND v_end
          AND (v_branch_id IS NULL OR s.branch_id=v_branch_id)
        GROUP BY COALESCE(si.product_id,0),si.name ORDER BY revenue DESC LIMIT 10
      ) p),
      'by_branch',(SELECT COALESCE(json_agg(row_to_json(b) ORDER BY b.revenue DESC),'[]'::json) FROM (
        SELECT br.id,br.name,COUNT(s.id) AS count,ROUND(SUM(s.total),2) AS revenue
        FROM sales s JOIN branches br ON br.id=s.branch_id
        WHERE s.business_id=p_business_id AND s.status='completed'
          AND (s.created_at AT TIME ZONE 'Africa/Nairobi')::DATE BETWEEN v_start AND v_end
          AND (v_branch_id IS NULL OR s.branch_id=v_branch_id) GROUP BY br.id,br.name
      ) b),
      'by_employee',(SELECT COALESCE(json_agg(row_to_json(e) ORDER BY e.revenue DESC),'[]'::json) FROM (
        SELECT COALESCE(em.name,'Unassigned') AS name,COUNT(s.id) AS count,ROUND(SUM(s.total),2) AS revenue
        FROM sales s LEFT JOIN employees em ON em.id=s.employee_id
        WHERE s.business_id=p_business_id AND s.status='completed'
          AND (s.created_at AT TIME ZONE 'Africa/Nairobi')::DATE BETWEEN v_start AND v_end
          AND (v_branch_id IS NULL OR s.branch_id=v_branch_id) GROUP BY em.id,em.name
      ) e),
      'by_method',(SELECT COALESCE(json_agg(row_to_json(m) ORDER BY m.method),'[]'::json) FROM (
        SELECT method,
               ROUND(SUM(CASE WHEN direction='in' THEN amount ELSE 0 END),2) AS money_in,
               ROUND(SUM(CASE WHEN direction='out' THEN amount ELSE 0 END),2) AS money_out
        FROM pos_payments pp
        WHERE pp.business_id=p_business_id
          AND (pp.created_at AT TIME ZONE 'Africa/Nairobi')::DATE BETWEEN v_start AND v_end
          AND (v_branch_id IS NULL OR pp.branch_id=v_branch_id) GROUP BY method
      ) m),
      'inventory',json_build_object(
        'product_count',(SELECT COUNT(*) FROM products p WHERE p.business_id=p_business_id AND p.is_active=1 AND p.track_stock=1),
        'cost_value',(SELECT ROUND(COALESCE(SUM(COALESCE(sl.quantity,0)*p.cost_price),0),2)
                      FROM products p LEFT JOIN stock_levels sl ON sl.product_id=p.id
                      AND (v_branch_id IS NULL OR sl.branch_id=v_branch_id)
                      WHERE p.business_id=p_business_id AND p.is_active=1 AND p.track_stock=1),
        'retail_value',(SELECT ROUND(COALESCE(SUM(COALESCE(sl.quantity,0)*p.selling_price),0),2)
                        FROM products p LEFT JOIN stock_levels sl ON sl.product_id=p.id
                        AND (v_branch_id IS NULL OR sl.branch_id=v_branch_id)
                        WHERE p.business_id=p_business_id AND p.is_active=1 AND p.track_stock=1),
        'low_stock',(SELECT COALESCE(json_agg(row_to_json(l) ORDER BY l.stock ASC),'[]'::json) FROM (
          SELECT p.id,p.name,p.unit,p.cost_price,p.selling_price,p.reorder_level,p.track_stock,
                 COALESCE(SUM(sl.quantity),0) AS stock
          FROM products p LEFT JOIN stock_levels sl ON sl.product_id=p.id
            AND (v_branch_id IS NULL OR sl.branch_id=v_branch_id)
          WHERE p.business_id=p_business_id AND p.is_active=1 AND p.track_stock=1
          GROUP BY p.id HAVING COALESCE(SUM(sl.quantity),0)<=COALESCE(p.reorder_level,0)
          LIMIT 15
        ) l)
      ),
      'receivables',ROUND(v_receivables,2),'payables',ROUND(v_payables,2)
    );
END;
$$;
REVOKE ALL ON FUNCTION public.pos_reports(BIGINT,BIGINT,TEXT,DATE,DATE,BIGINT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pos_reports(BIGINT,BIGINT,TEXT,DATE,DATE,BIGINT) TO service_role;
